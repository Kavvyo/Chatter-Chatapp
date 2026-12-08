package com.kavindu.chatter

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.util.Log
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
import io.livekit.android.room.participant.AudioPresets
import io.livekit.android.room.participant.AudioTrackPublishDefaults
import io.livekit.android.room.participant.BackupVideoCodec
import io.livekit.android.room.participant.ConnectionQuality
import io.livekit.android.room.participant.VideoTrackPublishDefaults
import io.livekit.android.room.participant.VideoTrackPublishOptions
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalAudioTrack
import io.livekit.android.room.track.LocalAudioTrackOptions
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoEncoding
import io.livekit.android.room.track.VideoPreset169
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.PeerConnection
import livekit.org.webrtc.RtpParameters
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume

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
  val isOnExternalHold: Boolean = false,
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

    @Volatile
    private var explicitSpeakerOverride: Boolean = false

    @Volatile
    private var listenerRegistered: Boolean = false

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
      explicitSpeakerOverride = false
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
      explicitSpeakerOverride = false
      applySpeakerPreference(useSpeaker)
      if (!listenerRegistered) {
        listenerRegistered = true
        try {
          delegate.registerAudioDeviceChangeListener { devices, selected ->
            if (started && explicitSpeakerOverride && selected !is AudioDevice.Speakerphone) {
              val spk = devices.firstOrNull { it is AudioDevice.Speakerphone }
              if (spk != null) {
                try {
                  delegate.selectDevice(spk)
                } catch (_: Throwable) {
                }
              }
            }
          }
        } catch (_: Throwable) {
        }
      }
      if (!started) {
        started = true
        try {
          delegate.start()
        } catch (_: Throwable) {
          started = false
        }
      }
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
      explicitSpeakerOverride = useSpeaker
      applySpeakerPreference(useSpeaker)
      if (!started) return
      try {
        if (useSpeaker) {
          val spk = delegate.availableAudioDevices.firstOrNull { it is AudioDevice.Speakerphone }
          if (spk != null) {
            delegate.selectDevice(spk)
          }
        } else {
          // Clear any sticky speaker override so AudioSwitch cleanly auto-routes
          // Bluetooth > Wired Headset > Earpiece and adapts immediately on hot-plug/unplug!
          delegate.selectDevice(null)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private const val TAG = "ChatterCall"

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sessionGen = AtomicLong(0L)
  private val isConnectingAttempt = AtomicBoolean(false)
  private val webRtcWarmedUp = AtomicBoolean(false)
  private val listeners = CopyOnWriteArrayList<Listener>()
  private val eglLock = Any()

  @Volatile
  private var sharedEglBase: EglBase? = null

  /**
   * Lazily initializes a single process-wide GPU [EglBase] shared across all LiveKit rooms via
   * [LiveKitOverrides.eglBase]. Eliminates ~150-250ms of EGL context creation on every call and
   * prevents renderer-teardown races because LiveKit never releases an overridden [EglBase].
   */
  private fun getOrCreateSharedEglBase(): EglBase? {
    sharedEglBase?.let { return it }
    return synchronized(eglLock) {
      sharedEglBase ?: try {
        EglBase.create().also { sharedEglBase = it }
      } catch (t: Throwable) {
        Log.w(TAG, "getOrCreateSharedEglBase failed, using LiveKit default", t)
        null
      }
    }
  }

  /**
   * Singleton OkHttpClient shared between LiveKit signaling WebSockets (`LiveKitOverrides`)
   * and our pre-call DNS/TLS/regional-edge warm-ups so DNS entries, TLS 1.3 session tickets,
   * and HTTP keep-alive sockets stay hot inside LiveKit's exact connection pool.
   */
  private val sharedOkHttpClient: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectionPool(ConnectionPool(5, 5, TimeUnit.MINUTES))
      .connectTimeout(10, TimeUnit.SECONDS)
      .readTimeout(10, TimeUnit.SECONDS)
      .writeTimeout(10, TimeUnit.SECONDS)
      .retryOnConnectionFailure(true)
      .build()
  }

  @Volatile
  private var lastHeadWarmUrl: String = ""

  @Volatile
  private var lastHeadWarmAtMs: Long = 0L

  @Volatile
  private var lastRegionRefreshAtMs: Long = 0L

  @Volatile
  private var acceptTappedAtMs: Long = 0L

  private const val HEAD_WARM_COOLDOWN_MS = 30_000L
  private const val REGION_REFRESH_INTERVAL_MS = 30L * 60L * 1000L

  @Volatile
  private var lastCallEndedAtMs: Long = 0L

  @Volatile
  private var remoteLeftGraceJob: Job? = null

  @Volatile
  private var audioHealthJob: Job? = null

  @Volatile
  private var publishTracksJob: Job? = null

  @Volatile
  private var publishTracksStartedForGen: Long = -1L

  @Volatile
  private var preHoldMicMuted: Boolean = false

  @Volatile
  private var preHoldCameraOff: Boolean = true

  /**
   * Pre-loads `liblkjingle_peerconnection_so.so`, GPU [EglBase], and [sharedOkHttpClient] TLS stack
   * asynchronously right at Application startup so first-call room creation has minimal overhead
   * (works even on killed-app FCM wake).
   */
  @JvmStatic
  fun warmUpWebRtc(context: Context) {
    if (!webRtcWarmedUp.compareAndSet(false, true)) return
    val appCtx = context.applicationContext
    appContextRef = appCtx
    scope.launch {
      try {
        LiveKit.init(appCtx)
        // Touch shared OkHttpClient + shared GPU EglBase off the critical call path!
        sharedOkHttpClient
        getOrCreateSharedEglBase()
        Log.i(TAG, "warmUpWebRtc: LiveKit WebRTC + shared EglBase initialized")
        if (!snapshot.active && prewarmRoomName == null) {
          val knownUrl = CallPushBridge.getLastKnownLiveKitUrl(appCtx)
          if (knownUrl.isNotEmpty()) {
            warmUpEndpoint(appCtx, knownUrl, "", skipRegionRefreshIfCached = true)
          }
        }
      } catch (t: Throwable) {
        webRtcWarmedUp.set(false)
        Log.e(TAG, "warmUpWebRtc failed", t)
      }
    }
  }

  private fun toHttpsBase(rawUrl: String): String {
    val trimmed = rawUrl.trim()
    return when {
      trimmed.startsWith("wss://", ignoreCase = true) -> "https://" + trimmed.substring(6)
      trimmed.startsWith("ws://", ignoreCase = true) -> "http://" + trimmed.substring(5)
      trimmed.startsWith("https://", ignoreCase = true) || trimmed.startsWith("http://", ignoreCase = true) -> trimmed
      else -> "https://$trimmed"
    }.trimEnd('/')
  }

  private fun headWarmWithSharedClient(httpUrl: String) {
    val clean = httpUrl.trim().trimEnd('/')
    if (clean.isEmpty()) return
    val now = System.currentTimeMillis()
    if (clean == lastHeadWarmUrl && now - lastHeadWarmAtMs < HEAD_WARM_COOLDOWN_MS) return
    lastHeadWarmUrl = clean
    lastHeadWarmAtMs = now
    try {
      val req = Request.Builder().url(clean).head().build()
      sharedOkHttpClient.newCall(req).execute().use { /* keep TLS session + DNS warm */ }
    } catch (_: Throwable) {
      if (lastHeadWarmUrl == clean) {
        lastHeadWarmAtMs = 0L
      }
    }
  }

  /**
   * Pre-warms LiveKit Cloud regional routing + DNS + TLS 1.3 session tickets directly inside
   * [sharedOkHttpClient] (the exact OkHttpClient passed to LiveKit via [LiveKitOverrides]).
   * Persists the nearest regional edge URL so even a killed app woken by FCM connects straight
   * to the closest edge data center at t=0ms.
   */
  fun warmUpEndpoint(
    context: Context?,
    livekitUrl: String,
    token: String = "",
    skipRegionRefreshIfCached: Boolean = false,
  ) {
    val raw = livekitUrl.trim().trimEnd('/')
    if (raw.isEmpty()) return
    val appCtx = context?.applicationContext ?: appContextRef
    if (appCtx != null) {
      appContextRef = appCtx
    }
    scope.launch {
      try {
        val httpBase = toHttpsBase(raw)
        val parsed = URL(httpBase)
        val isCloud = parsed.host.endsWith(".livekit.cloud", ignoreCase = true) ||
          parsed.host.endsWith(".livekit.run", ignoreCase = true)

        val existingRegional = CallPushBridge.getCachedRegionalUrl(appCtx, raw)
        val persistedAgeMs = if (existingRegional.isNotEmpty()) {
          CallPushBridge.getCachedRegionalAgeMs(appCtx, raw)
        } else {
          Long.MAX_VALUE
        }
        if (existingRegional.isNotEmpty()) {
          // Immediately warm the cached regional edge inside LiveKit's exact OkHttpClient pool
          headWarmWithSharedClient(toHttpsBase(existingRegional))
        } else {
          headWarmWithSharedClient(httpBase)
        }

        val now = System.currentTimeMillis()
        // Never compete with an active killed-app FCM call connect for /settings/regions when a
        // cached regional edge is already persisted; refresh in the background when idle or stale.
        val needsRegionRefresh = isCloud && token.isNotBlank() && (
          existingRegional.isEmpty() ||
            (!skipRegionRefreshIfCached && persistedAgeMs > REGION_REFRESH_INTERVAL_MS && now - lastRegionRefreshAtMs > 60_000L)
          )
        if (needsRegionRefresh) {
          lastRegionRefreshAtMs = now
          try {
            val req = Request.Builder()
              .url("$httpBase/settings/regions")
              .header("Authorization", "Bearer $token")
              .get()
              .build()
            sharedOkHttpClient.newCall(req).execute().use { resp ->
              if (resp.isSuccessful) {
                val body = resp.body?.string().orEmpty()
                if (body.isNotEmpty()) {
                  val regions = JSONObject(body).optJSONArray("regions")
                  val firstUrl = regions?.optJSONObject(0)?.optString("url").orEmpty().trim()
                  val lower = firstUrl.lowercase()
                  if (lower.startsWith("wss://") || lower.startsWith("https://")) {
                    val wsUrl = if (lower.startsWith("https://")) {
                      "wss://" + firstUrl.substring(8)
                    } else {
                      firstUrl
                    }
                    val edgeHost = try { URL(toHttpsBase(wsUrl)).host.lowercase() } catch (_: Throwable) { "" }
                    if (edgeHost.endsWith(".livekit.cloud") || edgeHost.endsWith(".livekit.run")) {
                      CallPushBridge.cacheRegionalUrl(appCtx, raw, wsUrl)
                      Log.i(TAG, "warmUpEndpoint: cached regional edge=$wsUrl")
                      if (wsUrl != existingRegional) {
                        headWarmWithSharedClient(toHttpsBase(wsUrl))
                      }
                    }
                  }
                }
              }
            }
          } catch (_: Throwable) {
            lastRegionRefreshAtMs = 0L
          }
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun wasRecentlyInCall(windowMs: Long = 6_000L): Boolean {
    val endedAt = lastCallEndedAtMs
    return endedAt > 0L && (System.currentTimeMillis() - endedAt) in 0L..windowMs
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
  private val cameraMutex = Mutex()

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

  fun initVideoRenderer(renderer: TextureViewRenderer): Int {
    val activeRoom = room ?: return 0
    return try {
      activeRoom.initVideoRenderer(renderer)
      System.identityHashCode(activeRoom)
    } catch (t: Throwable) {
      Log.e(TAG, "initVideoRenderer failed", t)
      0
    }
  }

  fun getActiveRoomIdentity(): Int = room?.let { System.identityHashCode(it) } ?: 0

  /**
   * Silent native pre-connect WHILE RINGING (works even when the app was completely killed!).
   * Completes DNS + TLS + WebSocket + WARP DTLS/ICE/TURN before Accept tap.
   * Runs 100% asynchronously off the FCM thread so it can never delay or block incoming call alerts.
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
    if (CallPushBridge.getCachedRegionalUrl(appCtx, url).isEmpty()) {
      warmUpEndpoint(appCtx, url, token)
    }

    synchronized(stateLock) {
      if (prewarmRoomName == callId && prewarmToken == token && (room != null || prewarmConnectJob?.isActive == true)) {
        return
      }
      prewarmRoomName = callId
      prewarmToken = token
      prewarmUrl = url
    }

    val gen = sessionGen.incrementAndGet()
    val normalizedType = normalizeCallType(payload.callType)

    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = scope.launch {
      delay(58_000L)
      if (sessionGen.get() == gen && !snapshot.active && prewarmRoomName == callId) {
        teardownRoomOnly()
      }
    }

    prewarmConnectJob?.cancel()
    prewarmConnectJob = scope.launch {
      try {
        if (sessionGen.get() != gen || snapshot.active || CallPushBridge.isCallCancelled(callId)) {
          return@launch
        }
        val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
        val deferredAudio = DeferredCallAudioHandler(appCtx)
        val newRoom = createConfiguredRoom(appCtx, normalizedType, transport, deferredAudio)

        val staleRoom: Room?
        val staleAudio: DeferredCallAudioHandler?
        synchronized(stateLock) {
          if (sessionGen.get() != gen || snapshot.active) {
            staleRoom = newRoom
            staleAudio = deferredAudio
          } else {
            staleRoom = room
            staleAudio = audioHandler
            room = newRoom
            audioHandler = deferredAudio
            prewarmRoomName = callId
            prewarmToken = token
            prewarmUrl = url
          }
        }
        if (staleRoom != null && staleRoom !== room) {
          try { staleRoom.disconnect() } catch (_: Throwable) {}
          try { staleRoom.release() } catch (_: Throwable) {}
          try { staleAudio?.stop() } catch (_: Throwable) {}
        }
        if (sessionGen.get() != gen || room !== newRoom || snapshot.active) {
          return@launch
        }

        startRoomEventCollector(newRoom, gen, appCtx)
        Log.i(TAG, "prewarmIncoming: connecting room=$callId transport=$transport")
        val ok = connectRoomWithCellularFallback(
          targetRoom = newRoom,
          gen = gen,
          rawUrl = url,
          token = token,
          autoSubscribe = false,
        )
        Log.i(TAG, "prewarmIncoming: room=$callId connected=$ok state=${newRoom.state}")
      } catch (ce: CancellationException) {
        throw ce
      } catch (t: Throwable) {
        Log.e(TAG, "prewarmIncoming failed for room=$callId", t)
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

    val effectiveToken = payload.token.trim().ifEmpty { prewarmToken.orEmpty() }
    val effectiveUrl = payload.livekitUrl.trim()
      .ifEmpty { prewarmUrl.orEmpty() }
      .ifEmpty { CallPushBridge.getLastKnownLiveKitUrl(appCtx) }

    val canPromote = synchronized(stateLock) {
      room != null && prewarmRoomName == callId && (effectiveToken.isEmpty() || prewarmToken == effectiveToken)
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
      Log.i(TAG, "acceptIncomingCall: promoting prewarmed room=$callId state=${targetRoom.state}")
    } else {
      teardownRoomOnly()
      gen = sessionGen.incrementAndGet()
      val transport = CallPushBridge.getCurrentNetworkTransport(appCtx)
      targetAudio = DeferredCallAudioHandler(appCtx)
      targetRoom = try {
        createConfiguredRoom(appCtx, normalizedType, transport, targetAudio)
      } catch (t: Throwable) {
        Log.e(TAG, "acceptIncomingCall: createConfiguredRoom failed", t)
        CallPushBridge.stopCallForegroundService(appCtx)
        return
      }
      inFlightPrewarm = null
      synchronized(stateLock) {
        room = targetRoom
        audioHandler = targetAudio
      }
      startRoomEventCollector(targetRoom, gen, appCtx)
      Log.i(TAG, "acceptIncomingCall: created fresh room=$callId")
    }

    // 2. Activate communication audio session & native OS monitors (Wi-Fi<->4G handoff, GSM hold, screen-off)
    acceptTappedAtMs = System.currentTimeMillis()
    targetAudio.activate(initialSpeaker)
    CallPushBridge.setNativeCallMonitorsActive(appCtx, true)

    // 3. Publish active state & immediately fire media pipeline before launching ActiveCallActivity!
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

    // At t=0ms of Accept tap: if prewarm room is ALREADY connected, subscribe & publish immediately.
    // Otherwise connectJob waits until Room.State.CONNECTED so we never collide tracks mid-handshake.
    if (targetRoom.state == Room.State.CONNECTED) {
      subscribeAllRemoteTracks(targetRoom)
      launchInitialTracksPublish(appCtx, targetRoom, gen)
    }

    CallPushBridge.emitNativeCallStateToJs(snapshot)
    launchActiveCallActivity(appCtx)

    // 4. Finish connect (0ms if already prewarmed!) -> subscribe all remote tracks -> publish mic & cam
    connectJob?.cancel()
    connectJob = scope.launch {
      try {
        if (inFlightPrewarm != null && inFlightPrewarm.isActive) {
          val joined = withTimeoutOrNull(6000L) {
            inFlightPrewarm.join()
            true
          } ?: false
          if (!joined && inFlightPrewarm.isActive) {
            Log.w(TAG, "acceptIncomingCall: cancelling stalled prewarm before fresh connect")
            try {
              inFlightPrewarm.cancelAndJoin()
            } catch (_: Throwable) {
            }
          }
        }
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch

        // If prewarm signaling finished and ICE is actively completing, wait for it instead of reconnecting!
        if (targetRoom.state == Room.State.CONNECTING) {
          awaitRoomConnected(targetRoom, gen, 4500L)
        }
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch

        if (targetRoom.state != Room.State.CONNECTED) {
          if (effectiveUrl.isEmpty() || effectiveToken.isEmpty()) {
            Log.e(TAG, "acceptIncomingCall: missing LiveKit URL/token for room=$callId")
            if (sessionGen.get() == gen && snapshot.active) {
              endCall(appCtx, notifyRemote = true, reason = "failed")
            }
            return@launch
          }
          val connected = connectRoomWithCellularFallback(
            targetRoom = targetRoom,
            gen = gen,
            rawUrl = effectiveUrl,
            token = effectiveToken,
            autoSubscribe = true,
          )
          if (!connected) {
            Log.e(TAG, "acceptIncomingCall: failed all connect attempts for room=$callId")
            if (sessionGen.get() == gen && snapshot.active) {
              endCall(appCtx, notifyRemote = true, reason = "failed")
            }
            return@launch
          }
        }

        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch

        // Subscribe to all remote tracks IMMEDIATELY (0ms if already prewarmed!)
        subscribeAllRemoteTracks(targetRoom)
        syncTracksFromRoom(targetRoom)
        checkMediaReady(targetRoom, gen, appCtx)

        // Ensure local mic (+ camera if video) publish is running (0ms no-op if already launched!)
        launchInitialTracksPublish(appCtx, targetRoom, gen)
      } catch (ce: CancellationException) {
        throw ce
      } catch (t: Throwable) {
        Log.e(TAG, "acceptIncomingCall connectJob error for room=$callId", t)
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
    val newRoom = try {
      createConfiguredRoom(appCtx, normalizedType, transport, deferredAudio)
    } catch (t: Throwable) {
      Log.e(TAG, "startOutgoingCall: createConfiguredRoom failed", t)
      CallPushBridge.stopCallForegroundService(appCtx)
      return
    }
    deferredAudio.activate(initialSpeaker)
    CallPushBridge.setNativeCallMonitorsActive(appCtx, true)

    synchronized(stateLock) {
      room = newRoom
      audioHandler = deferredAudio
    }
    startRoomEventCollector(newRoom, gen, appCtx)

    // Pre-warm LiveKit DNS + TLS + nearest regional edge socket at t=0ms in parallel with `callUser` signaling
    val knownLkUrl = CallPushBridge.getLastKnownLiveKitUrl(appCtx)
    if (knownLkUrl.isNotEmpty()) {
      val warmTarget = CallPushBridge.getCachedRegionalUrl(appCtx, knownLkUrl).ifEmpty { knownLkUrl }
      scope.launch {
        try {
          if (sessionGen.get() == gen && room === newRoom && newRoom.state == Room.State.DISCONNECTED) {
            newRoom.prepareConnection(warmTarget)
          }
        } catch (_: Throwable) {
        }
      }
    }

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
    if (CallPushBridge.getCachedRegionalUrl(appCtx, rawUrl).isEmpty()) {
      warmUpEndpoint(appCtx, rawUrl, rawToken)
    }

    connectJob?.cancel()
    connectJob = scope.launch {
      try {
        if (targetRoom.state != Room.State.CONNECTED) {
          val connected = connectRoomWithCellularFallback(
            targetRoom = targetRoom,
            gen = gen,
            rawUrl = rawUrl,
            token = rawToken,
            autoSubscribe = true,
          )
          if (!connected) {
            Log.e(TAG, "setOutgoingCredentials: failed all connect attempts for room=$cleanRoom")
            if (sessionGen.get() == gen && snapshot.active) {
              endCall(appCtx, notifyRemote = true, reason = "failed")
            }
            return@launch
          }
        }

        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@launch
        subscribeAllRemoteTracks(targetRoom)
        syncTracksFromRoom(targetRoom)
        launchInitialTracksPublish(appCtx, targetRoom, gen)
        if (snapshot.callAccepted) {
          checkMediaReady(targetRoom, gen, appCtx)
        }
      } catch (ce: CancellationException) {
        throw ce
      } catch (t: Throwable) {
        Log.e(TAG, "setOutgoingCredentials error for room=$cleanRoom", t)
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
    // Route through deduplicated launchInitialTracksPublish so we NEVER open two Camera2 sessions in parallel!
    launchInitialTracksPublish(appCtx, targetRoom, gen)
  }

  /**
   * Called from [ActiveCallActivity.onResume] once the call UI is genuinely in the foreground.
   * Recovers local camera capture if an earlier background/lock-screen accept attempt was rejected
   * by Android 14/15 background camera restrictions.
   */
  fun onActivityResumed(context: Context) {
    val appCtx = context.applicationContext
    appContextRef = appCtx
    if (!snapshot.active) return
    val targetRoom = room ?: return
    val gen = sessionGen.get()
    if (cameraAutoPausedForPrivacy) {
      setCameraAutoPaused(false)
    }
    if (
      snapshot.callType == "video" &&
      !snapshot.isCameraOff &&
      !snapshot.isOnExternalHold &&
      targetRoom.state == Room.State.CONNECTED &&
      hasPermission(appCtx, Manifest.permission.CAMERA)
    ) {
      scope.launch {
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
          return@launch
        }
        val camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
        if (camPub == null || camPub.track == null || camPub.muted) {
          ensureLocalCameraPublished(appCtx, targetRoom, gen)
          syncTracksFromRoom(targetRoom)
        }
      }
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
        cameraMutex.withLock {
          targetRoom.localParticipant.setCameraEnabled(!nextCameraOff)
        }
        syncTracksFromRoom(targetRoom)
      } catch (t: Throwable) {
        Log.e(TAG, "toggleCamera failed", t)
      }
    }
  }

  /**
   * Automatically pauses local mic & camera when an external GSM/SIM phone call or another VoIP
   * app takes Android AudioFocus, and seamlessly restores them once the external call finishes.
   */
  fun setExternalCallHold(onHold: Boolean) {
    if (!snapshot.active) return
    if (snapshot.isOnExternalHold == onHold) return
    val targetRoom = room ?: return
    val appCtx = appContextRef

    if (onHold) {
      preHoldMicMuted = snapshot.isMicMuted
      preHoldCameraOff = snapshot.isCameraOff
      Log.i(TAG, "setExternalCallHold(true): pausing Chatter mic/cam for external GSM call")
      updateSnapshot(snapshot.copy(isOnExternalHold = true))
      scope.launch {
        try {
          targetRoom.localParticipant.setMicrophoneEnabled(false)
        } catch (_: Throwable) {
        }
        try {
          if (!preHoldCameraOff) {
            cameraMutex.withLock {
              targetRoom.localParticipant.setCameraEnabled(false)
            }
          }
        } catch (_: Throwable) {
        }
        syncTracksFromRoom(targetRoom)
      }
    } else {
      Log.i(TAG, "setExternalCallHold(false): resuming Chatter mic/cam after external GSM call")
      updateSnapshot(snapshot.copy(isOnExternalHold = false))
      audioHandler?.activate(snapshot.isSpeakerOn)
      scope.launch {
        try {
          if (!preHoldMicMuted && !snapshot.isMicMuted && (appCtx == null || hasPermission(appCtx, Manifest.permission.RECORD_AUDIO))) {
            targetRoom.localParticipant.setMicrophoneEnabled(true)
          }
        } catch (_: Throwable) {
        }
        try {
          if (!preHoldCameraOff && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy && (appCtx == null || hasPermission(appCtx, Manifest.permission.CAMERA))) {
            cameraMutex.withLock {
              targetRoom.localParticipant.setCameraEnabled(true)
            }
          }
        } catch (_: Throwable) {
        }
        syncTracksFromRoom(targetRoom)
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
            cameraMutex.withLock {
              targetRoom.localParticipant.setCameraEnabled(false)
            }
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
              cameraMutex.withLock {
                targetRoom.localParticipant.setCameraEnabled(true)
              }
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
          targetRoom.audioTrackPublishDefaults = AudioTrackPublishDefaults(
            audioBitrate = AudioPresets.SPEECH.maxBitrate,
            dtx = true,
            red = false,
          )
        } catch (_: Throwable) {
        }
        try {
          cameraMutex.withLock {
            val camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
            val localVid = camPub?.track as? LocalVideoTrack
            if (localVid != null && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy) {
              val captureParams = VideoCaptureParameter(
                width = 640,
                height = 360,
                maxFps = if (transport == "wifi") 24 else 20,
              )
              localVid.restartTrack(
                LocalVideoTrackOptions(
                  position = if (snapshot.isFrontCamera) CameraPosition.FRONT else CameraPosition.BACK,
                  captureParams = captureParams,
                )
              )
            }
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
        cameraMutex.withLock {
          val pub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
          val localTrack = pub?.track as? LocalVideoTrack
          localTrack?.switchCamera(
            position = if (nextFront) CameraPosition.FRONT else CameraPosition.BACK
          )
        }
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

  /**
   * Called when backend broadcasts `callHandledElsewhere` (e.g. answered on another device, OR
   * echoed back to this same device right after HTTP `accept`!).
   * NEVER terminates an already-active call on this device — only cleans up an unaccepted prewarm.
   */
  fun handleCallHandledElsewhere(context: Context, roomName: String?) {
    if (snapshot.active) {
      Log.i(TAG, "handleCallHandledElsewhere ignored: call is active on this device room=${snapshot.roomName}")
      return
    }
    val cleanId = roomName?.trim().orEmpty()
    val matchesPrewarm = cleanId.isEmpty() || prewarmRoomName == cleanId
    if (matchesPrewarm && prewarmRoomName != null) {
      teardownRoomOnly()
    }
  }

  fun handleRemoteCancelled(context: Context, roomName: String?) {
    val cleanId = roomName?.trim().orEmpty()
    val matchesPrewarm = cleanId.isEmpty() || prewarmRoomName == cleanId
    val matchesActive = snapshot.active && (cleanId.isEmpty() || snapshot.roomName == cleanId)

    if (matchesActive) {
      Log.i(TAG, "handleRemoteCancelled: ending active room=${snapshot.roomName}")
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
    if (wasActive) {
      lastCallEndedAtMs = System.currentTimeMillis()
      Log.i(TAG, "endCall: room=${prev.roomName} notifyRemote=$notifyRemote reason=$reason")
    }
    stopRingbackTone()
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null
    remoteLeftGraceJob?.cancel()
    remoteLeftGraceJob = null
    audioHealthJob?.cancel()
    audioHealthJob = null
    connectJob?.cancel()
    connectJob = null

    teardownRoomOnly()
    CallPushBridge.setNativeCallMonitorsActive(appCtx, false)
    CallPushBridge.stopCallForegroundService(appCtx)

    if (wasActive) {
      playShortCueTone(ToneGenerator.TONE_PROP_ACK, 150, 42)
      updateSnapshot(NativeCallSnapshot(active = false, status = "ended"))
      CallPushBridge.emitNativeCallStateToJs(snapshot)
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
      cameraMutex.withLock {
        try {
          if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
            return@withLock
          }
          if (previewVideoTrack != null || targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA) != null) {
            return@withLock
          }
          val preview = targetRoom.localParticipant.createVideoTrack()
          preview.start()
          preview.startCapture()
          if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isCameraOff || cameraAutoPausedForPrivacy) {
            try {
              preview.stop()
              preview.dispose()
            } catch (_: Throwable) {
            }
            return@withLock
          }
          previewVideoTrack = preview
          currentLocalVideoTrack = preview
          notifyTracksChanged()
        } catch (t: Throwable) {
          Log.w(TAG, "startEarlyLocalCameraPreview failed", t)
        }
      }
    }
  }

  private fun detachActivityRenderersSync() {
    val act = activeActivityRef?.get() ?: return
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try {
        act.detachAndReleaseRenderers()
      } catch (_: Throwable) {
      }
      return
    }
    val latch = CountDownLatch(1)
    mainHandler.post {
      try {
        act.detachAndReleaseRenderers()
      } catch (_: Throwable) {
      } finally {
        latch.countDown()
      }
    }
    try {
      latch.await(400L, TimeUnit.MILLISECONDS)
    } catch (_: Throwable) {
    }
  }

  private fun detachTrackFromActivitySync(track: VideoTrack) {
    val act = activeActivityRef?.get() ?: return
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try {
        act.detachTrackIfBound(track)
      } catch (_: Throwable) {
      }
      return
    }
    val latch = CountDownLatch(1)
    mainHandler.post {
      try {
        act.detachTrackIfBound(track)
      } catch (_: Throwable) {
      } finally {
        latch.countDown()
      }
    }
    try {
      latch.await(250L, TimeUnit.MILLISECONDS)
    } catch (_: Throwable) {
    }
  }

  private fun releasePreviewTrack() {
    previewCaptureJob?.cancel()
    previewCaptureJob = null
    val preview = previewVideoTrack ?: return
    previewVideoTrack = null
    if (currentLocalVideoTrack === preview) {
      currentLocalVideoTrack = null
    }
    // Detach from ActiveCallActivity TextureViewRenderer BEFORE disposing native track!
    detachTrackFromActivitySync(preview)
    notifyTracksChanged()
    try {
      preview.stop()
    } catch (_: Throwable) {
    }
    try {
      preview.dispose()
    } catch (_: Throwable) {
    }
  }

  private fun teardownRoomOnly() {
    sessionGen.incrementAndGet()
    isConnectingAttempt.set(false)
    cameraAutoPausedForPrivacy = false
    eventCollectorJob?.cancel()
    eventCollectorJob = null
    prewarmConnectJob?.cancel()
    prewarmConnectJob = null
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null
    remoteLeftGraceJob?.cancel()
    remoteLeftGraceJob = null
    audioHealthJob?.cancel()
    audioHealthJob = null
    publishTracksJob?.cancel()
    publishTracksJob = null
    publishTracksStartedForGen = -1L
    acceptTappedAtMs = 0L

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

    // CRITICAL: Detach & release all TextureViewRenderers on the main thread BEFORE disposing
    // preview VideoTrack and oldRoom (which frees EglBase + PeerConnectionFactory in C++!).
    // Otherwise SurfaceEglRenderer or removeRenderer() hits a freed native pointer -> SIGSEGV/SIGABRT!
    detachActivityRenderersSync()
    releasePreviewTrack()
    notifyTracksChanged()

    if (oldRoom != null) {
      val wasConnecting = oldRoom.state == Room.State.CONNECTING
      scope.launch {
        // Workaround for upstream livekit-android v2.31.0 PeerConnectionTransport.setRemoteDescription
        // use-after-free SIGSEGV: if disconnect()/dispose() runs while setRemoteDescription() is
        // suspended mid-handshake, resuming into pendingCandidates.forEach { addIceCandidate() }
        // dereferences the freed C++ PeerConnection (0xaaaa...). Letting an in-flight SDP handshake
        // settle for 450ms in the background (UI & audio are already closed at 0ms) eliminates it.
        if (wasConnecting) {
          delay(450L)
        }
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
    // Match the old low-latency WebView build's lean speech & 360p/180p simulcast profile
    // so neither Wi-Fi nor mobile-data uplinks suffer router/carrier bufferbloat!
    val audioBitrate = AudioPresets.SPEECH.maxBitrate // 24 kbps clear voice
    val videoCapture = VideoCaptureParameter(
      width = 640,
      height = 360,
      maxFps = if (isWifi) 24 else 20,
    )
    val videoEncoding = if (isWifi) {
      VideoEncoding(maxBitrate = 450_000, maxFps = 24)
    } else {
      VideoEncoding(maxBitrate = 300_000, maxFps = 20)
    }

    val roomOptions = RoomOptions(
      adaptiveStream = true,
      dynacast = true,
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
        audioBitrate = audioBitrate,
        dtx = true,
        red = false,
      ),
      videoTrackPublishDefaults = VideoTrackPublishDefaults(
        videoEncoding = videoEncoding,
        simulcast = true,
        simulcastLayers = listOf(VideoPreset169.H180),
        videoCodec = "h264",
        backupCodec = BackupVideoCodec(
          codec = "vp8",
          encoding = VideoEncoding(maxBitrate = 300_000, maxFps = 20),
          simulcast = false,
        ),
        degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE,
      ),
    )

    // Ensure liblkjingle_peerconnection_so.so is initialized BEFORE any WebRTC object is touched.
    LiveKit.init(appCtx)
    webRtcWarmedUp.set(true)

    // Let LiveKit v2.31.0's RTCModule create its managed CustomVideoEncoderFactory
    // (already enableH264HighProfile = false -> zero B-frame reordering delay),
    // while sharing our pre-warmed OkHttpClient (DNS + TLS 1.3 tickets) and process-wide
    // GPU EglBase (saves ~150-250ms per call & avoids EGL teardown races)!
    val overrides = LiveKitOverrides(
      okHttpClient = sharedOkHttpClient,
      eglBase = getOrCreateSharedEglBase(),
      audioOptions = AudioOptions(
        audioOutputType = AudioType.CallAudioType(),
        audioHandler = deferredAudio,
        javaAudioDeviceModuleCustomizer = { builder ->
          // Disable OEM hardware NoiseSuppressor (often forces narrowband 8kHz telephone DSP &
          // double-processes on top of WebRTC's fullband 48kHz software NS), while keeping
          // hardware AEC and Android's standard VOICE_COMMUNICATION audio path (never force
          // setUseLowLatency(true) FAST-mixer, which causes HAL underruns & NetEQ jitter-buffer
          // latency blowup on Honor/Xiaomi/MediaTek devices).
          builder.setUseHardwareNoiseSuppressor(false)
        },
      ),
    )

    deferredAudio.applySpeakerPreference(callType == "video")
    return LiveKit.create(appCtx, roomOptions, overrides)
  }

  private fun buildRtcConfig(forceRelay: Boolean): PeerConnection.RTCConfiguration {
    return PeerConnection.RTCConfiguration(emptyList()).apply {
      // With singlePeerConnection + MAXBUNDLE + REQUIRE there is 1 bundled ICE transport;
      // a pool size of 2 gives instant pre-gathered candidates without allocating 8x extra sockets.
      iceCandidatePoolSize = 2
      bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
      rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
      if (forceRelay) {
        iceTransportsType = PeerConnection.IceTransportsType.RELAY
      }
    }
  }

  /**
   * LiveKit Android SDK v2.31.0's [Room.connect] returns as soon as signaling (`JoinResponse`)
   * completes while [Room.state] is still [Room.State.CONNECTING] — [Room.State.CONNECTED] only
   * flips later inside `Room.onEngineConnected()` once primary ICE reaches `PeerConnectionState.CONNECTED`.
   * Waiting here prevents disconnecting a healthy connection during its ~250–1000ms ICE handshake!
   */
  private suspend fun awaitRoomConnected(targetRoom: Room, gen: Long, timeoutMs: Long): Boolean {
    if (targetRoom.state == Room.State.CONNECTED) return true
    if (targetRoom.state == Room.State.DISCONNECTED) return false
    val deadline = System.currentTimeMillis() + timeoutMs
    return withTimeoutOrNull(timeoutMs) {
      while (System.currentTimeMillis() < deadline) {
        if (sessionGen.get() != gen || room !== targetRoom) return@withTimeoutOrNull false
        when (targetRoom.state) {
          Room.State.CONNECTED -> return@withTimeoutOrNull true
          Room.State.DISCONNECTED -> return@withTimeoutOrNull false
          else -> delay(15L)
        }
      }
      targetRoom.state == Room.State.CONNECTED
    } ?: (targetRoom.state == Room.State.CONNECTED)
  }

  /**
   * Connects to LiveKit using 1-RTT Single PeerConnection (`/rtc/v1` + WARP DTLS + SCTP SNAP)
   * directly against the cached nearest regional edge node on Attempt #1 (eliminating the second
   * Publisher PeerConnection handshake on Accept!), with fast automatic fallback to canonical
   * dual-PC + TURN/TLS relay (`IceTransportsType.RELAY`) on Attempt #2 for restrictive CGNAT.
   *
   * Sets [isConnectingAttempt] around the loop so intermediate `RoomEvent.Disconnected` events
   * during retry attempts can NEVER kill the active call prematurely!
   */
  private suspend fun connectRoomWithCellularFallback(
    targetRoom: Room,
    gen: Long,
    rawUrl: String,
    token: String,
    autoSubscribe: Boolean,
  ): Boolean {
    data class Attempt(
      val url: String,
      val isRegional: Boolean,
      val singlePeerConnection: Boolean,
      val forceRelay: Boolean,
      val timeoutMs: Long,
      val delayBeforeMs: Long,
    )

    val cleanRawUrl = rawUrl.trim().trimEnd('/')
    val cachedRegional = CallPushBridge.getCachedRegionalUrl(appContextRef, cleanRawUrl)
    val primaryUrl = cachedRegional.ifEmpty { cleanRawUrl }
    val usedRegional = cachedRegional.isNotEmpty() && cachedRegional != cleanRawUrl

    val attempts = listOf(
      Attempt(
        url = primaryUrl,
        isRegional = usedRegional,
        singlePeerConnection = false,
        forceRelay = false,
        timeoutMs = 5500L,
        delayBeforeMs = 0L,
      ),
      Attempt(
        url = cleanRawUrl,
        isRegional = false,
        singlePeerConnection = false,
        forceRelay = true,
        timeoutMs = 9500L,
        delayBeforeMs = 120L,
      ),
    )

    isConnectingAttempt.set(true)
    try {
      for ((idx, attempt) in attempts.withIndex()) {
        if (sessionGen.get() != gen || room !== targetRoom) return false
        if (attempt.delayBeforeMs > 0L) {
          delay(attempt.delayBeforeMs)
          if (sessionGen.get() != gen || room !== targetRoom) return false
        }
        try {
          if (targetRoom.state != Room.State.DISCONNECTED) {
            releasePreviewTrack()
            targetRoom.disconnect()
          }
          val opts = ConnectOptions(
            autoSubscribe = autoSubscribe,
            rtcConfig = buildRtcConfig(attempt.forceRelay),
            singlePeerConnection = attempt.singlePeerConnection,
          )
          val attemptStart = System.currentTimeMillis()
          Log.i(
            TAG,
            "connect attempt #${idx + 1}: url=${attempt.url} autoSub=$autoSubscribe spc=${attempt.singlePeerConnection} regional=${attempt.isRegional} relay=${attempt.forceRelay}",
          )
          val signalOk = withTimeoutOrNull(attempt.timeoutMs) {
            targetRoom.connect(attempt.url, token, opts)
            true
          } ?: false
          val signalMs = System.currentTimeMillis() - attemptStart
          if (signalOk) {
            val remainingMs = (attempt.timeoutMs - signalMs).coerceAtLeast(2500L)
            val iceConnected = awaitRoomConnected(targetRoom, gen, remainingMs)
            if (iceConnected && targetRoom.state == Room.State.CONNECTED) {
              val totalMs = System.currentTimeMillis() - attemptStart
              Log.i(
                TAG,
                "connect attempt #${idx + 1} SUCCEEDED in ${totalMs}ms (signal=${signalMs}ms, spc=${attempt.singlePeerConnection}, regional=${attempt.isRegional})",
              )
              return true
            }
          }
          Log.w(TAG, "connect attempt #${idx + 1} timed out or not connected (signalOk=$signalOk state=${targetRoom.state})")
          synchronized(stateLock) {
            if (publishTracksStartedForGen == gen) {
              publishTracksJob?.cancel()
              publishTracksJob = null
              publishTracksStartedForGen = -1L
            }
          }
          if (attempt.isRegional && idx == 0) {
            // Cached regional edge failed to connect — clear stale entry so future calls re-probe
            CallPushBridge.clearRegionalUrlCache(appContextRef)
          }
          if (targetRoom.state != Room.State.DISCONNECTED) {
            if (targetRoom.state == Room.State.CONNECTING) {
              delay(200L)
            }
            releasePreviewTrack()
            try { targetRoom.disconnect() } catch (_: Throwable) {}
          }
        } catch (ce: CancellationException) {
          throw ce
        } catch (t: Throwable) {
          Log.e(TAG, "connect attempt #${idx + 1} failed: ${t.javaClass.simpleName}: ${t.message}", t)
          synchronized(stateLock) {
            if (publishTracksStartedForGen == gen) {
              publishTracksJob?.cancel()
              publishTracksJob = null
              publishTracksStartedForGen = -1L
            }
          }
          if (attempt.isRegional && idx == 0) {
            CallPushBridge.clearRegionalUrlCache(appContextRef)
          }
          if (targetRoom.state != Room.State.DISCONNECTED) {
            if (targetRoom.state == Room.State.CONNECTING) {
              delay(200L)
            }
            releasePreviewTrack()
            try { targetRoom.disconnect() } catch (_: Throwable) {}
          }
        }
      }
      return false
    } finally {
      isConnectingAttempt.set(false)
    }
  }

  private suspend fun awaitOngoingFgsReady(timeoutMs: Long = 250L) {
    if (CallForegroundService.isOngoingForegroundActive) return
    withTimeoutOrNull(timeoutMs) {
      suspendCancellableCoroutine<Unit> { cont ->
        CallForegroundService.whenOngoingForegroundReady(timeoutMs) {
          if (cont.isActive) {
            cont.resume(Unit)
          }
        }
      }
    }
  }

  /**
   * Launches [publishInitialLocalTracks] once per call generation so both early-overlap
   * (right after signaling `JoinResponse` or `t=0ms` Accept) and post-connect callers share
   * a single deduplicated publish job.
   */
  private fun launchInitialTracksPublish(appCtx: Context, targetRoom: Room, gen: Long) {
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return
    synchronized(stateLock) {
      if (publishTracksStartedForGen == gen && publishTracksJob?.isActive == true) {
        return
      }
      val existingMic = targetRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)
      val needsCam = snapshot.callType == "video" && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy &&
        targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA) == null
      if (publishTracksStartedForGen == gen && existingMic != null && !needsCam) {
        return
      }
      publishTracksStartedForGen = gen
      publishTracksJob = scope.launch {
        publishInitialLocalTracks(appCtx, targetRoom, gen)
      }
    }
  }

  private suspend fun ensureLocalCameraPublished(appCtx: Context, targetRoom: Room, gen: Long) {
    val inFlightPreview = previewCaptureJob
    if (inFlightPreview != null && inFlightPreview.isActive) {
      withTimeoutOrNull(1200L) { inFlightPreview.join() }
    }
    cameraMutex.withLock {
      try {
        if (
          sessionGen.get() != gen ||
          room !== targetRoom ||
          !snapshot.active ||
          snapshot.callType != "video" ||
          snapshot.isCameraOff ||
          cameraAutoPausedForPrivacy ||
          !hasPermission(appCtx, Manifest.permission.CAMERA)
        ) {
          releasePreviewTrackLocked()
          return@withLock
        }
        val existingPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
        if (existingPub != null && existingPub.track != null) {
          if (existingPub.muted) {
            targetRoom.localParticipant.setCameraEnabled(true)
          }
          return@withLock
        }
        val existingPreview = previewVideoTrack
        if (existingPreview != null) {
          previewVideoTrack = null
          val published = try {
            targetRoom.localParticipant.publishVideoTrack(
              track = existingPreview,
              options = VideoTrackPublishOptions(
                base = targetRoom.videoTrackPublishDefaults,
                source = Track.Source.CAMERA,
              ),
            )
          } catch (pubErr: Throwable) {
            Log.w(TAG, "ensureLocalCameraPublished: preview publish failed, falling back to setCameraEnabled", pubErr)
            false
          }
          Log.i(TAG, "ensureLocalCameraPublished: preview published=$published")
          if (!published) {
            // Always detach & stop/dispose failed preview track before setCameraEnabled opens Camera2!
            if (currentLocalVideoTrack === existingPreview) {
              currentLocalVideoTrack = null
            }
            detachTrackFromActivitySync(existingPreview)
            try { existingPreview.stop() } catch (_: Throwable) {}
            try { existingPreview.dispose() } catch (_: Throwable) {}
            val ok = targetRoom.localParticipant.setCameraEnabled(true)
            Log.i(TAG, "ensureLocalCameraPublished: fallback setCameraEnabled=$ok")
          }
        } else {
          val ok = targetRoom.localParticipant.setCameraEnabled(true)
          Log.i(TAG, "ensureLocalCameraPublished: setCameraEnabled=$ok")
        }
      } catch (ce: CancellationException) {
        throw ce
      } catch (t: Throwable) {
        Log.e(TAG, "ensureLocalCameraPublished failed", t)
        releasePreviewTrackLocked()
      }
    }
  }

  private fun releasePreviewTrackLocked() {
    val preview = previewVideoTrack ?: return
    previewVideoTrack = null
    if (currentLocalVideoTrack === preview) {
      currentLocalVideoTrack = null
    }
    detachTrackFromActivitySync(preview)
    notifyTracksChanged()
    try {
      preview.stop()
    } catch (_: Throwable) {
    }
    try {
      preview.dispose()
    } catch (_: Throwable) {
    }
  }

  private suspend fun publishInitialLocalTracks(appCtx: Context, targetRoom: Room, gen: Long) {
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return
    val snap = snapshot

    // Wait briefly (0ms if already ready, max 250ms on cold-start accept) so Android 14/15
    // FOREGROUND_SERVICE_TYPE_MICROPHONE is active before AudioRecord opens.
    awaitOngoingFgsReady(250L)
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return

    // Publish microphone and camera concurrently so incoming video calls stay snappy
    // while cameraMutex prevents any duplicate Camera2 open from racing!
    coroutineScope {
      if (!snap.isMicMuted && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
        launch {
          try {
            if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isMicMuted) {
              val t0 = System.currentTimeMillis()
              val ok = targetRoom.localParticipant.setMicrophoneEnabled(true)
              val acceptMs = acceptTappedAtMs
              val sinceAccept = if (acceptMs > 0L) " (sinceAccept=${System.currentTimeMillis() - acceptMs}ms)" else ""
              Log.i(TAG, "publishInitialLocalTracks: mic published=$ok in ${System.currentTimeMillis() - t0}ms$sinceAccept")
            }
          } catch (ce: CancellationException) {
            throw ce
          } catch (t: Throwable) {
            Log.e(TAG, "publishInitialLocalTracks: mic failed", t)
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
          ensureLocalCameraPublished(appCtx, targetRoom, gen)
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
          is RoomEvent.Connected -> {
            if (snapshot.active) {
              subscribeAllRemoteTracks(targetRoom)
              syncTracksFromRoom(targetRoom)
              if (snapshot.callAccepted || !snapshot.isCaller) {
                checkMediaReady(targetRoom, gen, appCtx)
              }
            }
          }

          is RoomEvent.ParticipantConnected -> {
            remoteLeftGraceJob?.cancel()
            remoteLeftGraceJob = null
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
              // Use a short grace window (3s while still connecting, 800ms once connected) so transient
              // prewarm promotion / ICE reconnects NEVER prematurely kill a live call. Explicit hangups
              // still terminate in ~100ms via Socket.IO `callEnded` / FCM `call_ended`.
              val graceMs = if (snapshot.status == "connected") 800L else 3000L
              remoteLeftGraceJob?.cancel()
              remoteLeftGraceJob = scope.launch {
                delay(graceMs)
                if (
                  sessionGen.get() == gen &&
                  room === targetRoom &&
                  snapshot.active &&
                  targetRoom.remoteParticipants.isEmpty()
                ) {
                  Log.i(TAG, "ParticipantDisconnected grace expired (${graceMs}ms) -> ending room=${snapshot.roomName}")
                  endCall(appCtx, notifyRemote = false, reason = "remote_left")
                }
              }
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
              val acceptMs = acceptTappedAtMs
              if (acceptMs > 0L && event.publication.source == Track.Source.MICROPHONE) {
                Log.i(TAG, "TrackSubscribed(remote audio): sinceAccept=${System.currentTimeMillis() - acceptMs}ms")
              } else if (event.track is VideoTrack) {
                Log.i(TAG, "TrackSubscribed(remote video): sid=${event.publication.sid} source=${event.publication.source} muted=${event.publication.muted}")
              }
              syncTracksFromRoom(targetRoom)
              checkMediaReady(targetRoom, gen, appCtx)
            }
          }

          is RoomEvent.LocalTrackSubscribed -> {
            if (snapshot.active) {
              syncTracksFromRoom(targetRoom)
            }
          }

          is RoomEvent.TrackUnpublished, is RoomEvent.TrackUnsubscribed, is RoomEvent.TrackStreamStateChanged -> {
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
              playShortCueTone(ToneGenerator.TONE_PROP_BEEP2, 110, 32)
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
            if (isConnectingAttempt.get()) {
              Log.i(TAG, "Ignoring RoomEvent.Disconnected (${event.reason}) during active connect/fallback attempt")
            } else if (snapshot.active && sessionGen.get() == gen) {
              Log.w(TAG, "RoomEvent.Disconnected (${event.reason}) -> ending room=${snapshot.roomName}")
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
        delay(350L)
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

    val wasAlreadyConnected = snapshot.status == "connected"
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
    if (!wasAlreadyConnected) {
      val acceptMs = acceptTappedAtMs
      if (acceptMs > 0L) {
        Log.i(TAG, "markCallConnected: room=${snapshot.roomName} sinceAccept=${System.currentTimeMillis() - acceptMs}ms")
      }
      playShortCueTone(ToneGenerator.TONE_PROP_BEEP, 85, 36)
    }
    val activeRoom = room
    if (activeRoom != null) {
      startAudioHealthWatchdog(activeRoom, sessionGen.get())
    }
  }

  /**
   * Periodic WebRTC outbound audio RTP watchdog (mirrors WhatsApp / Discord frozen-mic self-healer).
   * Detects silent/stalled Android AudioRecord HALs (0 outbound audio byte progress for ~6s while
   * connected and unmuted) and automatically restarts the local microphone track up to 3 times.
   */
  private fun startAudioHealthWatchdog(targetRoom: Room, gen: Long) {
    if (audioHealthJob?.isActive == true) return
    audioHealthJob = scope.launch {
      var lastBytesSent = -1L
      var frozenTicks = 0
      var healCount = 0
      delay(3500L)
      while (sessionGen.get() == gen && room === targetRoom && snapshot.active) {
        try {
          val s = snapshot
          if (s.status == "connected" && !s.isMicMuted && !s.isOnExternalHold && healCount < 3) {
            val micPub = targetRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)
            val micTrack = micPub?.track as? LocalAudioTrack
            if (micTrack != null && !micPub.muted) {
              val report = micTrack.getRTCStats()
              var curBytes = -1L
              if (report != null) {
                for (stat in report.statsMap.values) {
                  if (stat.type == "outbound-rtp") {
                    val kind = (stat.members["kind"] ?: stat.members["mediaType"])?.toString()
                    if (kind == "audio") {
                      val b = (stat.members["bytesSent"] as? Number)?.toLong() ?: -1L
                      if (b >= 0L) curBytes = b
                    }
                  }
                }
              }
              if (curBytes >= 0L) {
                if (lastBytesSent >= 0L && curBytes <= lastBytesSent) {
                  frozenTicks += 1
                  if (frozenTicks >= 2) {
                    frozenTicks = 0
                    healCount += 1
                    Log.w(TAG, "Outbound audio RTP frozen ($curBytes bytes) — auto-restarting mic (#$healCount)")
                    try {
                      targetRoom.localParticipant.setMicrophoneEnabled(false)
                      delay(120L)
                      if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isMicMuted && !snapshot.isOnExternalHold) {
                        targetRoom.localParticipant.setMicrophoneEnabled(true)
                        audioHandler?.selectOutput(snapshot.isSpeakerOn)
                      }
                    } catch (t: Throwable) {
                      Log.e(TAG, "Frozen-mic self-heal failed", t)
                    }
                    lastBytesSent = -1L
                  }
                } else {
                  frozenTicks = 0
                  lastBytesSent = curBytes
                }
              }
            } else {
              frozenTicks = 0
              lastBytesSent = -1L
            }
          } else {
            frozenTicks = 0
            lastBytesSent = -1L
          }
        } catch (_: Throwable) {
        }
        delay(3000L)
      }
    }
  }

  private fun playShortCueTone(toneType: Int, durationMs: Int, volume: Int) {
    scope.launch {
      var tg: ToneGenerator? = null
      try {
        tg = ToneGenerator(AudioManager.STREAM_VOICE_CALL, volume.coerceIn(15, 70))
        tg.startTone(toneType, durationMs)
        delay((durationMs + 80).toLong())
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

  private fun syncTracksFromRoom(targetRoom: Room) {
    val localCamPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
      ?: targetRoom.localParticipant.trackPublications.values.firstOrNull {
        it.kind == Track.Kind.VIDEO && !it.muted && it.track is VideoTrack
      }
    val publishedLocalVideo = if (localCamPub != null && !localCamPub.muted) {
      localCamPub.track as? VideoTrack
    } else {
      null
    }
    val localVideo = publishedLocalVideo
      ?: if (!snapshot.isCameraOff && !cameraAutoPausedForPrivacy) previewVideoTrack else null

    val firstRemote = targetRoom.remoteParticipants.values.firstOrNull()
    val remoteCamPub = firstRemote?.getTrackPublication(Track.Source.CAMERA)
      ?: firstRemote?.trackPublications?.values?.firstOrNull {
        it.kind == Track.Kind.VIDEO && !it.muted && it.track is VideoTrack
      }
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
    if (tracksChanged) {
      Log.i(TAG, "syncTracksFromRoom: local=${localVideo != null} remote=${remoteVideo != null} remoteParticipants=${targetRoom.remoteParticipants.size}")
    }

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
