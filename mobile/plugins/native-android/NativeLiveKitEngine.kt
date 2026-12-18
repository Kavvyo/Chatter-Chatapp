package com.kavindu.chatter

import android.Manifest
import android.app.Activity
import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.telecom.DisconnectCause
import android.util.Log
import androidx.core.content.ContextCompat
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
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
import io.livekit.android.room.track.DataPublishReliability
import io.livekit.android.room.track.LocalAudioTrack
import io.livekit.android.room.track.LocalAudioTrackOptions
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.RemoteAudioTrack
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
import livekit.org.webrtc.audio.JavaAudioDeviceModule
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
  val remoteOnHold: Boolean = false,
  val lastEndReason: String = "",
  val lastEndedRoomName: String = "",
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
    private val appCtx = context.applicationContext

    val delegate = AudioSwitchHandler(appCtx).apply {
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
    private var forceSpeakerOverride: Boolean = false

    @Volatile
    private var listenerRegistered: Boolean = false

    @Volatile
    private var focusListenerRegistered: Boolean = false

    @Volatile
    private var pausedForExternalHold: Boolean = false

    @Volatile
    private var routeActivatedAtMs: Long = 0L

    private val routeGen = AtomicLong(0L)

    private fun hasExternalHeadsetConnected(am: AudioManager): Boolean {
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          val outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
          outputs.any { dev ->
            when (dev.type) {
              AudioDeviceInfo.TYPE_WIRED_HEADSET,
              AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
              AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
              AudioDeviceInfo.TYPE_USB_DEVICE -> true
              else -> {
                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && dev.type == AudioDeviceInfo.TYPE_USB_HEADSET) ||
                  (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && dev.type == AudioDeviceInfo.TYPE_HEARING_AID) ||
                  (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (dev.type == AudioDeviceInfo.TYPE_BLE_HEADSET || dev.type == AudioDeviceInfo.TYPE_BLE_SPEAKER))
              }
            }
          }
        } else {
          @Suppress("DEPRECATION")
          am.isWiredHeadsetOn || am.isBluetoothScoOn
        }
      } catch (_: Throwable) {
        false
      }
    }

    fun hasExternalAudioAccessory(): Boolean {
      val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
      return hasExternalHeadsetConnected(am)
    }

    /**
     * Synchronously primes MODE_IN_COMMUNICATION, clears any stale hardware mic mute, and
     * binds the communication output route via Android 12+ [AudioManager.setCommunicationDevice]
     * (plus legacy [AudioManager.setSpeakerphoneOn] for pre-API 31 and OEM HAL compatibility).
     *
     * When [forceSpeaker] is true (explicit user tap on the Speaker button), Speakerphone is
     * selected even if a Bluetooth/wired accessory is attached; otherwise external headsets keep
     * priority during automatic call-start routing.
     */
    private fun applyCommunicationRoute(useSpeaker: Boolean, forceSpeaker: Boolean = false) {
      try {
        val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        try {
          // Keep HAL mic mute aligned with current user mute state (never accidentally unmute on speaker tap!)
          am.isMicrophoneMute = snapshot.isMicMuted || snapshot.isOnExternalHold
        } catch (_: Throwable) {
        }
        val telecomHandled = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          ChatterConnectionService.setSpeakerphone(snapshot.roomName, useSpeaker, forceSpeaker)
        } else {
          false
        }
        if (am.mode != AudioManager.MODE_IN_COMMUNICATION) {
          am.mode = AudioManager.MODE_IN_COMMUNICATION
        }
        val shouldRespectExternal = !forceSpeaker && hasExternalHeadsetConnected(am)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          val devices = am.availableCommunicationDevices
          val targetDev = if (useSpeaker && !shouldRespectExternal) {
            devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
          } else {
            devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLE_SPEAKER }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_DEVICE }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_HEARING_AID }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
              ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
          }
          val commOk = if (targetDev != null) {
            am.setCommunicationDevice(targetDev)
          } else {
            false
          }
          // Do NOT mix deprecated isSpeakerphoneOn after a successful API 31+ setCommunicationDevice,
          // as Android 12–16 AudioService treats legacy setSpeakerphoneOn as a competing route request!
          if (!commOk && !telecomHandled) {
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = useSpeaker && !shouldRespectExternal
          }
          CallDiagnosticsLog.record(
            "AudioRoute",
            "useSpeaker=$useSpeaker force=$forceSpeaker telecom=$telecomHandled target=${targetDev?.type} commOk=$commOk activeDev=${am.communicationDevice?.type}"
          )
        } else {
          if (useSpeaker && !shouldRespectExternal) {
            try {
              @Suppress("DEPRECATION")
              if (am.isBluetoothScoOn) {
                am.isBluetoothScoOn = false
                am.stopBluetoothSco()
              }
            } catch (_: Throwable) {
            }
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = true
          } else if (!shouldRespectExternal) {
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = false
          }
        }
      } catch (t: Throwable) {
        Log.w(TAG, "applyCommunicationRoute failed: ${t.javaClass.simpleName}: ${t.message}")
      }
    }

    /**
     * Brief settle guard (~65ms max) after [activate] so Android's Audio HAL finishes applying
     * MODE_IN_COMMUNICATION + Speakerphone mic calibration before WebRTC opens AudioRecord.
     */
    suspend fun awaitRouteSettled() {
      val activatedAt = routeActivatedAtMs
      if (activatedAt <= 0L) return
      val remaining = 65L - (SystemClock.elapsedRealtime() - activatedAt)
      if (remaining > 0L) {
        delay(remaining)
      }
    }

    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
      when (focusChange) {
        // Never hold a voice call on AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK (notification pings / system clicks)!
        AudioManager.AUDIOFOCUS_LOSS,
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
          CallPushBridge.onAudioFocusChanged(appCtx, hasFocus = false)
        }
        AudioManager.AUDIOFOCUS_GAIN,
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT,
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK,
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE -> {
          CallPushBridge.onAudioFocusChanged(appCtx, hasFocus = true)
        }
      }
    }

    override fun start() {
      if (allowedToRun && !started && !pausedForExternalHold) {
        started = true
        try {
          delegate.start()
        } catch (_: Throwable) {
          started = false
        }
      }
    }

    override fun stop() {
      routeGen.incrementAndGet()
      allowedToRun = false
      explicitSpeakerOverride = false
      forceSpeakerOverride = false
      pausedForExternalHold = false
      if (focusListenerRegistered) {
        focusListenerRegistered = false
        try {
          delegate.unregisterOnAudioFocusChangeListener(audioFocusListener)
        } catch (_: Throwable) {
        }
      }
      if (started) {
        started = false
        try {
          delegate.stop()
        } catch (_: Throwable) {
        }
      }
      routeActivatedAtMs = 0L
      try {
        val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (am != null) {
          try {
            am.isMicrophoneMute = false
          } catch (_: Throwable) {
          }
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            am.clearCommunicationDevice()
          } else {
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = false
          }
        }
      } catch (_: Throwable) {
      }
    }

    /**
     * Marks audio paused during an external call hold WITHOUT calling `delegate.stop()`
     * (which would abandon AudioFocus and prevent Android from delivering `AUDIOFOCUS_GAIN`
     * when the other VoIP/cellular call ends!).
     */
    fun pauseForHold() {
      pausedForExternalHold = true
    }

    /**
     * Forces a fresh AudioSwitch start (re-applying MODE_IN_COMMUNICATION, AudioFocus, and
     * BT/Wired/Earpiece/Speaker routing) after an external cellular/VoIP call ends.
     */
    fun reactivateAfterHold(useSpeaker: Boolean) {
      pausedForExternalHold = false
      if (started) {
        started = false
        try {
          delegate.stop()
        } catch (_: Throwable) {
        }
      }
      activate(useSpeaker)
      selectOutput(useSpeaker)
    }

    fun activate(useSpeaker: Boolean) {
      routeGen.incrementAndGet()
      allowedToRun = true
      pausedForExternalHold = false
      explicitSpeakerOverride = useSpeaker
      routeActivatedAtMs = SystemClock.elapsedRealtime()
      applyCommunicationRoute(useSpeaker, forceSpeaker = false)
      applySpeakerPreference(useSpeaker)
      if (!focusListenerRegistered) {
        focusListenerRegistered = true
        try {
          delegate.registerOnAudioFocusChangeListener(audioFocusListener)
        } catch (_: Throwable) {
        }
      }
      if (!listenerRegistered) {
        listenerRegistered = true
        try {
          delegate.registerAudioDeviceChangeListener { devices, selected ->
            if (started && !pausedForExternalHold && explicitSpeakerOverride && selected !is AudioDevice.Speakerphone) {
              // Keep Bluetooth / Wired headset priority unless user explicitly tapped Speaker (forceSpeakerOverride)
              val hasExternal = devices.any { it is AudioDevice.BluetoothHeadset || it is AudioDevice.WiredHeadset }
              if (forceSpeakerOverride || !hasExternal) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !ChatterConnectionService.hasActiveConnection(snapshot.roomName)) {
                  val spk = devices.firstOrNull { it is AudioDevice.Speakerphone }
                  if (spk != null) {
                    try {
                      delegate.selectDevice(spk)
                    } catch (_: Throwable) {
                    }
                  }
                }
                applyCommunicationRoute(true, forceSpeaker = forceSpeakerOverride)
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

    fun applySpeakerPreference(useSpeaker: Boolean, forceSpeaker: Boolean = false) {
      delegate.preferredDeviceList = if (useSpeaker && forceSpeaker) {
        listOf(
          AudioDevice.Speakerphone::class.java,
          AudioDevice.BluetoothHeadset::class.java,
          AudioDevice.WiredHeadset::class.java,
          AudioDevice.Earpiece::class.java,
        )
      } else if (useSpeaker) {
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

    fun selectOutput(useSpeaker: Boolean, forceSpeaker: Boolean = false) {
      explicitSpeakerOverride = useSpeaker
      forceSpeakerOverride = useSpeaker && forceSpeaker
      applySpeakerPreference(useSpeaker, forceSpeaker = forceSpeaker)
      if (pausedForExternalHold) return
      val telecomActive = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        ChatterConnectionService.hasActiveConnection(snapshot.roomName)
      if (started && !telecomActive) {
        try {
          val available = delegate.availableAudioDevices
          if (useSpeaker) {
            val spk = available.firstOrNull { it is AudioDevice.Speakerphone }
            if (spk != null) {
              delegate.selectDevice(spk)
            }
          } else {
            // NEVER pass null to AbstractAudioSwitch.selectDevice(null) — Twilio AudioSwitch sets
            // selectedAudioDevice = null and skips onActivate(), leaving speaker stuck ON!
            // Explicitly select highest-priority non-speaker route: Bluetooth > Wired Headset > Earpiece.
            val target = available.firstOrNull { it is AudioDevice.BluetoothHeadset }
              ?: available.firstOrNull { it is AudioDevice.WiredHeadset }
              ?: available.firstOrNull { it is AudioDevice.Earpiece }
            if (target != null) {
              delegate.selectDevice(target)
            }
          }
        } catch (_: Throwable) {
        }
      }
      // Enforce via Android Telecom (API 26–36) + AudioManager.setCommunicationDevice (API 31+),
      // plus re-confirm at 100ms & 280ms using a monotonic route generation token so stale timers never fight!
      val myRouteGen = routeGen.incrementAndGet()
      applyCommunicationRoute(useSpeaker, forceSpeaker = forceSpeaker)
      mainHandler.postDelayed({
        if (routeGen.get() == myRouteGen && allowedToRun && !pausedForExternalHold && explicitSpeakerOverride == useSpeaker) {
          applyCommunicationRoute(useSpeaker, forceSpeaker = forceSpeaker)
        }
      }, 100L)
      mainHandler.postDelayed({
        if (routeGen.get() == myRouteGen && allowedToRun && !pausedForExternalHold && explicitSpeakerOverride == useSpeaker) {
          applyCommunicationRoute(useSpeaker, forceSpeaker = forceSpeaker)
        }
      }, 280L)
    }
  }

  private const val TAG = "ChatterCall"
  private const val HOLD_DATA_TOPIC = "chatter.call.hold"
  private const val END_DATA_TOPIC = "chatter.call.end"
  // Industry speech sweetspot (32 kbps Opus mono + RFC 2198 RED): studio-clear human voice
  // without 48k Music + RED packet bloat that causes NetEq jitter bursts during video calls.
  private const val VOICE_AUDIO_BITRATE_BPS = 32_000

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sessionGen = AtomicLong(0L)
  private val connectingAttemptGen = AtomicLong(-1L)
  private val isEndingCall = AtomicBoolean(false)
  private val webRtcWarmedUp = AtomicBoolean(false)
  private val listeners = CopyOnWriteArrayList<Listener>()
  private val eglLock = Any()
  private val snapshotLock = Any()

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
   * Short-timeout HTTP client used only for pre-call HEAD/region warm-ups.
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

  /**
   * Dedicated LiveKit signaling WebSocket client derived from [sharedOkHttpClient] so it shares
   * DNS + TLS 1.3 session tickets & ConnectionPool while NEVER killing idle WebSockets with a 10s readTimeout!
   */
  private val liveKitWebSocketClient: OkHttpClient by lazy {
    sharedOkHttpClient.newBuilder()
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .pingInterval(15, TimeUnit.SECONDS)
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
  private var emptyRoomWatchdogJob: Job? = null

  @Volatile
  private var audioHealthJob: Job? = null

  @Volatile
  private var videoAutoPausedForNetwork: Boolean = false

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
    return endedAt > 0L && (SystemClock.elapsedRealtime() - endedAt) in 0L..windowMs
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
  private val micMutex = Mutex()

  fun getSnapshot(): NativeCallSnapshot = snapshot

  fun getSnapshotMap(): WritableMap {
    val s = snapshot
    return Arguments.createMap().apply {
      putBoolean("active", s.active)
      putString("roomName", s.roomName)
      putString("peerId", s.peerId)
      putString("peerName", s.peerName)
      putString("peerAvatar", s.peerAvatar)
      putString("callType", s.callType)
      putBoolean("isCaller", s.isCaller)
      putBoolean("callAccepted", s.callAccepted)
      putString("status", s.status)
      putDouble("connectedAtMs", s.connectedAtMs.toDouble())
      putBoolean("isMicMuted", s.isMicMuted)
      putBoolean("isCameraOff", s.isCameraOff)
      putBoolean("isSpeakerOn", s.isSpeakerOn)
      putBoolean("localOnHold", s.isOnExternalHold)
      putBoolean("remoteOnHold", s.remoteOnHold)
      putString("lastEndReason", s.lastEndReason)
      putString("lastEndedRoomName", s.lastEndedRoomName)
    }
  }

  fun isCallActive(): Boolean = snapshot.active

  fun isCallActiveForRoom(roomName: String?): Boolean {
    if (!snapshot.active) return false
    if (roomName.isNullOrBlank()) return true
    return snapshot.roomName == roomName.trim()
  }

  fun getActiveRoomName(): String = if (snapshot.active) snapshot.roomName else ""

  /**
   * Brings [ActiveCallActivity] back to the foreground when the user taps "Return to call"
   * from a chat header or the chat list while a Pure Native call is active/minimized.
   */
  fun reopenActiveCallUi(context: Context): Boolean {
    if (!snapshot.active) return false
    launchActiveCallActivity(context.applicationContext)
    return true
  }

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

        // Pre-connect ICE + DTLS + WebSocket silently during ringing with autoSubscribe = false so
        // WebRtcAudioTrack NEVER initializes while Android is still in MODE_NORMAL/ringing (which
        // causes speakerphone crackling on Qualcomm/MediaTek/Honor HALs when Accept switches to
        // MODE_IN_COMMUNICATION!). On Accept tap, subscribeAllRemoteTracks() runs over the already-open
        // single PeerConnection immediately after MODE_IN_COMMUNICATION + Speakerphone is active.
        try {
          newRoom.setSpeakerMute(true)
        } catch (_: Throwable) {
        }
        startRoomEventCollector(newRoom, gen, appCtx)
    cameraAutoPausedForPrivacy = false
    videoAutoPausedForNetwork = false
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
  fun acceptIncomingCall(
    context: Context,
    payload: NativeCallActionPayload,
    launchActivity: Boolean = true,
  ) {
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
      if (launchActivity) {
        launchActiveCallActivity(appCtx)
      }
      return
    }

    val normalizedType = normalizeCallType(payload.callType)
    val initialSpeaker = normalizedType == "video"
    val callerName = payload.callerName.trim().ifEmpty { "Incoming Caller" }

    // 1. Mark accepted, promote FGS to MICROPHONE (+ CAMERA), and send HTTP accept at t=0ms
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
    cameraAutoPausedForPrivacy = false
    videoAutoPausedForNetwork = false

    val effectiveToken = payload.token.trim().ifEmpty { prewarmToken.orEmpty() }
    val effectiveUrl = payload.livekitUrl.trim()
      .ifEmpty { prewarmUrl.orEmpty() }
      .ifEmpty { CallPushBridge.getLastKnownLiveKitUrl(appCtx) }

    var promotedGen = 0L
    var promotedRoom: Room? = null
    var promotedAudio: DeferredCallAudioHandler? = null
    var promotedInFlight: Job? = null
    synchronized(stateLock) {
      val existingRoom = room
      val existingAudio = audioHandler
      val canPromote = existingRoom != null &&
        existingAudio != null &&
        prewarmRoomName == callId &&
        !prewarmToken.isNullOrEmpty() &&
        (effectiveToken.isEmpty() || prewarmToken == effectiveToken)
      if (canPromote) {
        promotedGen = sessionGen.get()
        promotedRoom = existingRoom
        promotedAudio = existingAudio
        promotedInFlight = prewarmConnectJob
        prewarmRoomName = null
        prewarmToken = null
        prewarmUrl = null
        prewarmConnectJob = null
      }
    }

    val gen: Long
    val targetRoom: Room
    val targetAudio: DeferredCallAudioHandler
    val inFlightPrewarm: Job?

    if (promotedRoom != null && promotedAudio != null) {
      gen = promotedGen
      targetRoom = promotedRoom!!
      targetAudio = promotedAudio!!
      inFlightPrewarm = promotedInFlight
      CallDiagnosticsLog.record("CallEngine", "acceptIncomingCall: promoting prewarmed room=$callId state=${targetRoom.state}")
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          ChatterConnectionService.endCall(callId, DisconnectCause.ERROR)
        }
        return
      }
      inFlightPrewarm = null
      synchronized(stateLock) {
        room = targetRoom
        audioHandler = targetAudio
      }
      startRoomEventCollector(targetRoom, gen, appCtx)
      CallDiagnosticsLog.record("CallEngine", "acceptIncomingCall: created fresh room=$callId")
    }

    // 2. Activate communication audio session BEFORE unmuting/subscribing or opening AudioRecord
    //    so Android HAL binds the calibrated far-field speakerphone mic & AEC path cleanly.
    acceptTappedAtMs = SystemClock.elapsedRealtime()
    targetAudio.activate(initialSpeaker)
    try {
      targetRoom.setSpeakerMute(false)
    } catch (_: Throwable) {
    }
    CallPushBridge.setNativeCallMonitorsActive(appCtx, true)

    // Pre-warm Android AudioRecord AFTER MODE_IN_COMMUNICATION + Speakerphone settles (~65ms)
    if (hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
      scope.launch {
        try {
          targetAudio.awaitRouteSettled()
          if (sessionGen.get() == gen && room === targetRoom && snapshot.active) {
            targetRoom.localParticipant.getOrCreateDefaultAudioTrack().prewarm()
          }
        } catch (_: Throwable) {
        }
      }
    }

    // 3. Publish active state BEFORE registering Telecom so onCreateIncomingConnection sees isCallActiveForRoom == true!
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.registerIncomingCall(appCtx, callId, callerName, normalizedType == "video")
      ChatterConnectionService.markCallActive(callId)
    }

    // Launch ActiveCallActivity BEFORE publishing camera so Android 12–16 sees ActiveCallActivity
    // moving to TOP/RESUMED before Camera2 opens (fixes in-app video answer camera eviction/no-video).
    CallPushBridge.emitNativeCallStateToJs(snapshot)
    if (launchActivity) {
      launchActiveCallActivity(appCtx)
    }

    // At t=0ms of Accept tap: if prewarm room is ALREADY connected, subscribe & publish immediately!
    if (targetRoom.state == Room.State.CONNECTED) {
      subscribeAllRemoteTracks(targetRoom)
      syncTracksFromRoom(targetRoom)
      checkMediaReady(targetRoom, gen, appCtx)
      launchInitialTracksPublish(appCtx, targetRoom, gen)
      startEmptyRoomWatchdog(appCtx, targetRoom, gen)
    }

    // 4. Finish connect (0ms if already prewarmed!) -> subscribe all remote tracks -> publish mic & cam
    connectJob?.cancel()
    connectJob = scope.launch {
      try {
        if (inFlightPrewarm != null && inFlightPrewarm.isActive) {
          val joined = withTimeoutOrNull(3000L) {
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

        // If prewarm signaling finished and ICE is actively completing, wait briefly instead of reconnecting!
        if (targetRoom.state == Room.State.CONNECTING) {
          awaitRoomConnected(targetRoom, gen, 2500L)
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
        startEmptyRoomWatchdog(appCtx, targetRoom, gen)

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
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        ChatterConnectionService.endCall(cleanRoom, DisconnectCause.ERROR)
      }
      return
    }
    deferredAudio.activate(initialSpeaker)
    CallPushBridge.setNativeCallMonitorsActive(appCtx, true)

    synchronized(stateLock) {
      room = newRoom
      audioHandler = deferredAudio
    }
    startRoomEventCollector(newRoom, gen, appCtx)
    cameraAutoPausedForPrivacy = false
    videoAutoPausedForNetwork = false

    // Pre-warm Android AudioRecord AFTER MODE_IN_COMMUNICATION + Speakerphone route settles
    // so video calls always capture via the far-field speakerphone mic calibration instead of handset gain.
    if (hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
      scope.launch {
        try {
          deferredAudio.awaitRouteSettled()
          if (sessionGen.get() == gen && room === newRoom) {
            newRoom.localParticipant.getOrCreateDefaultAudioTrack().prewarm()
          }
        } catch (_: Throwable) {
        }
      }
    }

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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.registerOutgoingCall(appCtx, cleanRoom, resolvedName, normalizedType == "video")
    }
    CallDiagnosticsLog.record("CallEngine", "startOutgoingCall room=$cleanRoom type=$normalizedType")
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
    cameraAutoPausedForPrivacy = false
    videoAutoPausedForNetwork = false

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
    if (!snapshot.active) return
    // CRITICAL: Always upgrade CallForegroundService immediately after RECORD_AUDIO / CAMERA grant
    // so Android 14–16 grants FOREGROUND_SERVICE_TYPE_MICROPHONE / CAMERA even if initial
    // startForeground ran before the permission prompt completed!
    updateOngoingFgs()
    val targetRoom = room ?: return
    if (targetRoom.state != Room.State.CONNECTED) return
    val gen = sessionGen.get()
    // Route through deduplicated launchInitialTracksPublish so we NEVER open two Camera2 sessions in parallel!
    launchInitialTracksPublish(appCtx, targetRoom, gen)
  }

  /**
   * Called from [ActiveCallActivity.onResume] once the call UI is genuinely in the foreground.
   * Ensures Android 14–16 FOREGROUND_SERVICE_TYPE_MICROPHONE is promoted from TOP Activity state,
   * and recovers both local microphone and camera capture if a lock-screen/background accept missed them.
   */
  fun onActivityResumed(context: Context) {
    val appCtx = context.applicationContext
    appContextRef = appCtx
    if (!snapshot.active) return
    val targetRoom = room ?: return
    val gen = sessionGen.get()

    // If CallForegroundService fell back to PHONE_CALL-only during background/lock-screen accept,
    // immediately re-promote now that ActiveCallActivity is RESUMED/TOP so screen-off NEVER silences mic!
    if (
      (!CallForegroundService.hasMicrophoneFgsCapability && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) ||
      (snapshot.callType == "video" && !snapshot.isCameraOff && !CallForegroundService.hasCameraFgsCapability && hasPermission(appCtx, Manifest.permission.CAMERA))
    ) {
      Log.i(TAG, "onActivityResumed: upgrading FGS from TOP Activity to acquire MICROPHONE/CAMERA capability")
      updateOngoingFgs()
    }

    if (cameraAutoPausedForPrivacy) {
      setCameraAutoPaused(false)
    }

    if (targetRoom.state == Room.State.CONNECTED && !snapshot.isOnExternalHold) {
      scope.launch {
        if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isOnExternalHold) {
          return@launch
        }
        // Recover local microphone if initial publish failed before permission or FGS promotion
        if (!snapshot.isMicMuted && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
          val micPub = targetRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)
          if (micPub == null || micPub.track == null || micPub.muted) {
            awaitOngoingFgsReady(450L)
            if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isMicMuted && !snapshot.isOnExternalHold) {
              applyLocalMicMute(targetRoom, appCtx, muted = false)
            }
          }
        }
        // Recover local camera if video call is unmuted
        if (
          snapshot.callType == "video" &&
          !snapshot.isCameraOff &&
          !cameraAutoPausedForPrivacy &&
          !videoAutoPausedForNetwork &&
          hasPermission(appCtx, Manifest.permission.CAMERA)
        ) {
          val camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
          if (camPub == null || camPub.track == null || camPub.muted) {
            ensureLocalCameraPublished(appCtx, targetRoom, gen)
          }
        }
        syncTracksFromRoom(targetRoom)
      }
    }
  }

  private suspend fun applyLocalMicMute(targetRoom: Room, appCtx: Context?, muted: Boolean) {
    micMutex.withLock {
      val am = appCtx?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (!muted) {
        // Clear HAL microphone mute BEFORE re-enabling WebRTC track so audio resumes immediately
        try {
          am?.isMicrophoneMute = false
        } catch (_: Throwable) {
        }
        if (appCtx != null && !hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
          return
        }
        val ok = try {
          targetRoom.localParticipant.setMicrophoneEnabled(true)
        } catch (t: Throwable) {
          Log.e(TAG, "applyLocalMicMute(unmute): setMicrophoneEnabled(true) failed", t)
          false
        }
        try {
          for ((_, track) in targetRoom.localParticipant.audioTrackPublications) {
            (track as? LocalAudioTrack)?.enabled = true
          }
        } catch (_: Throwable) {
        }
        Log.i(TAG, "applyLocalMicMute: muted=false ok=$ok")
      } else {
        // Hard-silence at both LiveKit protocol level (sends TrackMuted to remote peer),
        // WebRTC LocalAudioTrack level, AND Android AudioManager HAL level!
        val ok = try {
          targetRoom.localParticipant.setMicrophoneEnabled(false)
        } catch (t: Throwable) {
          Log.e(TAG, "applyLocalMicMute(mute): setMicrophoneEnabled(false) failed", t)
          false
        }
        try {
          for ((_, track) in targetRoom.localParticipant.audioTrackPublications) {
            (track as? LocalAudioTrack)?.enabled = false
          }
        } catch (_: Throwable) {
        }
        try {
          am?.isMicrophoneMute = true
        } catch (_: Throwable) {
        }
        Log.i(TAG, "applyLocalMicMute: muted=true ok=$ok")
      }
      syncTracksFromRoom(targetRoom)
    }
  }

  fun toggleMic() {
    val snap = snapshot
    if (!snap.active) return
    val nextMuted = !snap.isMicMuted
    mutateSnapshot { it.copy(isMicMuted = nextMuted) }
    updateOngoingFgs()
    // If held by an external cellular/VoIP call, remember user preference for unhold without unmuting HAL/WebRTC!
    if (snapshot.isOnExternalHold) {
      preHoldMicMuted = nextMuted
      return
    }
    val appCtx = appContextRef
    // Apply HAL mute state synchronously on tap for instant zero-latency silence/resume
    try {
      val am = appCtx?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      am?.isMicrophoneMute = nextMuted || snapshot.isOnExternalHold
    } catch (_: Throwable) {
    }
    val targetRoom = room ?: return
    scope.launch {
      try {
        applyLocalMicMute(targetRoom, appCtx, muted = nextMuted)
      } catch (t: Throwable) {
        Log.e(TAG, "toggleMic failed", t)
      }
    }
  }

  fun toggleCamera() {
    val snap = snapshot
    if (!snap.active) return
    val nextCameraOff = !snap.isCameraOff
    if (nextCameraOff) {
      cameraAutoPausedForPrivacy = false
      releasePreviewTrack()
    } else {
      // Explicit user tap clears any prior poor-network auto-pause
      videoAutoPausedForNetwork = false
      cameraAutoPausedForPrivacy = false
    }
    val upgradingToVideo = !nextCameraOff && snap.callType == "voice"
    val nextType = if (upgradingToVideo) "video" else snap.callType
    val shouldAutoSpeaker = upgradingToVideo && !snap.isSpeakerOn && audioHandler?.hasExternalAudioAccessory() != true
    val nextSpeaker = if (shouldAutoSpeaker) true else snap.isSpeakerOn
    mutateSnapshot { it.copy(isCameraOff = nextCameraOff, callType = nextType, isSpeakerOn = nextSpeaker) }
    if (shouldAutoSpeaker) {
      audioHandler?.selectOutput(true)
    }
    updateOngoingFgs()
    val targetRoom = room ?: return
    val appCtx = appContextRef
    val gen = sessionGen.get()
    scope.launch {
      try {
        if (!nextCameraOff && appCtx != null && !hasPermission(appCtx, Manifest.permission.CAMERA)) {
          mutateSnapshot { it.copy(isCameraOff = true) }
          updateOngoingFgs()
          return@launch
        }
        if (!nextCameraOff) {
          awaitOngoingFgsReady(350L, requireCamera = true)
        }
        var enableOk = true
        cameraMutex.withLock {
          if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return@withLock
          val desiredEnabled = !snapshot.isCameraOff &&
            !snapshot.isOnExternalHold &&
            !cameraAutoPausedForPrivacy &&
            !videoAutoPausedForNetwork
          enableOk = targetRoom.localParticipant.setCameraEnabled(desiredEnabled)
        }
        if (!nextCameraOff && !enableOk && sessionGen.get() == gen && snapshot.active) {
          Log.w(TAG, "toggleCamera: setCameraEnabled(true) returned false — rolling back UI state")
          mutateSnapshot { it.copy(isCameraOff = true) }
          updateOngoingFgs()
        }
        syncTracksFromRoom(targetRoom)
      } catch (ce: CancellationException) {
        throw ce
      } catch (t: Throwable) {
        Log.e(TAG, "toggleCamera failed", t)
      }
    }
  }

  /**
   * Updates remote hold status received via Socket.IO `callHold` or LiveKit DataChannel.
   */
  fun setRemoteCallHold(roomName: String?, onHold: Boolean) {
    if (!snapshot.active) return
    if (!roomName.isNullOrBlank() && snapshot.roomName != roomName.trim()) return
    if (snapshot.remoteOnHold == onHold) return
    updateSnapshot(snapshot.copy(remoteOnHold = onHold))
  }

  private fun setRemoteAudioPlayoutMuted(targetRoom: Room, muted: Boolean) {
    try {
      targetRoom.setSpeakerMute(muted)
    } catch (_: Throwable) {
    }
    try {
      for (participant in targetRoom.remoteParticipants.values) {
        for (pub in participant.audioTrackPublications) {
          val remotePub = pub.first as? RemoteTrackPublication
          val remoteAudio = pub.second as? RemoteAudioTrack
          try {
            remoteAudio?.setVolume(if (muted) 0.0 else 1.0)
          } catch (_: Throwable) {
          }
          try {
            remotePub?.setEnabled(!muted)
          } catch (_: Throwable) {
          }
        }
      }
    } catch (_: Throwable) {
    }
  }

  /**
   * Automatically pauses local mic, camera, AND remote speaker playout when an external GSM/SIM
   * phone call or another VoIP app (WhatsApp/Telegram/etc.) takes Android Telecom or AudioFocus,
   * notifies the peer "On hold" via LiveKit DataChannel + HTTP signal, and cleanly restores
   * audio focus, routing, and media once the external call finishes.
   */
  fun setExternalCallHold(onHold: Boolean) {
    if (!snapshot.active) return
    if (snapshot.isOnExternalHold == onHold) return
    val targetRoom = room ?: return
    val appCtx = appContextRef
    val snap = snapshot

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.markCallHold(snap.roomName, onHold)
    }

    if (onHold) {
      preHoldMicMuted = snap.isMicMuted
      preHoldCameraOff = snap.isCameraOff
      Log.i(TAG, "setExternalCallHold(true): holding Chatter mic/speaker/cam for external call")
      updateSnapshot(snap.copy(isOnExternalHold = true))
      updateOngoingFgs()

      // Immediately silence remote audio playout & release AudioFocus so both calls NEVER mix!
      setRemoteAudioPlayoutMuted(targetRoom, muted = true)
      try {
        targetRoom.setMicrophoneMute(true)
      } catch (_: Throwable) {
      }
      audioHandler?.pauseForHold()

      if (appCtx != null && snap.peerId.isNotEmpty() && snap.roomName.isNotEmpty()) {
        CallPushBridge.sendNativeCallSignal(
          context = appCtx,
          action = "hold",
          callerId = snap.peerId,
          callId = snap.roomName,
          signalToken = snap.signalToken,
        )
      }

      scope.launch {
        if (!snapshot.active || !snapshot.isOnExternalHold) return@launch
        try {
          val holdJson = JSONObject().put("onHold", true).toString().toByteArray(Charsets.UTF_8)
          targetRoom.localParticipant.publishData(
            data = holdJson,
            reliability = DataPublishReliability.RELIABLE,
            topic = HOLD_DATA_TOPIC,
          )
        } catch (_: Throwable) {
        }
        if (!snapshot.active || !snapshot.isOnExternalHold) return@launch
        try {
          applyLocalMicMute(targetRoom, appCtx, muted = true)
        } catch (_: Throwable) {
        }
        try {
          if (!preHoldCameraOff && snapshot.isOnExternalHold) {
            cameraMutex.withLock {
              // Re-verify hold state INSIDE cameraMutex so a queued disable coroutine can NEVER
              // overwrite a subsequent unhold/enable and leave outgoing video permanently off!
              if (snapshot.active && snapshot.isOnExternalHold) {
                targetRoom.localParticipant.setCameraEnabled(false)
              }
            }
          }
        } catch (_: Throwable) {
        }
        syncTracksFromRoom(targetRoom)
      }
    } else {
      Log.i(TAG, "setExternalCallHold(false): resuming Chatter audio/mic/cam after external call")
      updateSnapshot(snap.copy(isOnExternalHold = false))
      updateOngoingFgs()

      // Re-acquire MODE_IN_COMMUNICATION + AudioFocus + speaker/earpiece/BT route BEFORE unmuting
      audioHandler?.reactivateAfterHold(snap.isSpeakerOn)
      try {
        targetRoom.setMicrophoneMute(false)
      } catch (_: Throwable) {
      }
      setRemoteAudioPlayoutMuted(targetRoom, muted = false)

      if (appCtx != null && snap.peerId.isNotEmpty() && snap.roomName.isNotEmpty()) {
        CallPushBridge.sendNativeCallSignal(
          context = appCtx,
          action = "unhold",
          callerId = snap.peerId,
          callId = snap.roomName,
          signalToken = snap.signalToken,
        )
      }

      scope.launch {
        if (!snapshot.active || snapshot.isOnExternalHold) return@launch
        try {
          val unholdJson = JSONObject().put("onHold", false).toString().toByteArray(Charsets.UTF_8)
          targetRoom.localParticipant.publishData(
            data = unholdJson,
            reliability = DataPublishReliability.RELIABLE,
            topic = HOLD_DATA_TOPIC,
          )
        } catch (_: Throwable) {
        }
        if (!snapshot.active || snapshot.isOnExternalHold) return@launch
        try {
          if (!preHoldMicMuted && !snapshot.isMicMuted && !snapshot.isOnExternalHold && (appCtx == null || hasPermission(appCtx, Manifest.permission.RECORD_AUDIO))) {
            applyLocalMicMute(targetRoom, appCtx, muted = false)
          }
        } catch (_: Throwable) {
        }
        try {
          if (!preHoldCameraOff && !snapshot.isCameraOff && !snapshot.isOnExternalHold && !cameraAutoPausedForPrivacy && !videoAutoPausedForNetwork && (appCtx == null || hasPermission(appCtx, Manifest.permission.CAMERA))) {
            cameraMutex.withLock {
              if (snapshot.active && !snapshot.isCameraOff && !snapshot.isOnExternalHold && !cameraAutoPausedForPrivacy && !videoAutoPausedForNetwork) {
                targetRoom.localParticipant.setCameraEnabled(true)
              }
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
              if (snapshot.active && cameraAutoPausedForPrivacy) {
                targetRoom.localParticipant.setCameraEnabled(false)
              }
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
                if (snapshot.active && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy && !snapshot.isOnExternalHold && !videoAutoPausedForNetwork) {
                  targetRoom.localParticipant.setCameraEnabled(true)
                }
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
            audioBitrate = VOICE_AUDIO_BITRATE_BPS,
            dtx = false,
            red = true,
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
    audioHandler?.selectOutput(nextSpeaker, forceSpeaker = nextSpeaker)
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

  /**
   * Handles pre-accept `call_cancelled` signals (caller hung up before answer).
   * Protects an already-accepted active incoming call from a delayed/stale pre-accept FCM cancel.
   */
  fun handleRemoteCancelled(context: Context, roomName: String?) {
    val cleanId = roomName?.trim().orEmpty()
    val matchesPrewarm = cleanId.isEmpty() || prewarmRoomName == cleanId
    val matchesActive = snapshot.active && (cleanId.isEmpty() || snapshot.roomName == cleanId)

    if (matchesActive) {
      if (!snapshot.isCaller && snapshot.callAccepted && CallPushBridge.isRecentlyAcceptedCall(snapshot.roomName)) {
        Log.i(TAG, "handleRemoteCancelled ignored for recently accepted room=${snapshot.roomName}")
        return
      }
      Log.i(TAG, "handleRemoteCancelled: ending active room=${snapshot.roomName}")
      endCall(context, notifyRemote = false, reason = "ended")
    } else if (matchesPrewarm && prewarmRoomName != null) {
      teardownRoomOnly()
    }
  }

  /**
   * Handles explicit `call_ended` (answered call hung up by remote peer via Socket.IO or FCM).
   * Always tears down the matching active room cleanly.
   */
  fun handleRemoteEnded(context: Context, roomName: String?) {
    val cleanId = roomName?.trim().orEmpty()
    val matchesPrewarm = cleanId.isEmpty() || prewarmRoomName == cleanId
    val matchesActive = snapshot.active && (cleanId.isEmpty() || snapshot.roomName == cleanId)

    if (matchesActive) {
      Log.i(TAG, "handleRemoteEnded: ending active room=${snapshot.roomName}")
      endCall(context, notifyRemote = false, reason = "ended")
    } else if (matchesPrewarm && prewarmRoomName != null) {
      teardownRoomOnly()
    }
  }

  fun endCall(context: Context, notifyRemote: Boolean = true, reason: String = "ended") {
    if (!isEndingCall.compareAndSet(false, true)) {
      return
    }
    try {
      val appCtx = context.applicationContext
      appContextRef = appCtx

      val prev = snapshot
      val wasActive = prev.active
      val liveRoomForEndSignal = if (notifyRemote && wasActive) room else null

      // 1. Immediately close ActiveCallActivity at t=0ms (NEVER block UI thread on teardown!)
      val actToClose = activeActivityRef?.get()
      if (actToClose != null) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
          try {
            actToClose.finishAndRemoveTaskSafely()
          } catch (_: Throwable) {
          }
        } else {
          mainHandler.post {
            try {
              actToClose.finishAndRemoveTaskSafely()
            } catch (_: Throwable) {
            }
          }
        }
      }

      if (wasActive) {
        lastCallEndedAtMs = SystemClock.elapsedRealtime()
        CallDiagnosticsLog.record("CallEngine", "endCall room=${prev.roomName} notifyRemote=$notifyRemote reason=$reason")
        val normalizedReason = reason.lowercase()
        val isNormalEnd = normalizedReason in setOf(
          "ended",
          "local_hangup",
          "remote_left",
          "remote_cancelled",
          "cancelled",
          "declined",
          "busy",
          "missed",
          "no_answer",
          "handled_elsewhere",
          "user_ended",
          "telecom_disconnect",
          "logout",
        )
        if (!isNormalEnd) {
          ClientLogUploadWorker.triggerFailureUpload(appCtx, "call_failure", reason)
        }
        // Clear snapshot.active immediately so concurrent callers never double-enter end logic
        updateSnapshot(
          NativeCallSnapshot(
            active = false,
            status = "ended",
            lastEndReason = reason,
            lastEndedRoomName = prev.roomName,
          )
        )
      }
      try {
        (appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager)?.isMicrophoneMute = false
      } catch (_: Throwable) {
      }

      stopRingbackTone()
      prewarmExpiryJob?.cancel()
      prewarmExpiryJob = null
      mediaReadyFallbackJob?.cancel()
      mediaReadyFallbackJob = null
      remoteLeftGraceJob?.cancel()
      remoteLeftGraceJob = null
      emptyRoomWatchdogJob?.cancel()
      emptyRoomWatchdogJob = null
      audioHealthJob?.cancel()
      audioHealthJob = null
      connectJob?.cancel()
      connectJob = null

      // 2. Fire remote hangup signals IMMEDIATELY (DataChannel + HTTP + Socket) before tearing down
      if (wasActive) {
        if (notifyRemote && prev.peerId.isNotEmpty() && prev.roomName.isNotEmpty()) {
          // Fast peer-to-peer WebRTC DataChannel end cue (~50ms delivery even without Socket.IO!)
          if (liveRoomForEndSignal != null && liveRoomForEndSignal.state == Room.State.CONNECTED) {
            scope.launch {
              try {
                val endBytes = JSONObject().put("ended", true).toString().toByteArray(Charsets.UTF_8)
                liveRoomForEndSignal.localParticipant.publishData(
                  data = endBytes,
                  reliability = DataPublishReliability.RELIABLE,
                  topic = END_DATA_TOPIC,
                )
              } catch (_: Throwable) {
              }
            }
          }
          // Always fire native HTTP end signal (works even if React Native was never booted!)
          CallPushBridge.sendNativeCallSignal(
            context = appCtx,
            action = "end",
            callerId = prev.peerId,
            callId = prev.roomName,
            signalToken = prev.signalToken,
          )
        }
        CallPushBridge.emitNativeCallStateToJs(snapshot)
        CallPushBridge.emitNativeCallEndedToJs(
          roomName = prev.roomName,
          peerId = prev.peerId,
          notifyRemote = notifyRemote,
          reason = reason,
        )
        playShortCueTone(ToneGenerator.TONE_PROP_ACK, 150, 42)
      }

      // 3. Detach renderers & swap state immediately, then run heavy audio/FGS/Telecom teardown off UI thread
      teardownRoomOnly(delayDisconnectMs = if (liveRoomForEndSignal != null) 120L else 0L)
      val teardownGen = sessionGen.get()
      CallPushBridge.clearLastAcceptedCallId(prev.roomName)
      scope.launch {
        // Always end Telecom for the ended room specifically
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && prev.roomName.isNotEmpty()) {
          val cause = when (reason) {
            "declined" -> DisconnectCause.REJECTED
            "no_answer" -> DisconnectCause.MISSED
            "remote_left", "disconnected" -> DisconnectCause.REMOTE
            "busy" -> DisconnectCause.BUSY
            else -> DisconnectCause.LOCAL
          }
          try {
            ChatterConnectionService.endCall(prev.roomName, cause)
          } catch (_: Throwable) {
          }
        }
        // Only tear down shared monitors / FGS if a brand-new Call 2 hasn't already started!
        if (sessionGen.get() == teardownGen && !snapshot.active) {
          try {
            CallPushBridge.setNativeCallMonitorsActive(appCtx, false)
          } catch (_: Throwable) {
          }
          try {
            CallPushBridge.stopCallForegroundService(appCtx)
          } catch (_: Throwable) {
          }
        }
      }
    } finally {
      isEndingCall.set(false)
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
      } catch (ce: CancellationException) {
        throw ce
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
      } catch (ce: CancellationException) {
        throw ce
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

  private fun teardownRoomOnly(delayDisconnectMs: Long = 0L) {
    sessionGen.incrementAndGet()
    connectingAttemptGen.set(-1L)
    cameraAutoPausedForPrivacy = false
    videoAutoPausedForNetwork = false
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
    emptyRoomWatchdogJob?.cancel()
    emptyRoomWatchdogJob = null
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
      val waitMs = if (wasConnecting) 450L else delayDisconnectMs
      scope.launch {
        if (waitMs > 0L) {
          delay(waitMs)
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
    if (oldAudio != null) {
      scope.launch {
        try {
          oldAudio.stop()
        } catch (_: Throwable) {
        }
      }
    }
  }

  private fun createConfiguredRoom(
    appCtx: Context,
    callType: String,
    transport: String,
    deferredAudio: DeferredCallAudioHandler,
  ): Room {
    val isWifi = transport == "wifi"
    // Clean 1-on-1 VoIP speech sweetspot (32 kbps Opus mono + RFC 2198 RED, DTX disabled):
    // - Clear natural speech without 48k Music + RED packet bloat causing NetEq jitter/crackling.
    // - Disabling DTX avoids syllable clipping and false frozen-RTP mic watchdog restarts.
    val audioBitrate = VOICE_AUDIO_BITRATE_BPS
    val videoCapture = VideoCaptureParameter(
      width = 640,
      height = 360,
      maxFps = if (isWifi) 24 else 20,
    )
    // Single adaptive H.264 stream (no dual-encode simulcast in 1-to-1 calls!):
    // Cuts MediaCodec encoder + EGL bus + uplink load in half so audio never crackles or starves.
    val videoEncoding = if (isWifi) {
      VideoEncoding(maxBitrate = 550_000, maxFps = 24)
    } else {
      VideoEncoding(maxBitrate = 350_000, maxFps = 20)
    }

    val roomOptions = RoomOptions(
      // 1-on-1 video calls must NEVER use adaptiveStream/dynacast with a single layer:
      // ViewVisibility 0x0 during layout/swap tells SFU to pause the sole video layer -> black screen!
      adaptiveStream = false,
      dynacast = false,
      audioTrackCaptureDefaults = LocalAudioTrackOptions(
        noiseSuppression = true,
        echoCancellation = true,
        autoGainControl = true,
        highPassFilter = true,
        // Disable desktop keyboard-clack suppressor which ducks mobile speech consonants on speakerphone
        typingNoiseDetection = false,
      ),
      videoTrackCaptureDefaults = LocalVideoTrackOptions(
        position = CameraPosition.FRONT,
        captureParams = videoCapture,
      ),
      audioTrackPublishDefaults = AudioTrackPublishDefaults(
        audioBitrate = audioBitrate,
        dtx = false,
        red = true,
      ),
      videoTrackPublishDefaults = VideoTrackPublishDefaults(
        videoEncoding = videoEncoding,
        simulcast = false,
        simulcastLayers = emptyList(),
        // VP8 guarantees universal hardware/software decode across all Android OEMs (MediaTek/Exynos/
        // Qualcomm/Honor) and Web browsers without H.264 profile/SPS-PPS black-screen mismatches.
        videoCodec = "vp8",
        backupCodec = null,
        degradationPreference = RtpParameters.DegradationPreference.BALANCED,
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
      okHttpClient = liveKitWebSocketClient,
      eglBase = getOrCreateSharedEglBase(),
      audioOptions = AudioOptions(
        audioOutputType = AudioType.CallAudioType(),
        audioHandler = deferredAudio,
        javaAudioDeviceModuleCustomizer = { builder ->
          // Industry Android VoIP audio sweetspot (WhatsApp / Signal / Google Meet pattern):
          // 1. Explicit VOICE_COMMUNICATION source for calibrated speakerphone mic + AEC delay path.
          // 2. Keep OEM Hardware AEC on API 29+ (when natively supported) so loudspeaker echo is
          //    cancelled cleanly at the HAL before reaching WebRTC.
          // 3. Disable OEM Hardware NoiseSuppressor: OEM HW NS aggressively crushes far-field
          //    video-call voices (35–50cm from mic) and introduces metallic crackling on speakerphone.
          //    WebRTC's C++ NS + AGC2 lifts speech cleanly into the natural -18 dBFS sweetspot.
          // 4. Explicit setUseLowLatency(false) prevents FAST-mixer AudioTrack underruns/crackling
          //    when Camera2 + H.264 encoder run concurrently in video calls.
          val useHwAec = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported()
          builder.setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
          builder.setUseHardwareAcousticEchoCanceler(useHwAec)
          builder.setUseHardwareNoiseSuppressor(false)
          builder.setUseLowLatency(false)
          builder.setUseStereoInput(false)
          builder.setUseStereoOutput(false)
        },
      ),
    )

    deferredAudio.applySpeakerPreference(callType == "video")
    return LiveKit.create(appCtx, roomOptions, overrides)
  }

  private fun buildRtcConfig(forceRelay: Boolean): PeerConnection.RTCConfiguration {
    return PeerConnection.RTCConfiguration(emptyList()).apply {
      // Pre-gather a small candidate pool for instant ICE connectivity checks on 1-RTT single-PC
      iceCandidatePoolSize = 4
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
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    return withTimeoutOrNull(timeoutMs) {
      while (SystemClock.elapsedRealtime() < deadline) {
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
        // Standard Dual PeerConnection isolates publisher camera offers from subscriber remote-video
        // offers (eliminates experimental /rtc/v1 single-PC SDP glare causing one-way black video).
        singlePeerConnection = false,
        forceRelay = false,
        timeoutMs = 4500L,
        delayBeforeMs = 0L,
      ),
      Attempt(
        url = cleanRawUrl,
        isRegional = false,
        // True canonical dual-PC + TURN/TLS relay fallback for restrictive CGNAT / corporate firewalls
        singlePeerConnection = false,
        forceRelay = true,
        timeoutMs = 8500L,
        delayBeforeMs = 60L,
      ),
    )

    connectingAttemptGen.set(gen)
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
          val attemptStart = SystemClock.elapsedRealtime()
          CallDiagnosticsLog.record(
            "Connect",
            "attempt #${idx + 1} url=${attempt.url} autoSub=$autoSubscribe spc=${attempt.singlePeerConnection} regional=${attempt.isRegional} relay=${attempt.forceRelay}"
          )
          val signalOk = withTimeoutOrNull(attempt.timeoutMs) {
            targetRoom.connect(attempt.url, token, opts)
            true
          } ?: false
          val signalMs = SystemClock.elapsedRealtime() - attemptStart
          if (signalOk) {
            val remainingMs = (attempt.timeoutMs - signalMs).coerceAtLeast(1800L)
            val iceConnected = awaitRoomConnected(targetRoom, gen, remainingMs)
            if (iceConnected && targetRoom.state == Room.State.CONNECTED) {
              val totalMs = SystemClock.elapsedRealtime() - attemptStart
              CallDiagnosticsLog.record(
                "Connect",
                "attempt #${idx + 1} OK in ${totalMs}ms (signal=${signalMs}ms regional=${attempt.isRegional} relay=${attempt.forceRelay})"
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
      connectingAttemptGen.compareAndSet(gen, -1L)
    }
  }

  private suspend fun awaitOngoingFgsReady(timeoutMs: Long = 450L, requireCamera: Boolean = false) {
    if (
      CallForegroundService.isOngoingForegroundActive &&
      CallForegroundService.hasMicrophoneFgsCapability &&
      (!requireCamera || CallForegroundService.hasCameraFgsCapability)
    ) {
      return
    }
    withTimeoutOrNull(timeoutMs) {
      suspendCancellableCoroutine<Unit> { cont ->
        CallForegroundService.whenOngoingForegroundReady(timeoutMs, requireCamera = requireCamera) {
          if (cont.isActive) {
            cont.resume(Unit)
          }
        }
      }
    }
  }

  /**
   * Waits briefly (max ~350ms) for [ActiveCallActivity] to attach on in-app video answer so
   * Camera2 opens while ActiveCallActivity is TOP/RESUMED rather than mid-transition from
   * MainActivity (which causes Android 12–16 CameraService to evict/silence the camera stream).
   */
  private suspend fun awaitActiveCallActivityAttached(gen: Long, timeoutMs: Long = 350L) {
    if (activeActivityRef?.get() != null) return
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    while (SystemClock.elapsedRealtime() < deadline) {
      if (sessionGen.get() != gen || !snapshot.active) return
      if (activeActivityRef?.get() != null) return
      delay(25L)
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
    // Ensure ActiveCallActivity is attached AND FGS CAMERA capability is active (when starting
    // an in-app answered video call) before opening Camera2 so Android never evicts the capture!
    awaitActiveCallActivityAttached(gen, 350L)
    awaitOngoingFgsReady(350L, requireCamera = true)
    cameraMutex.withLock {
      try {
        if (
          sessionGen.get() != gen ||
          room !== targetRoom ||
          !snapshot.active ||
          snapshot.callType != "video" ||
          snapshot.isCameraOff ||
          snapshot.isOnExternalHold ||
          cameraAutoPausedForPrivacy ||
          videoAutoPausedForNetwork ||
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
          var ok = targetRoom.localParticipant.setCameraEnabled(true)
          Log.i(TAG, "ensureLocalCameraPublished: setCameraEnabled attempt #1 ok=$ok")
          if (!ok && sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy) {
            delay(400L)
            if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isCameraOff && !cameraAutoPausedForPrivacy) {
              ok = targetRoom.localParticipant.setCameraEnabled(true)
              Log.i(TAG, "ensureLocalCameraPublished: setCameraEnabled attempt #2 ok=$ok")
            }
          }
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

    // Wait briefly (0ms if already ready, max 150ms on cold-start accept) so Android 14–16
    // FOREGROUND_SERVICE_TYPE_MICROPHONE is active AND MODE_IN_COMMUNICATION + Speakerphone route
    // has settled before AudioRecord opens.
    awaitOngoingFgsReady(150L)
    audioHandler?.awaitRouteSettled()
    if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active) return

    // Publish microphone and camera concurrently so incoming video calls stay snappy
    // while cameraMutex prevents any duplicate Camera2 open from racing!
    coroutineScope {
      if (!snap.isMicMuted && !snap.isOnExternalHold && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
        launch {
          val retryDelays = longArrayOf(0L, 250L, 650L)
          for ((attemptIdx, backoffMs) in retryDelays.withIndex()) {
            if (backoffMs > 0L) delay(backoffMs)
            if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isMicMuted || snapshot.isOnExternalHold) {
              break
            }
            try {
              val t0 = System.currentTimeMillis()
              val ok = micMutex.withLock {
                if (sessionGen.get() != gen || room !== targetRoom || !snapshot.active || snapshot.isMicMuted || snapshot.isOnExternalHold) {
                  false
                } else {
                  try {
                    val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                    am?.isMicrophoneMute = false
                  } catch (_: Throwable) {
                  }
                  targetRoom.localParticipant.setMicrophoneEnabled(true)
                }
              }
              val acceptMs = acceptTappedAtMs
              val sinceAccept = if (acceptMs > 0L) " (sinceAccept=${SystemClock.elapsedRealtime() - acceptMs}ms)" else ""
              Log.i(TAG, "publishInitialLocalTracks: mic attempt #${attemptIdx + 1} published=$ok in ${System.currentTimeMillis() - t0}ms$sinceAccept")
              if (snapshot.isMicMuted || snapshot.isOnExternalHold) {
                applyLocalMicMute(targetRoom, appCtx, muted = true)
                break
              }
              if (ok) {
                val micPub = targetRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)
                if (micPub != null && !micPub.muted) {
                  break
                }
              }
            } catch (ce: CancellationException) {
              throw ce
            } catch (t: Throwable) {
              Log.e(TAG, "publishInitialLocalTracks: mic attempt #${attemptIdx + 1} failed", t)
            }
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
            emptyRoomWatchdogJob?.cancel()
            emptyRoomWatchdogJob = null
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
              emptyRoomWatchdogJob?.cancel()
              emptyRoomWatchdogJob = null
              val acceptMs = acceptTappedAtMs
              if (acceptMs > 0L && event.publication.source == Track.Source.MICROPHONE) {
                CallDiagnosticsLog.record("Media", "TrackSubscribed(remote audio) sinceAccept=${SystemClock.elapsedRealtime() - acceptMs}ms")
              } else if (event.track is VideoTrack) {
                CallDiagnosticsLog.record("Media", "TrackSubscribed(remote video) sid=${event.publication.sid} muted=${event.publication.muted}")
              }
              // Keep remote audio silenced if we are currently on external Telecom/VoIP hold,
              // otherwise ensure crisp unity playback gain (1.0) on newly subscribed audio tracks.
              val remoteAudio = event.track as? RemoteAudioTrack
              if (remoteAudio != null) {
                if (snapshot.isOnExternalHold) {
                  setRemoteAudioPlayoutMuted(targetRoom, muted = true)
                } else {
                  try {
                    remoteAudio.setVolume(1.0)
                  } catch (_: Throwable) {
                  }
                }
              }
              // If caller missed Socket.IO `callAccepted`, an unmuted audio track published by the
              // callee proves callee accepted (prewarm never publishes mic!) — immediately stop
              // ringback & flip to "connected" instead of streaming audio under ringback until 45s timeout!
              if (
                snapshot.isCaller &&
                !snapshot.callAccepted &&
                event.publication.source == Track.Source.MICROPHONE &&
                !event.publication.muted
              ) {
                Log.i(TAG, "TrackSubscribed: callee published audio before socket callAccepted -> marking accepted")
                setRemoteAccepted(snapshot.roomName)
              }
              syncTracksFromRoom(targetRoom)
              checkMediaReady(targetRoom, gen, appCtx)
            }
          }

          is RoomEvent.DataReceived -> {
            if (snapshot.active && event.topic == HOLD_DATA_TOPIC) {
              try {
                val json = JSONObject(String(event.data, Charsets.UTF_8))
                if (json.has("onHold")) {
                  val peerOnHold = json.optBoolean("onHold", false)
                  Log.i(TAG, "DataReceived($HOLD_DATA_TOPIC): remoteOnHold=$peerOnHold")
                  setRemoteCallHold(snapshot.roomName, peerOnHold)
                }
              } catch (_: Throwable) {
              }
            } else if (snapshot.active && event.topic == END_DATA_TOPIC) {
              Log.i(TAG, "DataReceived($END_DATA_TOPIC): remote peer hung up -> ending immediately")
              handleRemoteEnded(appCtx, snapshot.roomName)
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
            if (connectingAttemptGen.get() == gen) {
              Log.i(TAG, "Ignoring RoomEvent.Disconnected (${event.reason}) during active connect/fallback attempt gen=$gen")
            } else if (snapshot.active && sessionGen.get() == gen) {
              CallDiagnosticsLog.record("CallEngine", "RoomEvent.Disconnected (${event.reason}) -> ending room=${snapshot.roomName}", Log.WARN)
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

  /**
   * Callee safety watchdog: if the callee accepted from a killed-app notification and joined LiveKit
   * cleanly, yet the caller never arrives (e.g. caller hung up right before joining LiveKit and
   * callee's Socket.IO isn't booted), end cleanly after 22s instead of stalling on "Connecting...".
   */
  private fun startEmptyRoomWatchdog(appCtx: Context, targetRoom: Room, gen: Long) {
    if (snapshot.isCaller) return
    if (targetRoom.remoteParticipants.isNotEmpty()) return
    if (emptyRoomWatchdogJob?.isActive == true) return
    emptyRoomWatchdogJob = scope.launch {
      delay(22_000L)
      if (
        sessionGen.get() == gen &&
        room === targetRoom &&
        snapshot.active &&
        snapshot.status != "connected" &&
        targetRoom.remoteParticipants.isEmpty()
      ) {
        Log.w(TAG, "Empty room watchdog expired (22s) on callee -> ending room=${snapshot.roomName}")
        endCall(appCtx, notifyRemote = false, reason = "ended")
      }
    }
  }

  private fun markCallConnected(appCtx: Context) {
    mediaReadyFallbackJob?.cancel()
    mediaReadyFallbackJob = null
    prewarmExpiryJob?.cancel()
    prewarmExpiryJob = null
    emptyRoomWatchdogJob?.cancel()
    emptyRoomWatchdogJob = null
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.markCallActive(snapshot.roomName)
    }
    updateOngoingFgs()
    CallPushBridge.emitNativeCallStateToJs(snapshot)
    if (!wasAlreadyConnected) {
      val acceptMs = acceptTappedAtMs
      if (acceptMs > 0L) {
        CallDiagnosticsLog.record("CallEngine", "markCallConnected room=${snapshot.roomName} sinceAccept=${SystemClock.elapsedRealtime() - acceptMs}ms")
      }
      playShortCueTone(ToneGenerator.TONE_PROP_BEEP, 85, 36)
    }
    val activeRoom = room
    if (activeRoom != null) {
      startAudioHealthWatchdog(activeRoom, sessionGen.get())
    }
  }

  /**
   * Periodic WebRTC outbound audio RTP watchdog + audio-first video congestion protector.
   * Because DTX is disabled, continuous RTP audio flows while unmuted; we require 3 consecutive
   * stalled 3s ticks (~9s of zero progress) before restarting the mic, and automatically step
   * down / pause video on sustained POOR/LOST links so Opus audio stays crisp and low-latency.
   */
  private fun startAudioHealthWatchdog(targetRoom: Room, gen: Long) {
    if (audioHealthJob?.isActive == true) return
    audioHealthJob = scope.launch {
      var lastBytesSent = -1L
      var frozenTicks = 0
      var healCount = 0
      var lastVideoBytesSent = -1L
      var lastVideoFramesEncoded = -1L
      var frozenVideoTicks = 0
      var videoHealCount = 0
      var poorNetTicks = 0
      var goodNetTicks = 0
      delay(2500L)
      while (sessionGen.get() == gen && room === targetRoom && snapshot.active) {
        try {
          val s = snapshot
          val appCtx = appContextRef

          // 1. Outbound audio RTP health check (requires 3 consecutive stalled ticks = ~9s)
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
                  if (frozenTicks >= 3) {
                    frozenTicks = 0
                    healCount += 1
                    Log.w(TAG, "Outbound audio RTP frozen ($curBytes bytes for ~9s) — auto-restarting mic (#$healCount)")
                    try {
                      if (!CallForegroundService.hasMicrophoneFgsCapability) {
                        updateOngoingFgs()
                      }
                      applyLocalMicMute(targetRoom, appCtx, muted = true)
                      delay(150L)
                      if (sessionGen.get() == gen && room === targetRoom && snapshot.active && !snapshot.isMicMuted && !snapshot.isOnExternalHold) {
                        applyLocalMicMute(targetRoom, appCtx, muted = false)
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
            } else if (appCtx != null && hasPermission(appCtx, Manifest.permission.RECORD_AUDIO)) {
              // Mic track missing/muted while user didn't mute it -> attempt recovery once
              frozenTicks += 1
              if (frozenTicks >= 2) {
                frozenTicks = 0
                healCount += 1
                try {
                  applyLocalMicMute(targetRoom, appCtx, muted = false)
                } catch (_: Throwable) {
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

          // 2. Outbound Video RTP health check & auto-recovery: catches any silent Camera2 eviction
          //    during MainActivity -> ActiveCallActivity in-app video answer (or transient FGS race)
          //    where the camera publication exists yet encodes/sends 0 frames to the remote peer!
          if (
            s.status == "connected" &&
            s.callType == "video" &&
            !s.isCameraOff &&
            !s.isOnExternalHold &&
            !cameraAutoPausedForPrivacy &&
            !videoAutoPausedForNetwork &&
            videoHealCount < 3 &&
            appCtx != null &&
            hasPermission(appCtx, Manifest.permission.CAMERA)
          ) {
            val camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)
            val camTrack = camPub?.track as? LocalVideoTrack
            if (camTrack == null || camPub.muted) {
              frozenVideoTicks += 1
              if (frozenVideoTicks >= 1) {
                frozenVideoTicks = 0
                videoHealCount += 1
                Log.w(TAG, "Outbound video missing/muted while camera ON — auto-publishing camera (#$videoHealCount)")
                if (!CallForegroundService.hasCameraFgsCapability) {
                  updateOngoingFgs()
                }
                ensureLocalCameraPublished(appCtx, targetRoom, gen)
                syncTracksFromRoom(targetRoom)
              }
              lastVideoBytesSent = -1L
              lastVideoFramesEncoded = -1L
            } else {
              val vReport = camTrack.getRTCStats()
              var curVBytes = -1L
              var curVFrames = -1L
              if (vReport != null) {
                for (stat in vReport.statsMap.values) {
                  if (stat.type == "outbound-rtp") {
                    val kind = (stat.members["kind"] ?: stat.members["mediaType"])?.toString()
                    if (kind == "video") {
                      val b = (stat.members["bytesSent"] as? Number)?.toLong() ?: -1L
                      val f = (stat.members["framesEncoded"] as? Number)?.toLong() ?: -1L
                      if (b >= 0L) curVBytes = maxOf(curVBytes, b)
                      if (f >= 0L) curVFrames = maxOf(curVFrames, f)
                    }
                  }
                }
              }
              val noProgress =
                (curVBytes == 0L && curVFrames <= 0L) ||
                  (lastVideoBytesSent >= 0L && curVBytes >= 0L && curVBytes <= lastVideoBytesSent &&
                    (lastVideoFramesEncoded < 0L || curVFrames <= lastVideoFramesEncoded))
              if (noProgress) {
                frozenVideoTicks += 1
                if (frozenVideoTicks >= 2) {
                  frozenVideoTicks = 0
                  videoHealCount += 1
                  Log.w(TAG, "Outbound video RTP stalled (bytes=$curVBytes frames=$curVFrames) — auto-restarting camera (#$videoHealCount)")
                  try {
                    if (!CallForegroundService.hasCameraFgsCapability) {
                      updateOngoingFgs()
                    }
                    cameraMutex.withLock {
                      if (
                        sessionGen.get() == gen &&
                        room === targetRoom &&
                        snapshot.active &&
                        !snapshot.isCameraOff &&
                        !snapshot.isOnExternalHold &&
                        !cameraAutoPausedForPrivacy &&
                        !videoAutoPausedForNetwork
                      ) {
                        targetRoom.localParticipant.setCameraEnabled(false)
                        delay(180L)
                        if (
                          sessionGen.get() == gen &&
                          room === targetRoom &&
                          snapshot.active &&
                          !snapshot.isCameraOff &&
                          !snapshot.isOnExternalHold &&
                          !cameraAutoPausedForPrivacy &&
                          !videoAutoPausedForNetwork
                        ) {
                          val ok = targetRoom.localParticipant.setCameraEnabled(true)
                          Log.i(TAG, "Outbound video self-heal restart ok=$ok")
                        }
                      }
                    }
                    syncTracksFromRoom(targetRoom)
                  } catch (t: Throwable) {
                    Log.e(TAG, "Frozen-video self-heal failed", t)
                  }
                  lastVideoBytesSent = -1L
                  lastVideoFramesEncoded = -1L
                }
              } else {
                frozenVideoTicks = 0
                if (curVBytes >= 0L) lastVideoBytesSent = curVBytes
                if (curVFrames >= 0L) lastVideoFramesEncoded = curVFrames
              }
            }
          } else {
            frozenVideoTicks = 0
            lastVideoBytesSent = -1L
            lastVideoFramesEncoded = -1L
          }

          // 3. Audio-First Video Congestion Ladder: single-layer adaptive H.264 with BALANCED
          //    degradation already scales down resolution/fps smoothly on moderate congestion.
          //    Only auto-pause local camera on sustained LOST links so video stays reliable like WhatsApp.
          if (s.status == "connected" && s.callType == "video" && !s.isCameraOff && !s.isOnExternalHold && !cameraAutoPausedForPrivacy) {
            when (s.connectionQuality) {
              "lost" -> {
                poorNetTicks += 1
                goodNetTicks = 0
                if (poorNetTicks >= 3 && !videoAutoPausedForNetwork) {
                  videoAutoPausedForNetwork = true
                  Log.w(TAG, "Sustained ${s.connectionQuality} link -> auto-pausing local video to protect voice clarity")
                  try {
                    cameraMutex.withLock {
                      if (snapshot.active && videoAutoPausedForNetwork) {
                        targetRoom.localParticipant.setCameraEnabled(false)
                      }
                    }
                    syncTracksFromRoom(targetRoom)
                  } catch (_: Throwable) {
                  }
                }
              }
              "good", "excellent", "poor" -> {
                poorNetTicks = 0
                if (videoAutoPausedForNetwork && (s.connectionQuality == "good" || s.connectionQuality == "excellent")) {
                  goodNetTicks += 1
                  if (goodNetTicks >= 2 && appCtx != null && hasPermission(appCtx, Manifest.permission.CAMERA)) {
                    videoAutoPausedForNetwork = false
                    goodNetTicks = 0
                    Log.i(TAG, "Network recovered (${s.connectionQuality}) -> resuming local video")
                    try {
                      cameraMutex.withLock {
                        if (snapshot.active && !snapshot.isCameraOff && !snapshot.isOnExternalHold && !cameraAutoPausedForPrivacy && !videoAutoPausedForNetwork) {
                          targetRoom.localParticipant.setCameraEnabled(true)
                        }
                      }
                      syncTracksFromRoom(targetRoom)
                    } catch (_: Throwable) {
                    }
                  }
                }
              }
              else -> {
                poorNetTicks = 0
              }
            }
          }
        } catch (ce: CancellationException) {
          throw ce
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
      } catch (ce: CancellationException) {
        throw ce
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

  private fun mutateSnapshot(transform: (NativeCallSnapshot) -> NativeCallSnapshot): NativeCallSnapshot {
    val next = synchronized(snapshotLock) {
      val updated = transform(snapshot)
      snapshot = updated
      updated
    }
    val list = listeners.toList()
    mainHandler.post {
      for (l in list) {
        try {
          l.onStateChanged(next)
        } catch (_: Throwable) {
        }
      }
    }
    return next
  }

  private fun updateSnapshot(next: NativeCallSnapshot) {
    synchronized(snapshotLock) {
      snapshot = next
    }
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
    val isActivityContext = context is Activity
    val targetCtx = if (isActivityContext) context else context.applicationContext
    val intent = Intent(targetCtx, ActiveCallActivity::class.java).apply {
      flags = if (isActivityContext) {
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
          Intent.FLAG_ACTIVITY_NO_ANIMATION
      } else {
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
          Intent.FLAG_ACTIVITY_NO_ANIMATION
      }
    }
    try {
      val opts = ActivityOptions.makeCustomAnimation(targetCtx, 0, 0).toBundle()
      targetCtx.startActivity(intent, opts)
    } catch (_: Throwable) {
      try {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.applicationContext.startActivity(intent)
      } catch (_: Throwable) {
      }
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
      } catch (ce: CancellationException) {
        throw ce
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
