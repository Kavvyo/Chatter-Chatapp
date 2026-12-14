package com.kavindu.chatter

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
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
      } catch (_: Throwable) {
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
          val conn = activeConnections.remove(roomName)
          conn?.finishConnection(causeCode)
        } else {
          val all = ArrayList(activeConnections.values)
          activeConnections.clear()
          for (conn in all) {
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
    // If call was already accepted or cancelled before Telecom callback ran, sync state immediately
    if (CallPushBridge.isCallCancelled(roomName)) {
      conn.finishConnection(DisconnectCause.CANCELED)
      return conn
    }
    if (NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
      conn.setActive()
    } else {
      conn.setRinging()
    }
    activeConnections[roomName] = conn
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
    if (NativeLiveKitEngine.isCallActiveForRoom(roomName)) {
      conn.setDialing()
    }
    activeConnections[roomName] = conn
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

    fun finishConnection(causeCode: Int) {
      if (finished) return
      finished = true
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
