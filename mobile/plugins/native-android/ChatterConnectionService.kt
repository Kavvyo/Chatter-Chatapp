package com.kavindu.chatter

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.OutcomeReceiver
import android.telecom.CallAudioState
import android.telecom.CallEndpoint
import android.telecom.CallEndpointException
import android.telecom.Connection
import android.telecom.ConnectionRequest
import android.telecom.ConnectionService
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telecom.VideoProfile
import android.util.Log
import androidx.annotation.RequiresApi
import com.facebook.proguard.annotations.DoNotStrip
import java.util.concurrent.ConcurrentHashMap

/**
 * Self-managed Android Telecom ConnectionService (API 26+) so Android's system Telecom
 * coordinator knows when Chatter is in an active voice/video call.
 *
 * Benefits (matching WhatsApp / Signal / Google Meet):
 * - When a cellular SIM call or another Telecom VoIP call (WhatsApp, Telegram, Meet) arrives
 *   and is answered, Android invokes [ChatterConnection.onHold], cleanly pausing Chatter's
 *   microphone + speaker playout and notifying the peer "On hold" instead of mixing both streams.
 * - When the other call finishes, Android invokes [ChatterConnection.onUnhold], cleanly resuming
 *   Chatter's audio route, AudioFocus, and microphone.
 * - Bluetooth headset answer/hangup buttons and Android 14–16 `phoneCall` foreground-service
 *   coordination work natively.
 */
@DoNotStrip
@RequiresApi(Build.VERSION_CODES.O)
class ChatterConnectionService : ConnectionService() {

  companion object {
    private const val TAG = "ChatterTelecom"
    private const val ACCOUNT_ID = "chatter_voip_account"
    private const val URI_SCHEME = "chattercall"
    private const val EXTRA_ROOM_NAME = "chatter_telecom_room_name"
    private const val EXTRA_PEER_NAME = "chatter_telecom_peer_name"
    private const val EXTRA_IS_VIDEO = "chatter_telecom_is_video"

    private val activeConnections = ConcurrentHashMap<String, ChatterConnection>()
    private val desiredSpeakerByRoom = ConcurrentHashMap<String, Boolean>()
    private val forceSpeakerByRoom = ConcurrentHashMap<String, Boolean>()
    // Tracks rooms already ended before Telecom finishes async onCreate*Connection binding
    private val recentlyEndedRooms = ConcurrentHashMap<String, Long>()

    private fun markRoomEnded(roomName: String) {
      val now = System.currentTimeMillis()
      recentlyEndedRooms[roomName] = now
      if (recentlyEndedRooms.size > 32) {
        for ((k, ts) in recentlyEndedRooms.entries) {
          if (now - ts > 60_000L) recentlyEndedRooms.remove(k)
        }
      }
    }

    private fun isRoomRecentlyEnded(roomName: String): Boolean {
      val ts = recentlyEndedRooms[roomName] ?: return false
      if (System.currentTimeMillis() - ts > 60_000L) {
        recentlyEndedRooms.remove(roomName)
        return false
      }
      return true
    }

    @Volatile
    private var accountRegistered = false

    private fun getPhoneAccountHandle(context: Context): PhoneAccountHandle {
      val appCtx = context.applicationContext
      return PhoneAccountHandle(
        ComponentName(appCtx, ChatterConnectionService::class.java),
        ACCOUNT_ID,
      )
    }

    fun ensurePhoneAccountRegistered(context: Context): PhoneAccountHandle? {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
      return try {
        val appCtx = context.applicationContext
        val tm = appCtx.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager ?: return null
        val handle = getPhoneAccountHandle(appCtx)
        if (!accountRegistered) {
          val account = PhoneAccount.Builder(handle, "Chatter")
            .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
            .addSupportedUriScheme(URI_SCHEME)
            .build()
          tm.registerPhoneAccount(account)
          accountRegistered = true
        }
        handle
      } catch (t: Throwable) {
        Log.w(TAG, "ensurePhoneAccountRegistered failed: ${t.javaClass.simpleName}: ${t.message}")
        null
      }
    }

    fun registerIncomingCall(
      context: Context,
      roomName: String,
      peerName: String,
      isVideo: Boolean,
    ) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || roomName.isBlank()) return
      recentlyEndedRooms.remove(roomName)
      desiredSpeakerByRoom.putIfAbsent(roomName, isVideo)
      forceSpeakerByRoom.putIfAbsent(roomName, false)
      if (activeConnections.containsKey(roomName)) return
      try {
        val appCtx = context.applicationContext
        val handle = ensurePhoneAccountRegistered(appCtx) ?: return
        val tm = appCtx.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager ?: return
        val extras = Bundle().apply {
          putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
          putString(EXTRA_ROOM_NAME, roomName)
          putString(EXTRA_PEER_NAME, peerName.ifBlank { "Chatter Call" })
          putBoolean(EXTRA_IS_VIDEO, isVideo)
          putInt(
            TelecomManager.EXTRA_INCOMING_VIDEO_STATE,
            // Always register Telecom as AUDIO_ONLY: WebRTC/LiveKit handles video in-app, whereas
            // STATE_BIDIRECTIONAL makes OEM Telecom/IMS check carrier ViLTE and show a false
            // "this network does not support video calls" system popup on non-ViLTE networks.
            VideoProfile.STATE_AUDIO_ONLY,
          )
        }
        tm.addNewIncomingCall(handle, extras)
        Log.i(TAG, "Telecom addNewIncomingCall registered for room=$roomName")
      } catch (t: Throwable) {
        Log.w(TAG, "Telecom addNewIncomingCall skipped: ${t.javaClass.simpleName}: ${t.message}")
      }
    }

    fun registerOutgoingCall(
      context: Context,
      roomName: String,
      peerName: String,
      isVideo: Boolean,
    ) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || roomName.isBlank()) return
      recentlyEndedRooms.remove(roomName)
      desiredSpeakerByRoom.putIfAbsent(roomName, isVideo)
      forceSpeakerByRoom.putIfAbsent(roomName, false)
      if (activeConnections.containsKey(roomName)) return
      try {
        val appCtx = context.applicationContext
        val handle = ensurePhoneAccountRegistered(appCtx) ?: return
        val tm = appCtx.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager ?: return
        val callExtras = Bundle().apply {
          putString(EXTRA_ROOM_NAME, roomName)
          putString(EXTRA_PEER_NAME, peerName.ifBlank { "Chatter Call" })
          putBoolean(EXTRA_IS_VIDEO, isVideo)
        }
        val extras = Bundle().apply {
          putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
          putBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS, callExtras)
          putInt(
            TelecomManager.EXTRA_START_CALL_WITH_VIDEO_STATE,
            // Always register Telecom as AUDIO_ONLY so OEM Dialer/Telecom never triggers a false
            // carrier ViLTE "network does not support video calls" system dialog.
            VideoProfile.STATE_AUDIO_ONLY,
          )
        }
        val uri = Uri.fromParts(URI_SCHEME, Uri.encode(roomName), null)
        tm.placeCall(uri, extras)
        Log.i(TAG, "Telecom placeCall registered for room=$roomName")
      } catch (t: Throwable) {
        Log.w(TAG, "Telecom placeCall skipped: ${t.javaClass.simpleName}: ${t.message}")
      }
    }

    fun markCallActive(roomName: String?) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || roomName.isNullOrBlank()) return
      try {
        val conn = activeConnections[roomName] ?: return
        if (conn.state != Connection.STATE_ACTIVE && conn.state != Connection.STATE_HOLDING) {
          conn.setActive()
        }
        val wantSpeaker = desiredSpeakerByRoom[roomName] ?: false
        val wantForce = forceSpeakerByRoom[roomName] ?: false
        conn.applyDesiredAudioRoute(wantSpeaker, wantForce)
      } catch (_: Throwable) {
      }
    }

    fun hasActiveConnection(roomName: String? = null): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
      return try {
        if (!roomName.isNullOrBlank()) {
          activeConnections.containsKey(roomName)
        } else {
          activeConnections.isNotEmpty()
        }
      } catch (_: Throwable) {
        false
      }
    }

    /**
     * Routes call audio through Android Telecom's own CallAudioRouteStateMachine so
     * Android 11–16 never fights or snaps AudioManager.setCommunicationDevice back to Earpiece.
     */
    fun setSpeakerphone(
      roomName: String?,
      useSpeaker: Boolean,
      forceSpeaker: Boolean = false,
    ): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
      return try {
        if (!roomName.isNullOrBlank()) {
          desiredSpeakerByRoom[roomName] = useSpeaker
          forceSpeakerByRoom[roomName] = forceSpeaker
          val conn = activeConnections[roomName] ?: return false
          conn.applyDesiredAudioRoute(useSpeaker, forceSpeaker)
        } else {
          var applied = false
          for ((rm, conn) in activeConnections) {
            desiredSpeakerByRoom[rm] = useSpeaker
            forceSpeakerByRoom[rm] = forceSpeaker
            if (conn.applyDesiredAudioRoute(useSpeaker, forceSpeaker)) {
              applied = true
            }
          }
          applied
        }
      } catch (t: Throwable) {
        Log.w(TAG, "Telecom setSpeakerphone failed: ${t.javaClass.simpleName}: ${t.message}")
        false
      }
    }

    fun markCallHold(roomName: String?, onHold: Boolean) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || roomName.isNullOrBlank()) return
      try {
        val conn = activeConnections[roomName] ?: return
        if (onHold && conn.state != Connection.STATE_HOLDING) {
          conn.setOnHold()
        } else if (!onHold && conn.state == Connection.STATE_HOLDING) {
          conn.setActive()
        }
      } catch (_: Throwable) {
      }
    }

    fun endCall(roomName: String?, causeCode: Int = DisconnectCause.LOCAL) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      try {
        if (!roomName.isNullOrBlank()) {
          markRoomEnded(roomName)
          desiredSpeakerByRoom.remove(roomName)
          forceSpeakerByRoom.remove(roomName)
          val conn = activeConnections.remove(roomName)
          conn?.finishConnection(causeCode)
        } else {
          desiredSpeakerByRoom.clear()
          forceSpeakerByRoom.clear()
          val all = ArrayList(activeConnections.entries)
          activeConnections.clear()
          for ((rm, conn) in all) {
            markRoomEnded(rm)
            conn.finishConnection(causeCode)
          }
        }
      } catch (_: Throwable) {
      }
    }

    fun isTelecomHolding(roomName: String? = null): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
      return try {
        if (!roomName.isNullOrBlank()) {
          activeConnections[roomName]?.state == Connection.STATE_HOLDING
        } else {
          activeConnections.values.any { it.state == Connection.STATE_HOLDING }
        }
      } catch (_: Throwable) {
        false
      }
    }
  }

  override fun onCreateIncomingConnection(
    connectionManagerPhoneAccount: PhoneAccountHandle?,
    request: ConnectionRequest?,
  ): Connection {
    val extras = request?.extras
    val roomName = extras?.getString(EXTRA_ROOM_NAME).orEmpty().ifBlank { "incoming_${System.currentTimeMillis()}" }
    val peerName = extras?.getString(EXTRA_PEER_NAME).orEmpty().ifBlank { "Incoming Caller" }
    val isVideo = extras?.getBoolean(EXTRA_IS_VIDEO, false) == true

    val conn = buildConnection(roomName, peerName, isVideo, incoming = true)
    CallPushBridge.markSelfTelecomActivation()
    // If call was already accepted, ended, or cancelled before Telecom callback ran, sync state immediately
    if (CallPushBridge.isCallCancelled(roomName) || isRoomRecentlyEnded(roomName)) {
      conn.finishConnection(DisconnectCause.CANCELED)
      return conn
    }
    if (NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
      conn.setActive()
    } else {
      conn.setRinging()
    }
    activeConnections[roomName] = conn
    val wantSpeaker = desiredSpeakerByRoom[roomName] ?: isVideo
    val wantForce = forceSpeakerByRoom[roomName] ?: false
    conn.applyDesiredAudioRoute(wantSpeaker, wantForce)
    CallDiagnosticsLog.record("Telecom", "onCreateIncomingConnection room=$roomName state=${conn.state}")
    return conn
  }

  override fun onCreateIncomingConnectionFailed(
    connectionManagerPhoneAccount: PhoneAccountHandle?,
    request: ConnectionRequest?,
  ) {
    val roomName = request?.extras?.getString(EXTRA_ROOM_NAME).orEmpty()
    Log.w(TAG, "Telecom onCreateIncomingConnectionFailed room=$roomName (continuing with Chatter fallback)")
  }

  override fun onCreateOutgoingConnection(
    connectionManagerPhoneAccount: PhoneAccountHandle?,
    request: ConnectionRequest?,
  ): Connection {
    val extras = request?.extras
    val roomName = extras?.getString(EXTRA_ROOM_NAME).orEmpty()
      .ifBlank { request?.address?.schemeSpecificPart?.let { Uri.decode(it) }.orEmpty() }
      .ifBlank { "outgoing_${System.currentTimeMillis()}" }
    val peerName = extras?.getString(EXTRA_PEER_NAME).orEmpty().ifBlank { "Chatter Call" }
    val isVideo = extras?.getBoolean(EXTRA_IS_VIDEO, false) == true

    val conn = buildConnection(roomName, peerName, isVideo, incoming = false)
    CallPushBridge.markSelfTelecomActivation()
    if (isRoomRecentlyEnded(roomName) || !NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
      conn.finishConnection(DisconnectCause.CANCELED)
      return conn
    }
    val snap = NativeLiveKitEngine.getSnapshot()
    if (snap.status == "connected" || snap.callAccepted) {
      conn.setActive()
    } else {
      conn.setDialing()
    }
    activeConnections[roomName] = conn
    val wantSpeaker = desiredSpeakerByRoom[roomName] ?: isVideo
    val wantForce = forceSpeakerByRoom[roomName] ?: false
    conn.applyDesiredAudioRoute(wantSpeaker, wantForce)
    CallDiagnosticsLog.record("Telecom", "onCreateOutgoingConnection room=$roomName state=${conn.state}")
    return conn
  }

  override fun onCreateOutgoingConnectionFailed(
    connectionManagerPhoneAccount: PhoneAccountHandle?,
    request: ConnectionRequest?,
  ) {
    val roomName = request?.extras?.getString(EXTRA_ROOM_NAME).orEmpty()
    Log.w(TAG, "Telecom onCreateOutgoingConnectionFailed room=$roomName (continuing with Chatter fallback)")
  }

  private fun buildConnection(
    roomName: String,
    peerName: String,
    isVideo: Boolean,
    incoming: Boolean,
  ): ChatterConnection {
    return ChatterConnection(
      appContext = applicationContext,
      roomName = roomName,
      isIncoming = incoming,
    ).apply {
      connectionProperties = Connection.PROPERTY_SELF_MANAGED
      connectionCapabilities =
        Connection.CAPABILITY_HOLD or
          Connection.CAPABILITY_SUPPORT_HOLD or
          Connection.CAPABILITY_MUTE
      audioModeIsVoip = true
      videoState = VideoProfile.STATE_AUDIO_ONLY
      setCallerDisplayName(peerName, TelecomManager.PRESENTATION_ALLOWED)
      setAddress(Uri.fromParts(URI_SCHEME, Uri.encode(peerName), null), TelecomManager.PRESENTATION_ALLOWED)
    }
  }

  @DoNotStrip
  @RequiresApi(Build.VERSION_CODES.O)
  class ChatterConnection(
    private val appContext: Context,
    private val roomName: String,
    private val isIncoming: Boolean,
  ) : Connection() {

    @Volatile
    private var finished = false

    @Volatile
    private var lastAvailableEndpoints: List<CallEndpoint> = emptyList()

    @Volatile
    private var lastCurrentEndpointType: Int = -1

    @Volatile
    private var lastLegacyRouteMask: Int = 0

    fun applyDesiredAudioRoute(useSpeaker: Boolean, forceSpeaker: Boolean = false): Boolean {
      if (finished) return false
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          val endpoints = lastAvailableEndpoints
          if (endpoints.isEmpty()) {
            // Fall back to legacy setAudioRoute until Telecom delivers onAvailableCallEndpointsChanged
            applyLegacyAudioRoute(useSpeaker, forceSpeaker)
          } else {
            val target = if (useSpeaker && forceSpeaker) {
              endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_SPEAKER }
            } else if (useSpeaker) {
              endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_BLUETOOTH }
                ?: endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_WIRED_HEADSET }
                ?: endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_SPEAKER }
            } else {
              endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_BLUETOOTH }
                ?: endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_WIRED_HEADSET }
                ?: endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_EARPIECE }
                ?: endpoints.firstOrNull { it.endpointType == CallEndpoint.TYPE_SPEAKER }
            }
            if (target != null) {
              if (lastCurrentEndpointType == target.endpointType) {
                return true
              }
              requestCallEndpointChange(
                target,
                appContext.mainExecutor,
                object : OutcomeReceiver<Void, CallEndpointException> {
                  override fun onResult(result: Void?) {
                    lastCurrentEndpointType = target.endpointType
                    Log.i(TAG, "Telecom endpoint switched -> type=${target.endpointType} name=${target.endpointName} room=$roomName")
                  }

                  override fun onError(error: CallEndpointException) {
                    Log.w(TAG, "Telecom requestCallEndpointChange failed: ${error.message}")
                  }
                }
              )
              true
            } else {
              false
            }
          }
        } else {
          applyLegacyAudioRoute(useSpeaker, forceSpeaker)
        }
      } catch (t: Throwable) {
        Log.w(TAG, "Telecom applyDesiredAudioRoute failed: ${t.javaClass.simpleName}: ${t.message}")
        false
      }
    }

    @Suppress("DEPRECATION")
    private fun applyLegacyAudioRoute(useSpeaker: Boolean, forceSpeaker: Boolean): Boolean {
      return try {
        val supported = callAudioState?.supportedRouteMask ?: lastLegacyRouteMask
        val targetRoute = if (useSpeaker && forceSpeaker) {
          CallAudioState.ROUTE_SPEAKER
        } else if (useSpeaker) {
          when {
            (supported and CallAudioState.ROUTE_BLUETOOTH) != 0 -> CallAudioState.ROUTE_BLUETOOTH
            (supported and CallAudioState.ROUTE_WIRED_HEADSET) != 0 -> CallAudioState.ROUTE_WIRED_HEADSET
            else -> CallAudioState.ROUTE_SPEAKER
          }
        } else {
          when {
            (supported and CallAudioState.ROUTE_BLUETOOTH) != 0 -> CallAudioState.ROUTE_BLUETOOTH
            (supported and CallAudioState.ROUTE_WIRED_HEADSET) != 0 -> CallAudioState.ROUTE_WIRED_HEADSET
            (supported and CallAudioState.ROUTE_EARPIECE) != 0 -> CallAudioState.ROUTE_EARPIECE
            else -> CallAudioState.ROUTE_SPEAKER
          }
        }
        setAudioRoute(targetRoute)
        Log.i(TAG, "Telecom setAudioRoute -> route=$targetRoute (useSpeaker=$useSpeaker force=$forceSpeaker) room=$roomName")
        true
      } catch (t: Throwable) {
        Log.w(TAG, "Telecom setAudioRoute failed: ${t.javaClass.simpleName}: ${t.message}")
        false
      }
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    override fun onAvailableCallEndpointsChanged(availableEndpoints: List<CallEndpoint>) {
      super.onAvailableCallEndpointsChanged(availableEndpoints)
      lastAvailableEndpoints = availableEndpoints
      if (finished) return
      val wantSpeaker = desiredSpeakerByRoom[roomName]
      val wantForce = forceSpeakerByRoom[roomName] ?: false
      if (wantSpeaker != null && state != Connection.STATE_HOLDING) {
        applyDesiredAudioRoute(wantSpeaker, wantForce)
      }
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    override fun onCallEndpointChanged(callEndpoint: CallEndpoint) {
      super.onCallEndpointChanged(callEndpoint)
      lastCurrentEndpointType = callEndpoint.endpointType
      Log.i(TAG, "Telecom onCallEndpointChanged: type=${callEndpoint.endpointType} name=${callEndpoint.endpointName} room=$roomName")
      if (finished || state == Connection.STATE_HOLDING) return
      val wantSpeaker = desiredSpeakerByRoom[roomName] ?: return
      val wantForce = forceSpeakerByRoom[roomName] ?: false
      // If Telecom asynchronously defaulted to EARPIECE right after setActive() when user wants Speaker, re-apply!
      if (wantSpeaker && callEndpoint.endpointType == CallEndpoint.TYPE_EARPIECE) {
        applyDesiredAudioRoute(true, wantForce)
      }
    }

    @Suppress("DEPRECATION")
    @Deprecated("Deprecated in Java")
    override fun onCallAudioStateChanged(state: CallAudioState?) {
      super.onCallAudioStateChanged(state)
      if (state == null || finished) return
      lastLegacyRouteMask = state.supportedRouteMask
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE && this.state != Connection.STATE_HOLDING) {
        val wantSpeaker = desiredSpeakerByRoom[roomName] ?: return
        val wantForce = forceSpeakerByRoom[roomName] ?: false
        if (wantSpeaker && state.route == CallAudioState.ROUTE_EARPIECE) {
          applyLegacyAudioRoute(true, wantForce)
        }
      }
    }

    fun finishConnection(causeCode: Int) {
      if (finished) return
      finished = true
      desiredSpeakerByRoom.remove(roomName)
      forceSpeakerByRoom.remove(roomName)
      activeConnections.remove(roomName, this)
      try {
        setDisconnected(DisconnectCause(causeCode))
      } catch (_: Throwable) {
      }
      try {
        destroy()
      } catch (_: Throwable) {
      }
    }

    override fun onShowIncomingCallUi() {
      // Chatter's own CallForegroundService / IncomingCallActivity presents the incoming call UI.
    }

    override fun onAnswer() {
      Log.i(TAG, "Telecom onAnswer room=$roomName")
      setActive()
      // If user answered via Bluetooth headset or car head-unit, accept in Chatter if not already active
      if (isIncoming && !NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
        val pending = CallPushBridge.getActiveIncomingCallPayload(roomName)
        if (pending != null) {
          NativeLiveKitEngine.acceptIncomingCall(appContext, pending.copy(action = "accept"))
        }
      }
    }

    override fun onReject() {
      Log.i(TAG, "Telecom onReject room=$roomName")
      finishConnection(DisconnectCause.REJECTED)
      if (isIncoming && !NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
        CallPushBridge.declineIncomingCallFromTelecom(appContext, roomName)
      }
    }

    override fun onSilence() {
      Log.i(TAG, "Telecom onSilence room=$roomName")
      CallPushBridge.silenceIncomingRinging(appContext)
    }

    override fun onHold() {
      Log.i(TAG, "Telecom onHold room=$roomName (external cellular/VoIP call took focus)")
      setOnHold()
      CallPushBridge.onTelecomHoldChanged(appContext, roomName, true)
    }

    override fun onUnhold() {
      Log.i(TAG, "Telecom onUnhold room=$roomName (external call finished)")
      setActive()
      CallPushBridge.onTelecomHoldChanged(appContext, roomName, false)
    }

    override fun onDisconnect() {
      Log.i(TAG, "Telecom onDisconnect room=$roomName")
      finishConnection(DisconnectCause.LOCAL)
      if (NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
        NativeLiveKitEngine.endCall(appContext, notifyRemote = true, reason = "ended")
      } else if (CallPushBridge.isCallActiveForPip) {
        CallPushBridge.emitCallControlEvent("end_call")
      }
    }

    override fun onAbort() {
      Log.i(TAG, "Telecom onAbort room=$roomName")
      finishConnection(DisconnectCause.CANCELED)
    }
  }
}
