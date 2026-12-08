package com.kavindu.chatter

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.facebook.proguard.annotations.DoNotStrip
import com.twilio.audioswitch.AudioDevice
import io.livekit.android.AudioOptions
import io.livekit.android.AudioType
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.AudioHandler
import io.livekit.android.audio.AudioSwitchHandler
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.participant.AudioTrackPublishDefaults
import io.livekit.android.room.participant.ConnectionQuality
import io.livekit.android.room.participant.VideoTrackPublishDefaults
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalAudioTrackOptions
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoEncoding
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.HardwareVideoEncoderFactory
import livekit.org.webrtc.PeerConnection
import livekit.org.webrtc.RtpParameters
import livekit.org.webrtc.SoftwareVideoEncoderFactory
import livekit.org.webrtc.VideoCodecInfo
import livekit.org.webrtc.VideoEncoder
import livekit.org.webrtc.VideoEncoderFactory
import livekit.org.webrtc.VideoEncoderFallback
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

data class NativeCallSnapshot(
  val active: Boolean = false,
  val roomName: String = "",
  val peerId: String = "",
  val peerName: String = "Chatter Call",
  val peerAvatar: String = "",
  val callType: String = "voice",
  val isCaller: Boolean = false,
  val callAccepted: Boolean = false,
  val status: String = "idle", // idle | calling | ringing | connecting | connected | reconnecting | ended
  val connectedAtMs: Long = 0L,
  val isMicMuted: Boolean = false,
  val isCameraOff: Boolean = true,
  val isSpeakerOn: Boolean = false,
  val isFrontCamera: Boolean = true,
  val remoteHasVideo: Boolean = false,
  val remoteVideoMuted: Boolean = true,
  val remoteAudioMuted: Boolean = false,
  val connectionQuality: String = "unknown",
  val signalToken: String = "",
  val callerScreenshotPrivacy: Boolean = true,
)

/**
 * Pure Native Android LiveKit Call Engine (Tier 3 Option A1).
 *
 * Runs 100% natively in Kotlin using `io.livekit:livekit-android` with ZERO dependency on
 * React Native / Hermes:
 * - Pre-connects LiveKit (`singlePeerConnection = true`, `autoSubscribe = false`) the instant
 *   an `incoming_call` FCM push wakes a killed process while the phone is ringing.
 * - Defers Android AudioFocus / MODE_IN_COMMUNICATION until Accept so incoming ringtones
 *   never get interrupted during pre-connect.
 * - Promotes the pre-connected room in 0ms on Accept tap and streams two-way audio in ~250-400ms
 *   directly into native `ActiveCallActivity` (zero splash screen, zero JS boot).
 * - Automatically falls back to TURN/TLS relay (`IceTransportsType.RELAY`) on restrictive
 *   mobile-carrier CGNAT networks that drop UDP.
 */
@DoNotStrip
object NativeLiveKitEngine {

  interface Listener {
    fun onStateChanged(snapshot: NativeCallSnapshot)
    fun onTracksChanged(localVideo: VideoTrack?, remoteVideo: VideoTrack?)
  }

  /**
   * Wraps LiveKit's [AudioSwitchHandler] so silent pre-connect during ringing never grabs
   * AudioFocus or forces MODE_IN_COMMUNICATION before the user actually taps Accept.
   */
  private class DeferredCallAudioHandler(context: Context) : AudioHandler {
    val delegate = AudioSwitchHandler(context.applicationContext).apply {
      loggingEnabled = false
      manageAudioFocus = true
      audioMode = AudioManager.MODE_IN_COMMUNICATION
    }

    @Volatile
    private var allowedToRun: Boolean = false

    @Volatile
    private var started: Boolean = false

    override fun start() {
      if (allowedToRun && !started) {
        started = true
        try {
          delegate.start()
        } catch (_: Throwable) {
          started = false
        }
      }
    }

    override fun stop() {
      allowedToRun = false
      if (started) {
        started = false
        try {
          delegate.stop()
        } catch (_: Throwable) {
        }
      }
    }

    fun activate(useSpeaker: Boolean) {
      allowedToRun = true
      applySpeakerPreference(useSpeaker)
      if (!started) {
        started = true
        try {
          delegate.start()
        } catch (_: Throwable) {
          started = false
        }
      }
      selectOutput(useSpeaker)
    }

    fun applySpeakerPreference(useSpeaker: Boolean) {
      delegate.preferredDeviceList = if (useSpeaker) {
        listOf(
          AudioDevice.BluetoothHeadset::class.java,
          AudioDevice.WiredHeadset::class.java,
          AudioDevice.Speakerphone::class.java,
          AudioDevice.Earpiece::class.java,
        )
      } else {
        listOf(
          AudioDevice.BluetoothHeadset::class.java,
          AudioDevice.WiredHeadset::class.java,
          AudioDevice.Earpiece::class.java,
          AudioDevice.Speakerphone::class.java,
        )
      }
    }

    fun selectOutput(useSpeaker: Boolean) {
      applySpeakerPreference(useSpeaker)
      if (!started) return
      try {
        val devices = delegate.availableAudioDevices
        val target = if (useSpeaker) {
          devices.firstOrNull { it is AudioDevice.Speakerphone }
            ?: devices.firstOrNull { it is AudioDevice.BluetoothHeadset }
            ?: devices.firstOrNull { it is AudioDevice.WiredHeadset }
        } else {
          devices.firstOrNull { it is AudioDevice.BluetoothHeadset }
            ?: devices.firstOrNull { it is AudioDevice.WiredHeadset }
            ?: devices.firstOrNull { it is AudioDevice.Earpiece }
        }
        if (target != null) {
          delegate.selectDevice(target)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sessionGen = AtomicLong(0L)
  private val listeners = CopyOnWriteArrayList<Listener>()

  /**
   * Shared GPU EGL context + Constrained Baseline H.264 HardwareVideoEncoderFactory
   * (`enableH264HighProfile = false` eliminates hardware B-frame reordering video delay,
   * matching LowLatencyWebRtcConfig.kt from the JS build with automatic SW fallback).
   */
  private val sharedEglBase: EglBase by lazy { EglBase.create() }

  private val lowLatencyVideoEncoderFactory: VideoEncoderFactory by lazy {
    val hwFactory = HardwareVideoEncoderFactory(
      sharedEglBase.eglBaseContext,
      /* enableIntelVp8Encoder = */ true,
      /* enableH264HighProfile = */ false,
    )
    val swFactory = SoftwareVideoEncoderFactory()

    object : VideoEncoderFactory {
      override fun createEncoder(info: VideoCodecInfo): VideoEncoder? {
        val hwEnc = try {
          hwFactory.createEncoder(info)
        } catch (_: Throwable) {
          null
        }
        val swEnc = try {
          swFactory.createEncoder(info)
        } catch (_: Throwable) {
          null
        }
        return when {
          hwEnc != null && swEnc != null -> VideoEncoderFallback(swEnc, hwEnc)
          hwEnc != null -> hwEnc
          else -> swEnc
        }
      }

      override fun getSupportedCodecs(): Array<VideoCodecInfo> {
        val codecs = LinkedHashSet<VideoCodecInfo>()
        try {
          hwFactory.supportedCodecs.forEach { codecs.add(it) }
        } catch (_: Throwable) {
        }
        try {
          swFactory.supportedCodecs.forEach { codecs.add(it) }
        } catch (_: Throwable) {
        }
        return codecs.toTypedArray()
      }
    }
  }

  @Volatile
  private var previewVideoTrack: LocalVideoTrack? = null

  @Volatile
  private var previewCaptureJob: Job? = null

  @Volatile
  private var cameraAutoPausedForPrivacy: Boolean = false

  @Volatile
  private var appContextRef: Context? = null

  @Volatile
  private var activeActivityRef: WeakReference<ActiveCallActivity>? = null

  @Volatile
  private var room: Room? = null

  @Volatile
  private var audioHandler: DeferredCallAudioHandler? = null

  @Volatile
  private var eventCollectorJob: Job? = null

  @Volatile
  private var connectJob: Job? = null

  @Volatile
  private var prewarmExpiryJob: Job? = null

  @Volatile
  private var mediaReadyFallbackJob: Job? = null

  @Volatile
  private var ringbackJob: Job? = null

  @Volatile
  private var prewarmRoomName: String? = null

  @Volatile
  private var prewarmToken: String? = null

  @Volatile
  private var prewarmUrl: String? = null

  @Volatile
  private var prewarmConnectJob: Job? = null

  @Volatile
  private var snapshot: NativeCallSnapshot = NativeCallSnapshot()

  @Volatile
  private var currentLocalVideoTrack: VideoTrack? = null

  @Volatile
  private var currentRemoteVideoTrack: VideoTrack? = null

  private val stateLock = Any()

  fun getSnapshot(): NativeCallSnapshot = snapshot

  fun isCallActive(): Boolean = snapshot.active

  fun getActiveRoomName(): String = if (snapshot.active) snapshot.roomName else ""

  fun getLocalVideoTrack(): VideoTrack? = currentLocalVideoTrack

  fun getRemoteVideoTrack(): VideoTrack? = currentRemoteVideoTrack

  fun attachActivity(activity: ActiveCallActivity?) {
    activeActivityRef = activity?.let { WeakReference(it) }
  }

  fun clearActivity(activity: ActiveCallActivity) {
    if (activeActivityRef?.get() === activity) {
      activeActivityRef = null
    }
  }

  fun addListener(listener: Listener) {
    listeners.addIfAbsent(listener)
    val snap = snapshot
    val localVid = currentLocalVideoTrack
    val remoteVid = currentRemoteVideoTrack
    mainHandler.post {
      try {
        listener.onStateChanged(snap)
        listener.onTracksChanged(localVid, remoteVid)
      } catch (_: Throwable) {
      }
    }
  }

  fun removeListener(listener: Listener) {
    listeners.remove(listener)
  }

  fun initVideoRenderer(renderer: TextureViewRenderer): Boolean {
    val activeRoom = room ?: return false
    return try {
      activeRoom.initVideoRenderer(renderer)
      true
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Silent native pre-connect WHILE RINGING (works even when the app was completely killed!).
   * Completes DNS + TLS + WebSocket + single-PeerConnection ICE/DTLS/TURN before Accept tap.
   * Zero microphone opened, zero caller audio played, zero React Native boot.
   */
  fun prewarmIncoming(context: Context, payload: NativeCallActionPayload) {
    val callId = payload.callId.trim()
    val url = payload.livekitUrl.trim()
    val token = payload.token.trim()
    if (callId.isEmpty() || url.isEmpty() || token.isEmpty()) return
    if (snapshot.active) return
    if (CallPushBridge.isCallCancelled(callId)) return

    val appCtx = context.applicationContext
    appContextRef = appCtx

    synchronized(stateLock) {
      if (prewarmRoomName == callId && prewarmToken == token && room != null) {
        return
      }
    }

    teardownRoomOnly()
    val gen = sessionGen.incrementAndGet()
    val normalizedType = normalizeCallType(payload.callType)
    val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)

    val deferredAudio = DeferredCallAudioHandler(appCtx)
    val newRoom = createConfiguredRoom(appCtx, normalizedType, transport, deferredAudio)

    synchronized(stateLock) {
      room = newRoom
      audioHandler = deferredAudio
      prewarmRoomName = callId
      prewarmToken = token
      prewarmUrl = url
    }

    startRoomEventCollector(newRoom, gen, appCtx)

    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = scope.launch {
      delay(58_000L)
      if (sessionGen.get() == gen && !snapshot.active && prewarmRoomName == callId) {
        teardownRoomOnly()
      }
    }

    prewarmConnectJob = scope.launch {
      try {
        // Wait briefly (up to 280ms) if native prewarmLiveKitEndpoint is still resolving /settings/regions
        var cachedEdge = CallPushBridge.getCachedRegionalUrl(url)
        if (cachedEdge.isEmpty()) {
          repeat(6) {
            if (sessionGen.get() != gen) return@launch
            delay(45L)
            cachedEdge = CallPushBridge.getCachedRegionalUrl(url)
            if (cachedEdge.isNotEmpty()) return@repeat
          }
        }
        if (sessionGen.get() != gen || room !== newRoom) return@launch

        connectRoomWithCellularFallback(
          targetRoom = newRoom,
          gen = gen,
          rawUrl = url,
          cachedEdgeUrl = cachedEdge,
          token = token,
          autoSubscribe = false,
          isCellular = transport == "cellular",
        )
      } catch (_: Throwable) {
      }
    }
  }

  /**
   * Called at t=0ms when the user taps Accept on IncomingCallActivity or CallStyle Notification
   * (or accepts in foreground). Promotes the pre-connected room immediately and launches
   * pure-native [ActiveCallActivity] with zero splash screen and zero React Native boot.
   */
  fun acceptIncomingCall(context: Context, payload: NativeCallActionPayload) {
    val callId = payload.callId.trim()
    val callerId = payload.callerId.trim()
    if (callId.isEmpty() || callerId.isEmpty()) return
    if (CallPushBridge.isCallCancelled(callId) && !CallPushBridge.isRecentlyAcceptedCall(callId)) {
      return
    }

    val appCtx = context.applicationContext
    appContextRef = appCtx

    // Deduplicate double Accept taps (e.g. IncomingCallActivity + MainActivity intent)
    if (snapshot.active && snapshot.roomName == callId) {
      launchActiveCallActivity(appCtx)
      return
    }

    val normalizedType = normalizeCallType(payload.callType)
    val initialSpeaker = normalizedType == "video"
    val callerName = payload.callerName.trim().ifEmpty { "Incoming Caller" }

    // 1. Mark accepted, promote FGS to MICROPHONE (+ CAMERA) immediately, and send HTTP accept at t=0ms
    CallPushBridge.markAcceptInitiated(callId)
    CallPushBridge.promoteIncomingToActiveFgs(
      context = appCtx,
      callerName = callerName,
      callType = normalizedType,
      callId = callId,
    )
    CallPushBridge.sendNativeCallSignal(
      context = appCtx,
      action = "accept",
      callerId = callerId,
      callId = callId,
      signalToken = payload.signalToken,
    )

    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    stopRingbackTone()

    val canPromote = synchronized(stateLock) {
      room != null && prewarmRoomName == callId && prewarmToken == payload.token
    }

    val gen: Long
    val targetRoom: Room
    val targetAudio: DeferredCallAudioHandler
    val inFlightPrewarm: Job?

    if (canPromote) {
      gen = sessionGen.get()
      targetRoom = room!!
      targetAudio = audioHandler!!
      inFlightPrewarm = prewarmConnectJob
      synchronized(stateLock) {
        prewarmRoomName = null
        prewarmToken = null
        prewarmUrl = null
        prewarmConnectJob = null
      }
    } else {
      teardownRoomOnly()
      gen = sessionGen.incrementAndGet()
      val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
      targetAudio = DeferredCallAudioHandler(appCtx)
      targetRoom = createConfiguredRoom(appCtx, normalizedType, transport, targetAudio)
      inFlightPrewarm = null
      synchronized(stateLock) {
        room = targetRoom
        audioHandler = targetAudio
      }
      startRoomEventCollector(targetRoom, gen, appCtx)
    }

    // 2. Activate communication audio session immediately (now that ringtone is stopped!)
    targetAudio.activate(initialSpeaker)

    // 3. Publish active state & launch pure-native ActiveCallActivity IMMEDIATELY (~50ms!)
    updateSnapshot(
      NativeCallSnapshot(
        active = true,
        roomName = callId,
        peerId = callerId,
        peerName = callerName,
        peerAvatar = payload.callerAvatar.trim(),
        callType = normalizedType,
        isCaller = false,
        callAccepted = true,
        status = "connecting",
        connectedAtMs = 0L,
        isMicMuted = false,
        isCameraOff = normalizedType != "video",
        isSpeakerOn = initialSpeaker,
        isFrontCamera = true,
        remoteHasVideo = false,
        remoteVideoMuted = true,
        remoteAudioMuted = false,
        connectionQuality = "unknown",
        signalToken = payload.signalToken,
        callerScreenshotPrivacy = payload.callerScreenshotPrivacy,
      )
    )
    CallPushBridge.emitNativeCallStateToJs(snapshot)
    launchActiveCallActivity(appCtx)

    // If user tapped Accept ultra-fast while prewarm ICE is still finishing, start local camera
    // capture immediately in parallel with ICE so video publishes with 0ms camera warm-up delay!
    if (
      normalizedType == "video" &&
      targetRoom.state != Room.State.CONNECTED &&
      hasPermission(appCtx, Manifest.permission.CAMERA)
    ) {
      startEarlyLocalCameraPreview(appCtx, targetRoom, gen)
    }

    // 4. Finish connect (0ms if already prewarmed!) -> subscribe all remote tracks -> publish mic & cam
    val rawUrl = payload.livekitUrl.trim()
    val rawToken = payload.token.trim()
    connectJob?.cancel()
    connectJob = scope.launch {
      try {
        if (inFlightPrewarm != null && inFlightPrewarm.isActive) {
          withTimeoutOrNull(4500L) { inFlightPrewarm.join() }
        }
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch

        if (targetRoom.state != Room.State.CONNECTED) {
          val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
          val cachedEdge = CallPushBridge.getCachedRegionalUrl(rawUrl)
          val connected = connectRoomWithCellularFallback(
            targetRoom = targetRoom,
            gen = gen,
            rawUrl = rawUrl,
            cachedEdgeUrl = cachedEdge,
            token = rawToken,
            autoSubscribe = true,
            isCellular = transport == "cellular",
          )
          if (!connected) {
            if (sessionGen.get() == gen && snapshot.active) {
              endCall(appCtx, notifyRemote = true, reason = "failed")
            }
            return@launch
          }
        }

        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch

        // Subscribe to all remote tracks IMMEDIATELY (0ms on pre-connected single PC!)
        subscribeAllRemoteTracks(targetRoom)
        syncTracksFromRoom(targetRoom)
        checkMediaReady(targetRoom, gen, appCtx)

        // Publish local mic (+ camera if video) as soon as permissions are present
        publishInitialLocalTracks(appCtx, targetRoom, gen)
      } catch (_: Throwable) {
        if (sessionGen.get() == gen && snapshot.active) {
          endCall(appCtx, notifyRemote = true, reason = "failed")
        }
      }
    }
  }

  /**
   * Starts a pure-native outgoing call from the chat screen.
   * Opens [ActiveCallActivity] at t=0ms in "calling" state; connects the instant credentials arrive.
   */
  fun startOutgoingCall(
    context: Context,
    roomName: String,
    peerId: String,
    peerName: String,
    peerAvatar: String,
    callType: String,
    callerScreenshotPrivacy: Boolean = true,
  ) {
    val cleanRoom = roomName.trim()
    val cleanPeer = peerId.trim()
    if (cleanRoom.isEmpty() || cleanPeer.isEmpty()) return

    val appCtx = context.applicationContext
    appContextRef = appCtx

    teardownRoomOnly()
    stopRingbackTone()
    val gen = sessionGen.incrementAndGet()
    val normalizedType = normalizeCallType(callType)
    val initialSpeaker = normalizedType == "video"
    val resolvedName = peerName.trim().ifEmpty { "Chatter Call" }

    CallPushBridge.startCallForegroundService(
      context = appCtx,
      callerName = resolvedName,
      callType = normalizedType,
      callStatus = "calling",
      isMicMuted = false,
      hasCamera = normalizedType == "video",
      connectedAtMs = 0L,
    )

    val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
    val deferredAudio = DeferredCallAudioHandler(appCtx)
    val newRoom = createConfiguredRoom(appCtx, normalizedType, transport, deferredAudio)
    deferredAudio.activate(initialSpeaker)

    synchronized(stateLock) {
      room = newRoom
      audioHandler = deferredAudio
    }
    startRoomEventCollector(newRoom, gen, appCtx)

    updateSnapshot(
      NativeCallSnapshot(
        active = true,
        roomName = cleanRoom,
        peerId = cleanPeer,
        peerName = resolvedName,
        peerAvatar = peerAvatar.trim(),
        callType = normalizedType,
        isCaller = true,
        callAccepted = false,
        status = "calling",
        connectedAtMs = 0L,
        isMicMuted = false,
        isCameraOff = normalizedType != "video",
        isSpeakerOn = initialSpeaker,
        isFrontCamera = true,
        remoteHasVideo = false,
        remoteVideoMuted = true,
        remoteAudioMuted = false,
        connectionQuality = "unknown",
        signalToken = "",
        callerScreenshotPrivacy = callerScreenshotPrivacy,
      )
    )
    CallPushBridge.emitNativeCallStateToJs(snapshot)
    launchActiveCallActivity(appCtx)

    // Instant t=0ms outgoing local camera preview (reused seamlessly on publish — zero double-open!)
    if (normalizedType == "video" && hasPermission(appCtx, Manifest.permission.CAMERA)) {
      startEarlyLocalCameraPreview(appCtx, newRoom, gen)
    }

    // Outgoing unanswered timeout watchdog (45s)
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = scope.launch {
      delay(45_000L)
      if (sessionGen.get() == gen && snapshot.active && !snapshot.callAccepted && snapshot.roomName == cleanRoom) {
        endCall(appCtx, notifyRemote = true, reason = "no_answer")
      }
    }
  }

  /**
   * Supplies LiveKit credentials for an outgoing call once `callUser` / `POST /api/livekit/call` responds.
   */
  fun setOutgoingCredentials(context: Context, roomName: String, url: String, token: String) {
    val cleanRoom = roomName.trim()
    val rawUrl = url.trim()
    val rawToken = token.trim()
    if (cleanRoom.isEmpty() || rawUrl.isEmpty() || rawToken.isEmpty()) return
    if (!snapshot.active || snapshot.roomName != cleanRoom) return

    val appCtx = context.applicationContext
    appContextRef = appCtx
    val targetRoom = room ?: return
    val gen = sessionGen.get()

    connectJob?.cancel()
    connectJob = scope.launch {
      try {
        if (targetRoom.state != Room.State.CONNECTED) {
          val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
          val cachedEdge = CallPushBridge.getCachedRegionalUrl(rawUrl)
          val connected = connectRoomWithCellularFallback(
            targetRoom = targetRoom,
            gen = gen,
            rawUrl = rawUrl,
            cachedEdgeUrl = cachedEdge,
            token = rawToken,
            autoSubscribe = true,
            isCellular = transport == "cellular",
          )
          if (!connected) {
            if (sessionGen.get() == gen && snapshot.active) {
              endCall(appCtx, notifyRemote = true, reason = "failed")
            }
            return@launch
          }
        }

        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch
        subscribeAllRemoteTracks(targetRoom)
        syncTracksFromRoom(targetRoom)
        publishInitialLocalTracks(appCtx, targetRoom, gen)
        if (snapshot.callAccepted) {
          checkMediaReady(targetRoom, gen, appCtx)
        }
      } catch (_: Throwable) {
        if (sessionGen.get() == gen && snapshot.active) {
          endCall(appCtx, notifyRemote = true, reason = "failed")
        }
      }
    }
  }

  fun setRemoteRinging(roomName: String?) {
    if (!snapshot.active || !snapshot.isCaller || snapshot.callAccepted) return
    if (!roomName.isNullOrBlank() && snapshot.roomName != roomName) return
    if (snapshot.status == "ringing") return
    updateSnapshot(snapshot.copy(status = "ringing"))
    updateOngoingFgs()
    startRingbackTone()
  }

  fun setRemoteAccepted(roomName: String?) {
    if (!snapshot.active) return
    if (!roomName.isNullOrBlank() && snapshot.roomName != roomName) return
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    stopRingbackTone()

    val nextStatus = if (snapshot.status == "connected") "connected" else "connecting"
    updateSnapshot(snapshot.copy(callAccepted = true, status = nextStatus))
    updateOngoingFgs()

    val targetRoom = room
    val appCtx = appContextRef
    if (targetRoom != null && appCtx != null && targetRoom.state == Room.State.CONNECTED) {
      subscribeAllRemoteTracks(targetRoom)
      syncTracksFromRoom(targetRoom)
      checkMediaReady(targetRoom, sessionGen.get(), appCtx)
    }
  }

  fun onPermissionsGranted(context: Context) {
    val appCtx = context.applicationContext
    appContextRef = appCtx
    val targetRoom = room ?: return
    if (!snapshot.active || targetRoom.state != Room.State.CONNECTED) return
    val gen = sessionGen.get()
    scope.launch {
      publishInitialLocalTracks(appCtx, targetRoom, gen)
    }
  }

  fun toggleMic() {
    if (!snapshot.active) return
    val nextMuted = !snapshot.isMicMuted
    updateSnapshot(snapshot.copy(isMicMuted = nextMuted))
    updateOngoingFgs()
    val targetRoom = room ?: return
    val appCtx = appContextRef
    scope.launch {
      try {
        if (!nextMuted && appCtx != null && !hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
          return@launch
        }
        targetRoom.localParticipant.setMicrophoneEnabled(!nextMuted)
        syncTracksFromRoom(targetRoom)
      } catch (_: Throwable) {
      }
    }
  }

  fun toggleCamera() {
    if (!snapshot.active) return
    val nextCameraOff = !snapshot.isCameraOff
    if (nextCameraOff) {
      cameraAutoPausedForPrivacy = false
      releasePreviewTrack()
    }
    val nextType = if (!nextCameraOff && snapshot.callType == "voice") "video" else snapshot.callType
    updateSnapshot(snapshot.copy(isCameraOff = nextCameraOff, callType = nextType))
    updateOngoingFgs()
    val targetRoom = room ?: return
    val appCtx = appContextRef
    scope.launch {
      try {
        if (!nextCameraOff && appCtx != null && !hasPermission(appCtx, Manifest.permission.CAMERA)) {
          updateSnapshot(snapshot.copy(isCameraOff = true))
          return@launch
        }
        targetRoom.localParticipant.setCameraEnabled(!nextCameraOff)
        syncTracksFromRoom(targetRoom)
      } catch (_: Throwable) {
      }
    }
  }

  /**
   * Privacy camera auto-pause when the screen turns off or user leaves ActiveCallActivity
   * outside of Picture-in-Picture, automatically resuming when returning to the call.
   */
  fun setCameraAutoPaused(paused: Boolean) {
    if (!snapshot.active) return
    val targetRoom = room ?: return
    if (paused) {
      if (!snapshot.isCameraOff && !cameraAutoPausedForPrivacy) {
        cameraAutoPausedForPrivacy = true
        scope.launch {
          try {
            targetRoom.localParticipant.setCameraEnabled(false)
            syncTracksFromRoom(targetRoom)
          } catch (_: Throwable) {
          }
        }
      }
    } else if (cameraAutoPausedForPrivacy) {
      cameraAutoPausedForPrivacy = false
      if (!snapshot.isCameraOff) {
        val appCtx = appContextRef
        scope.launch {
          try {
            if (appCtx != null && hasPermission(appCtx, Manifest.permission.CAMERA)) {
              targetRoom.localParticipant.setCameraEnabled(true)
              syncTracksFromRoom(targetRoom)
            }
          } catch (_: Throwable) {
          }
        }
      }
    }
  }

  /**
   * Handles native Android ConnectivityManager Wi-Fi <-> Cellular handoffs in-call:
   * updates video bitrate cap for the new transport and refreshes audio routing/subscriptions.
   */
  fun onNetworkChanged(available: Boolean, transport: String, switched: Boolean) {
    if (!snapshot.active) return
    val targetRoom = room ?: return
    if (!available) {
      if (snapshot.status == "connected") {
        updateSnapshot(snapshot.copy(status = "reconnecting"))
        updateOngoingFgs()
      }
      return
    }
    if (switched && targetRoom.state == Room.State.CONNECTED) {
      scope.launch {
        try {
          val camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
          val localVid = camPub?.track as? LocalVideoTrack
          if (localVid != null && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy) {
            val captureParams = if (transport == "wifi") {
              VideoCaptureParameter(width = 960, height = 540, maxFps = 24)
            } else {
              VideoCaptureParameter(width = 640, height = 360, maxFps = 24)
            }
            localVid.restartTrack(
              LocalVideoTrackOptions(
                position = if (snapshot.isFrontCamera) CameraPosition.FRONT else CameraPosition.BACK,
                captureParams = captureParams,
              )
            )
          }
        } catch (_: Throwable) {
        }
        subscribeAllRemoteTracks(targetRoom)
        audioHandler?.selectOutput(snapshot.isSpeakerOn)
      }
    }
  }

  fun switchCamera() {
    if (!snapshot.active || snapshot.isCameraOff) return
    val targetRoom = room ?: return
    val nextFront = !snapshot.isFrontCamera
    updateSnapshot(snapshot.copy(isFrontCamera = nextFront))
    scope.launch {
      try {
        val pub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
        val localTrack = pub?.track as? LocalVideoTrack
        localTrack?.switchCamera(
          position = if (nextFront) CameraPosition.FRONT else CameraPosition.BACK
        )
        syncTracksFromRoom(targetRoom)
      } catch (_: Throwable) {
      }
    }
  }

  fun toggleSpeaker() {
    if (!snapshot.active) return
    val nextSpeaker = !snapshot.isSpeakerOn
    updateSnapshot(snapshot.copy(isSpeakerOn = nextSpeaker))
    audioHandler?.selectOutput(nextSpeaker)
  }

  fun handleRemoteCancelled(context: Context, roomName: String?) {
    val cleanId = roomName?.trim().orEmpty()
    val matchesPrewarm = cleanId.isEmpty() || prewarmRoomName == cleanId
    val matchesActive = snapshot.active && (cleanId.isEmpty() || snapshot.roomName == cleanId)

    if (matchesActive) {
      endCall(context, notifyRemote = false, reason = "ended")
    } else if (matchesPrewarm && prewarmRoomName != null) {
      teardownRoomOnly()
    }
  }

  fun endCall(context: Context, notifyRemote: Boolean = true, reason: String = "ended") {
    val appCtx = context.applicationContext
    appContextRef = appCtx

    val prev = snapshot
    val wasActive = prev.active
    stopRingbackTone()
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null
    connectJob?.cancel()
    connectJob = null

    teardownRoomOnly()
    CallPushBridge.stopCallForegroundService(appCtx)

    if (wasActive) {
      updateSnapshot(NativeCallSnapshot(active = false, status = "ended"))
      if (notifyRemote && prev.peerId.isNotEmpty() && prev.roomName.isNotEmpty()) {
        // Always fire native HTTP end signal (works even if React Native was never booted!)
        CallPushBridge.sendNativeCallSignal(
          context = appCtx,
          action = "end",
          callerId = prev.peerId,
          callId = prev.roomName,
          signalToken = prev.signalToken,
        )
      }
      CallPushBridge.emitNativeCallEndedToJs(
        roomName = prev.roomName,
        peerId = prev.peerId,
        notifyRemote = notifyRemote,
        reason = reason,
      )
    }

    mainHandler.post {
      try {
        activeActivityRef?.get()?.finishAndRemoveTaskSafely()
      } catch (_: Throwable) {
      }
    }
  }

  private fun startEarlyLocalCameraPreview(appCtx: Context, targetRoom: Room, gen: Long) {
    if (previewVideoTrack != null || previewCaptureJob?.isActive == true) return
    if (!hasPermission(appCtx, Manifest.permission.CAMERA)) return
    previewCaptureJob = scope.launch {
      try {
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
          return@launch
        }
        val preview = targetRoom.localParticipant.createVideoTrack()
        preview.startCapture()
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
          try {
            preview.stopCapture()
            preview.release()
          } catch (_: Throwable) {
          }
          return@launch
        }
        previewVideoTrack = preview
        currentLocalVideoTrack = preview
        notifyTracksChanged()
      } catch (_: Throwable) {
      }
    }
  }

  private fun releasePreviewTrack() {
    previewCaptureJob?.cancel()
    previewCaptureJob = null
    val preview = previewVideoTrack ?: return
    previewVideoTrack = null
    try {
      preview.stopCapture()
    } catch (_: Throwable) {
    }
    try {
      preview.release()
    } catch (_: Throwable) {
    }
  }

  private fun teardownRoomOnly() {
    sessionGen.incrementAndGet()
    cameraAutoPausedForPrivacy = false
    releasePreviewTrack()
    eventCollectorJob?.cancel()
    eventCollectorJob = null
    prewarmConnectJob?.cancel()
    prewarmConnectJob = null
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null

    val oldRoom: Room?
    val oldAudio: DeferredCallAudioHandler?
    synchronized(stateLock) {
      oldRoom = room
      oldAudio = audioHandler
      room = null
      audioHandler = null
      prewarmRoomName = null
      prewarmToken = null
      prewarmUrl = null
    }
    currentLocalVideoTrack = null
    currentRemoteVideoTrack = null
    notifyTracksChanged()

    if (oldRoom != null) {
      scope.launch {
        try {
          oldRoom.disconnect()
        } catch (_: Throwable) {
        }
        try {
          oldRoom.release()
        } catch (_: Throwable) {
        }
      }
    }
    try {
      oldAudio?.stop()
    } catch (_: Throwable) {
    }
  }

  private fun createConfiguredRoom(
    appCtx: Context,
    callType: String,
    transport: String,
    deferredAudio: DeferredCallAudioHandler,
  ): Room {
    val isWifi = transport == "wifi"
    val videoCapture = if (isWifi) {
      VideoCaptureParameter(width = 960, height = 540, maxFps = 24)
    } else {
      VideoCaptureParameter(width = 640, height = 360, maxFps = 24)
    }
    val videoEncoding = if (isWifi) {
      VideoEncoding(maxBitrate = 900_000, maxFps = 24)
    } else {
      VideoEncoding(maxBitrate = 420_000, maxFps = 24)
    }

    val roomOptions = RoomOptions(
      adaptiveStream = false,
      dynacast = false,
      audioTrackCaptureDefaults = LocalAudioTrackOptions(
        noiseSuppression = true,
        echoCancellation = true,
        autoGainControl = true,
        highPassFilter = true,
        typingNoiseDetection = false,
      ),
      videoTrackCaptureDefaults = LocalVideoTrackOptions(
        position = CameraPosition.FRONT,
        captureParams = videoCapture,
      ),
      audioTrackPublishDefaults = AudioTrackPublishDefaults(
        audioBitrate = 24_000,
        dtx = false,
        red = false,
      ),
      videoTrackPublishDefaults = VideoTrackPublishDefaults(
        videoEncoding = videoEncoding,
        simulcast = false,
        videoCodec = "h264",
        degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE,
      ),
    )

    val overrides = LiveKitOverrides(
      eglBase = sharedEglBase,
      videoEncoderFactory = lowLatencyVideoEncoderFactory,
      audioOptions = AudioOptions(
        audioOutputType = AudioType.CallAudioType(),
        audioHandler = deferredAudio,
      ),
    )

    deferredAudio.applySpeakerPreference(callType == "video")
    return LiveKit.create(appCtx, roomOptions, overrides)
  }

  private fun buildRtcConfig(forceRelay: Boolean): PeerConnection.RTCConfiguration {
    return PeerConnection.RTCConfiguration(emptyList()).apply {
      iceCandidatePoolSize = 10
      bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
      rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
      if (forceRelay) {
        iceTransportsType = PeerConnection.IceTransportsType.RELAY
      }
    }
  }

  /**
   * Connects to LiveKit using Single-PeerConnection mode first (1 ICE/DTLS handshake instead of 2!),
   * with fast automatic fallback to standard mode and TURN/TLS relay (`RELAY`) on restrictive cellular CGNAT.
   */
  private suspend fun connectRoomWithCellularFallback(
    targetRoom: Room,
    gen: Long,
    rawUrl: String,
    cachedEdgeUrl: String,
    token: String,
    autoSubscribe: Boolean,
    isCellular: Boolean,
  ): Boolean {
    data class Attempt(
      val url: String,
      val singlePc: Boolean,
      val forceRelay: Boolean,
      val timeoutMs: Long,
      val delayBeforeMs: Long,
    )

    val primaryUrl = cachedEdgeUrl.ifEmpty { rawUrl }
    val attempts = listOf(
      Attempt(primaryUrl, singlePc = true, forceRelay = false, timeoutMs = 7500L, delayBeforeMs = 0L),
      Attempt(rawUrl, singlePc = false, forceRelay = isCellular, timeoutMs = 8000L, delayBeforeMs = 150L),
      Attempt(rawUrl, singlePc = false, forceRelay = true, timeoutMs = 10_000L, delayBeforeMs = 500L),
    )

    for (attempt in attempts) {
      if (sessionGen.get() != gen || room !== targetRoom) return false
      if (attempt.delayBeforeMs > 0L) {
        delay(attempt.delayBeforeMs)
        if (sessionGen.get() != gen || room !== targetRoom) return false
      }
      try {
        if (targetRoom.state != Room.State.DISCONNECTED) {
          targetRoom.disconnect()
        }
        val opts = ConnectOptions(
          autoSubscribe = autoSubscribe,
          rtcConfig = buildRtcConfig(attempt.forceRelay),
          singlePeerConnection = attempt.singlePc,
        )
        val ok = withTimeoutOrNull(attempt.timeoutMs) {
          targetRoom.connect(attempt.url, token, opts)
          true
        } ?: false
        if (ok && targetRoom.state == Room.State.CONNECTED) {
          return true
        }
      } catch (_: Throwable) {
      }
    }
    return false
  }

  private suspend fun publishInitialLocalTracks(appCtx: Context, targetRoom: Room, gen: Long) {
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return
    val snap = snapshot

    // Publish microphone and camera concurrently so incoming video calls save ~150-300ms!
    coroutineScope {
      if (!snap.isMicMuted && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
        launch {
          try {
            if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isMicMuted) {
              targetRoom.localParticipant.setMicrophoneEnabled(true)
            }
          } catch (_: Throwable) {
          }
        }
      }

      if (
        snap.callType == "video" &&
        !snap.isCameraOff &&
        !cameraAutoPausedForPrivacy &&
        hasPermission(appCtx, Manifest.permission.CAMERA)
      ) {
        launch {
          try {
            // Wait briefly if early preview camera capture is still initializing (avoids double camera open!)
            val inFlightPreview = previewCaptureJob
            if (inFlightPreview != null && inFlightPreview.isActive) {
              withTimeoutOrNull(1200L) { inFlightPreview.join() }
            }
            if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
              releasePreviewTrack()
              return@launch
            }
            val existingPreview = previewVideoTrack
            if (existingPreview != null) {
              previewVideoTrack = null
              targetRoom.localParticipant.publishVideoTrack(existingPreview)
            } else {
              targetRoom.localParticipant.setCameraEnabled(true)
            }
          } catch (_: Throwable) {
            releasePreviewTrack()
          }
        }
      } else {
        releasePreviewTrack()
      }
    }

    if (sessionGen.get() == gen && room === targetRoom) {
      syncTracksFromRoom(targetRoom)
    }
  }

  private fun subscribeAllRemoteTracks(targetRoom: Room) {
    try {
      for (participant in targetRoom.remoteParticipants.values) {
        for (pub in participant.trackPublications.values) {
          val remotePub = pub as? RemoteTrackPublication ?: continue
          if (!remotePub.subscribed) {
            try {
              remotePub.setSubscribed(true)
            } catch (_: Throwable) {
            }
          }
        }
      }
    } catch (_: Throwable) {
    }
  }

  private fun startRoomEventCollector(targetRoom: Room, gen: Long, appCtx: Context) {
    eventCollectorJob?.cancel()
    eventCollectorJob = scope.launch {
      targetRoom.events.collect { event ->
        if (sessionGen.get() != gen || room !== targetRoom) return@collect
        when (event) {
          is RoomEvent.ParticipantConnected -> {
            if (snapshot.active) {
              subscribeAllRemoteTracks(targetRoom)
              syncTracksFromRoom(targetRoom)
              if (snapshot.callAccepted || !snapshot.isCaller) {
                checkMediaReady(targetRoom, gen, appCtx)
              }
            }
          }

          is RoomEvent.ParticipantDisconnected -> {
            if (!snapshot.active) {
              // Caller hung up while we were pre-connecting during ringing!
              val preId = prewarmRoomName
              if (!preId.isNullOrEmpty() && targetRoom.remoteParticipants.isEmpty()) {
                CallPushBridge.dismissIncomingCall(appCtx, preId, markCancelled = true)
                teardownRoomOnly()
              }
            } else if (targetRoom.remoteParticipants.isEmpty() && (snapshot.status == "connected" || !snapshot.isCaller)) {
              endCall(appCtx, notifyRemote = false, reason = "remote_left")
            }
          }

          is RoomEvent.TrackPublished -> {
            if (snapshot.active) {
              val remotePub = event.publication as? RemoteTrackPublication
              if (remotePub != null && !remotePub.subscribed) {
                try {
                  remotePub.setSubscribed(true)
                } catch (_: Throwable) {
                }
              }
              syncTracksFromRoom(targetRoom)
            }
          }

          is RoomEvent.TrackSubscribed -> {
            if (snapshot.active) {
              syncTracksFromRoom(targetRoom)
              checkMediaReady(targetRoom, gen, appCtx)
            }
          }

          is RoomEvent.TrackUnsubscribed -> {
            if (snapshot.active) {
              syncTracksFromRoom(targetRoom)
            }
          }

          is RoomEvent.TrackMuted, is RoomEvent.TrackUnmuted -> {
            if (snapshot.active) {
              syncTracksFromRoom(targetRoom)
            }
          }

          is RoomEvent.ConnectionQualityChanged -> {
            if (snapshot.active && event.participant == targetRoom.localParticipant) {
              val mapped = when (event.quality) {
                ConnectionQuality.EXCELLENT -> "excellent"
                ConnectionQuality.GOOD -> "good"
                ConnectionQuality.POOR -> "poor"
                ConnectionQuality.LOST -> "lost"
                else -> "unknown"
              }
              if (mapped != snapshot.connectionQuality) {
                updateSnapshot(snapshot.copy(connectionQuality = mapped))
              }
            }
          }

          is RoomEvent.Reconnecting -> {
            if (snapshot.active) {
              updateSnapshot(snapshot.copy(status = "reconnecting"))
              updateOngoingFgs()
            }
          }

          is RoomEvent.Reconnected -> {
            if (snapshot.active) {
              val nextStatus = if (snapshot.connectedAtMs > 0L) "connected" else "connecting"
              updateSnapshot(snapshot.copy(status = nextStatus))
              subscribeAllRemoteTracks(targetRoom)
              syncTracksFromRoom(targetRoom)
              audioHandler?.selectOutput(snapshot.isSpeakerOn)
              updateOngoingFgs()
            }
          }

          is RoomEvent.Disconnected -> {
            if (snapshot.active && sessionGen.get() == gen) {
              endCall(appCtx, notifyRemote = false, reason = "disconnected")
            }
          }

          else -> Unit
        }
      }
    }
  }

  private fun checkMediaReady(targetRoom: Room, gen: Long, appCtx: Context) {
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return
    if (snapshot.isCaller && !snapshot.callAccepted) return
    if (snapshot.status == "connected") return

    val firstRemote = targetRoom.remoteParticipants.values.firstOrNull() ?: return
    val remoteAudioPub = firstRemote.getTrackPublication(Track.Source.MICROPHONE) as? RemoteTrackPublication
    if (remoteAudioPub != null && remoteAudioPub.subscribed && remoteAudioPub.track != null) {
      markCallConnected(appCtx)
      return
    }

    subscribeAllRemoteTracks(targetRoom)
    if (mediaReadyFallbackJob == null || mediaReadyFallbackJob?.isActive != true) {
      mediaReadyFallbackJob = scope.launch {
        delay(850L)
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch
        if (snapshot.status == "connected") return@launch
        if (snapshot.isCaller && !snapshot.callAccepted) return@launch
        if (targetRoom.remoteParticipants.isNotEmpty()) {
          markCallConnected(appCtx)
        }
      }
    }
  }

  private fun markCallConnected(appCtx: Context) {
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    stopRingbackTone()

    val connectedAt = if (snapshot.connectedAtMs > 0L) snapshot.connectedAtMs else System.currentTimeMillis()
    updateSnapshot(
      snapshot.copy(
        callAccepted = true,
        status = "connected",
        connectedAtMs = connectedAt,
      )
    )
    updateOngoingFgs()
    CallPushBridge.emitNativeCallStateToJs(snapshot)
  }

  private fun syncTracksFromRoom(targetRoom: Room) {
    val localCamPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
    val publishedLocalVideo = if (localCamPub != null && !localCamPub.muted) {
      localCamPub.track as? VideoTrack
    } else {
      null
    }
    val localVideo = publishedLocalVideo ?: previewVideoTrack

    val firstRemote = targetRoom.remoteParticipants.values.firstOrNull()
    val remoteCamPub = firstRemote?.getTrackPublication(Track.Source.CAMERA)
    val remoteVideo = if (remoteCamPub != null && !remoteCamPub.muted) {
      remoteCamPub.track as? VideoTrack
    } else {
      null
    }
    val remoteMicPub = firstRemote?.getTrackPublication(Track.Source.MICROPHONE)
    val remoteAudioMuted = remoteMicPub?.muted ?: false

    val tracksChanged = (localVideo !== currentLocalVideoTrack) || (remoteVideo !== currentRemoteVideoTrack)
    currentLocalVideoTrack = localVideo
    currentRemoteVideoTrack = remoteVideo

    val hasRemoteVid = remoteVideo != null
    val remoteVidMuted = !hasRemoteVid
    val nextType = if (hasRemoteVid && snapshot.callType == "voice") "video" else snapshot.callType

    if (
      snapshot.remoteHasVideo != hasRemoteVid ||
      snapshot.remoteVideoMuted != remoteVidMuted ||
      snapshot.remoteAudioMuted != remoteAudioMuted ||
      snapshot.callType != nextType
    ) {
      updateSnapshot(
        snapshot.copy(
          remoteHasVideo = hasRemoteVid,
          remoteVideoMuted = remoteVidMuted,
          remoteAudioMuted = remoteAudioMuted,
          callType = nextType,
        )
      )
    }

    if (tracksChanged) {
      notifyTracksChanged()
    }
  }

  private fun updateSnapshot(next: NativeCallSnapshot) {
    snapshot = next
    val list = listeners.toList()
    mainHandler.post {
      for (l in list) {
        try {
          l.onStateChanged(next)
        } catch (_: Throwable) {
        }
      }
    }
  }

  private fun notifyTracksChanged() {
    val localVid = currentLocalVideoTrack
    val remoteVid = currentRemoteVideoTrack
    val list = listeners.toList()
    mainHandler.post {
      for (l in list) {
        try {
          l.onTracksChanged(localVid, remoteVid)
        } catch (_: Throwable) {
        }
      }
    }
  }

  private fun updateOngoingFgs() {
    val appCtx = appContextRef ?: return
    val snap = snapshot
    if (!snap.active) return
    CallPushBridge.startCallForegroundService(
      context = appCtx,
      callerName = snap.peerName,
      callType = snap.callType,
      callStatus = snap.status,
      isMicMuted = snap.isMicMuted,
      hasCamera = snap.callType == "video" && !snap.isCameraOff,
      connectedAtMs = snap.connectedAtMs,
    )
  }

  private fun launchActiveCallActivity(context: Context) {
    val intent = Intent(context.applicationContext, ActiveCallActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
        Intent.FLAG_ACTIVITY_NO_ANIMATION
    }
    try {
      context.applicationContext.startActivity(intent)
    } catch (_: Throwable) {
    }
  }

  private fun startRingbackTone() {
    if (ringbackJob?.isActive == true) return
    ringbackJob = scope.launch {
      var tg: ToneGenerator? = null
      try {
        tg = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 55)
        while (snapshot.active && snapshot.isCaller && snapshot.status == "ringing" && !snapshot.callAccepted) {
          tg.startTone(ToneGenerator.TONE_SUP_RINGTONE, 1400)
          delay(3200L)
        }
      } catch (_: Throwable) {
      } finally {
        try {
          tg?.stopTone()
          tg?.release()
        } catch (_: Throwable) {
        }
      }
    }
  }

  private fun stopRingbackTone() {
    ringbackJob?.cancel()
    ringbackJob = null
  }

  private fun hasPermission(context: Context, permission: String): Boolean {
    return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
  }

  private fun normalizeCallType(raw: String?): String {
    val v = raw?.trim()?.lowercase().orEmpty()
    return if (v == "voice" || v == "audio") "voice" else "video"
  }
}
