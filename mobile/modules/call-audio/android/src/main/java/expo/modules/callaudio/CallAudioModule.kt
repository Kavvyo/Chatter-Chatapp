package expo.modules.callaudio

import android.app.Activity
import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaPlayer
import android.media.Ringtone
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Rational
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executor
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

class CallAudioModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private var proximityWakeLock: PowerManager.WakeLock? = null
  private var audioFocusRequest: AudioFocusRequest? = null
  private var legacyAudioFocusGranted = false
  private var ringtonePlayer: MediaPlayer? = null
  private var fallbackRingtone: Ringtone? = null
  private var ringbackToneGen: ToneGenerator? = null
  private var endToneGen: ToneGenerator? = null
  private var endToneTrack: AudioTrack? = null
  private var endToneCleanupRunnable: Runnable? = null
  private var pendingAudioResetRunnable: Runnable? = null
  private val ringHandler = Handler(Looper.getMainLooper())
  private var ringbackRunnable: Runnable? = null
  private var commDeviceListener: AudioManager.OnCommunicationDeviceChangedListener? = null
  @Volatile
  private var desiredSpeakerOn: Boolean = false
  @Volatile
  private var isAudioCallSessionActive: Boolean = false
  @Volatile
  private var endToneActiveUntilMs: Long = 0L
  @Volatile
  private var pendingCredentialCallback: ((Boolean) -> Unit)? = null

  companion object {
    private const val REQUEST_CODE_CONFIRM_CREDENTIAL = 9841
  }

  override fun definition() = ModuleDefinition {
    Name("CallAudio")

    Function("startCallAudio") { speakerOn: Boolean, proximityEnabled: Boolean ->
      cancelPendingAudioReset()
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      desiredSpeakerOn = speakerOn
      isAudioCallSessionActive = true
      requestCallAudioFocus(audioManager)
      audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      registerCommDeviceGuard(audioManager)
      applySpeakerRoute(audioManager, speakerOn)
      // Re-apply after Chromium WebView initializes WebRTC AudioTrack/AudioRecord
      ringHandler.postDelayed({
        if (isAudioCallSessionActive && !desiredSpeakerOn) {
          applySpeakerRoute(audioManager, false)
        }
      }, 180L)
      ringHandler.postDelayed({
        if (isAudioCallSessionActive && !desiredSpeakerOn) {
          applySpeakerRoute(audioManager, false)
        }
      }, 550L)
      updateProximityLock(proximityEnabled)
      return@Function true
    }

    Function("setSpeakerphoneOn") { enabled: Boolean ->
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      desiredSpeakerOn = enabled
      audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      return@Function applySpeakerRoute(audioManager, enabled)
    }

    Function("setProximityEnabled") { enabled: Boolean ->
      updateProximityLock(enabled)
      return@Function true
    }

    Function("stopCallAudio") {
      stopRingingInternal()
      cleanupCallAudio()
      return@Function true
    }

    Function("playIncomingRingtone") {
      playIncomingRingtoneInternal()
      return@Function true
    }

    Function("playOutgoingRingback") {
      playOutgoingRingbackInternal()
      return@Function true
    }

    Function("playEndCallTone") {
      playEndCallToneInternal()
      return@Function true
    }

    Function("stopRinging") {
      stopRingingInternal()
      return@Function true
    }

    Function("enterPictureInPicture") { widthRatio: Int, heightRatio: Int ->
      val activity = appContext.currentActivity ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
        return@Function false
      }
      if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
        return@Function false
      }

      val rawW = if (widthRatio > 0) widthRatio else 9
      val rawH = if (heightRatio > 0) heightRatio else 16
      val clampedAspect = (rawW.toFloat() / rawH.toFloat()).coerceIn(0.45f, 2.35f)
      val safeRatio = Rational((clampedAspect * 100).toInt(), 100)

      activity.runOnUiThread {
        try {
          val builder = PictureInPictureParams.Builder()
            .setAspectRatio(safeRatio)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setSeamlessResizeEnabled(true)
          }
          activity.enterPictureInPictureMode(builder.build())
        } catch (_: Exception) {
          // Safe fallback if activity is finishing or backgrounded without permission
        }
      }
      return@Function true
    }

    Function("isInPictureInPictureMode") {
      val activity = appContext.currentActivity ?: return@Function false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        return@Function activity.isInPictureInPictureMode
      }
      return@Function false
    }

    Function("setScreenshotProtection") { enabled: Boolean ->
      val activity = appContext.currentActivity ?: return@Function false
      activity.runOnUiThread {
        try {
          if (enabled) {
            activity.window.setFlags(
              WindowManager.LayoutParams.FLAG_SECURE,
              WindowManager.LayoutParams.FLAG_SECURE
            )
          } else {
            activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
          }
          activity.window.decorView.postInvalidate()
        } catch (_: Exception) {
        }
      }
      return@Function true
    }

    Function("canAuthenticateBiometrics") {
      return@Function canAuthenticateBiometricsInternal()
    }

    AsyncFunction("authenticateBiometricsAsync") { title: String, subtitle: String, promise: Promise ->
      authenticateBiometricsInternal(title, subtitle, promise)
    }

    Function("getFullScreenCallsEnabled") {
      val prefs = context.getSharedPreferences("chatter_call_prefs", Context.MODE_PRIVATE)
      return@Function prefs.getBoolean("full_screen_calls_enabled", true)
    }

    Function("setFullScreenCallsEnabled") { enabled: Boolean ->
      val prefs = context.getSharedPreferences("chatter_call_prefs", Context.MODE_PRIVATE)
      prefs.edit().putBoolean("full_screen_calls_enabled", enabled).apply()
      return@Function true
    }

    Function("canUseFullScreenIntent") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return@Function nm.canUseFullScreenIntent()
      }
      return@Function true
    }

    Function("openFullScreenIntentSettings") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        try {
          val intent = Intent(
            Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
            Uri.parse("package:${context.packageName}")
          ).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          context.startActivity(intent)
          return@Function true
        } catch (_: Exception) {
          return@Function false
        }
      }
      return@Function false
    }

    Function("canDrawOverlays") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        return@Function Settings.canDrawOverlays(context)
      }
      return@Function true
    }

    Function("openOverlaySettings") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        try {
          val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}")
          ).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          context.startActivity(intent)
          return@Function true
        } catch (_: Exception) {
          return@Function false
        }
      }
      return@Function false
    }

    Function("getActiveAppPreset") {
      val prefs = context.getSharedPreferences("chatter_app_prefs", Context.MODE_PRIVATE)
      return@Function prefs.getString("active_launcher_preset", "chatter") ?: "chatter"
    }

    Function("setAppLauncherPreset") { presetId: String ->
      return@Function setAppLauncherPresetInternal(presetId)
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == REQUEST_CODE_CONFIRM_CREDENTIAL) {
        val cb = pendingCredentialCallback
        pendingCredentialCallback = null
        cb?.invoke(payload.resultCode == Activity.RESULT_OK)
      }
    }

    OnDestroy {
      pendingCredentialCallback = null
      cleanupCallAudio(immediate = true)
    }
  }

  private fun isDeviceKeyguardSecure(): Boolean {
    return try {
      val kg = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      kg?.isDeviceSecure == true
    } catch (_: Throwable) {
      false
    }
  }

  private fun canAuthenticateMask(bm: BiometricManager, authenticators: Int): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
    return try {
      bm.canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS
    } catch (_: Throwable) {
      false
    }
  }

  private fun resolveBestAllowedAuthenticators(bm: BiometricManager?): Int? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || bm == null) return null
    val candidates = intArrayOf(
      BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL,
      BiometricManager.Authenticators.BIOMETRIC_STRONG or
        BiometricManager.Authenticators.BIOMETRIC_WEAK or
        BiometricManager.Authenticators.DEVICE_CREDENTIAL,
      BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL,
      BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.BIOMETRIC_WEAK,
      BiometricManager.Authenticators.BIOMETRIC_STRONG,
      BiometricManager.Authenticators.BIOMETRIC_WEAK,
      BiometricManager.Authenticators.DEVICE_CREDENTIAL
    )
    return candidates.firstOrNull { canAuthenticateMask(bm, it) }
  }

  private fun canAuthenticateBiometricsInternal(): Boolean {
    if (isDeviceKeyguardSecure()) return true
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val bm = context.getSystemService(BiometricManager::class.java)
        resolveBestAllowedAuthenticators(bm) != null
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val bm = context.getSystemService(BiometricManager::class.java)
        @Suppress("DEPRECATION")
        bm?.canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS
      } else {
        false
      }
    } catch (_: Throwable) {
      false
    }
  }

  private fun launchConfirmDeviceCredential(
    activity: Activity,
    title: String,
    subtitle: String,
    resolveOnce: (Boolean) -> Unit
  ): Boolean {
    return try {
      val kg = activity.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      if (kg == null || !kg.isDeviceSecure) return false
      @Suppress("DEPRECATION")
      val intent = kg.createConfirmDeviceCredentialIntent(
        title.ifBlank { "Unlock Chatter" },
        subtitle.ifBlank { "Enter your device PIN, pattern, or password" }
      ) ?: return false
      pendingCredentialCallback = resolveOnce
      activity.startActivityForResult(intent, REQUEST_CODE_CONFIRM_CREDENTIAL)
      true
    } catch (_: Throwable) {
      pendingCredentialCallback = null
      false
    }
  }

  private fun authenticateBiometricsInternal(title: String, subtitle: String, promise: Promise) {
    val activity = appContext.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }

    activity.runOnUiThread {
      var settled = false
      val resolveOnce: (Boolean) -> Unit = { ok ->
        if (!settled) {
          settled = true
          promise.resolve(ok)
        }
      }

      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
        if (!launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
          resolveOnce(false)
        }
        return@runOnUiThread
      }

      val mainExecutor: Executor = activity.mainExecutor
      val deviceSecure = isDeviceKeyguardSecure()

      try {
        val builder = BiometricPrompt.Builder(activity)
          .setTitle(title.ifBlank { "Unlock Chatter" })
          .setSubtitle(subtitle.ifBlank { "Verify your identity to continue" })

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          val bm = context.getSystemService(BiometricManager::class.java)
          val allowed = resolveBestAllowedAuthenticators(bm)
          if (allowed == null) {
            if (!launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
              resolveOnce(false)
            }
            return@runOnUiThread
          }
          builder.setAllowedAuthenticators(allowed)
          val includesDeviceCred = (allowed and BiometricManager.Authenticators.DEVICE_CREDENTIAL) != 0
          if (!includesDeviceCred) {
            builder.setNegativeButton(
              if (deviceSecure) "Use PIN / Pattern" else "Cancel",
              mainExecutor
            ) { _, _ ->
              if (deviceSecure && launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
                return@setNegativeButton
              }
              resolveOnce(false)
            }
          }
        } else if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
          val bm = context.getSystemService(BiometricManager::class.java)
          @Suppress("DEPRECATION")
          val canBm = try { bm?.canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS } catch (_: Throwable) { false }
          if (!canBm && deviceSecure) {
            if (!launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
              resolveOnce(false)
            }
            return@runOnUiThread
          }
          @Suppress("DEPRECATION")
          builder.setDeviceCredentialAllowed(true)
        } else {
          builder.setNegativeButton(
            if (deviceSecure) "Use PIN / Pattern" else "Cancel",
            mainExecutor
          ) { _, _ ->
            if (deviceSecure && launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
              return@setNegativeButton
            }
            resolveOnce(false)
          }
        }

        val prompt = builder.build()
        prompt.authenticate(
          CancellationSignal(),
          mainExecutor,
          object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) {
              resolveOnce(true)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
              val isUserCancel =
                errorCode == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED ||
                  errorCode == BiometricPrompt.BIOMETRIC_ERROR_CANCELED ||
                  errorCode == 13 /* BIOMETRIC_ERROR_NEGATIVE_BUTTON */
              if (!isUserCancel && deviceSecure) {
                if (launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
                  return
                }
              }
              resolveOnce(false)
            }

            override fun onAuthenticationFailed() {
              // Let user retry inside system biometric dialog
            }
          }
        )
      } catch (_: Throwable) {
        if (!launchConfirmDeviceCredential(activity, title, subtitle, resolveOnce)) {
          resolveOnce(false)
        }
      }
    }
  }

  private fun setAppLauncherPresetInternal(presetId: String): Boolean {
    val aliasMap = mapOf(
      "chatter" to "${context.packageName}.MainActivityChatter",
      "notes" to "${context.packageName}.MainActivityNotes",
      "calculator" to "${context.packageName}.MainActivityCalculator",
      "study" to "${context.packageName}.MainActivityStudy"
    )
    val chosenClass = aliasMap[presetId] ?: return false
    return try {
      val pm = context.packageManager
      // Enable target alias first so there is never zero launcher components
      pm.setComponentEnabledSetting(
        ComponentName(context.packageName, chosenClass),
        PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
        PackageManager.DONT_KILL_APP
      )
      for ((key, className) in aliasMap) {
        if (key != presetId) {
          pm.setComponentEnabledSetting(
            ComponentName(context.packageName, className),
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP
          )
        }
      }
      context.getSharedPreferences("chatter_app_prefs", Context.MODE_PRIVATE)
        .edit()
        .putString("active_launcher_preset", presetId)
        .apply()
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun requestCallAudioFocus(audioManager: AudioManager) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        if (audioFocusRequest == null) {
          val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
          audioFocusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes)
            .setAcceptsDelayedFocusGain(true)
            .setOnAudioFocusChangeListener {}
            .build()
        }
        audioFocusRequest?.let { audioManager.requestAudioFocus(it) }
      } else {
        @Suppress("DEPRECATION")
        val res = audioManager.requestAudioFocus(
          null,
          AudioManager.STREAM_VOICE_CALL,
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
        )
        legacyAudioFocusGranted = (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
      }
    } catch (_: Exception) {
    }
  }

  private fun applySpeakerRoute(audioManager: AudioManager, useSpeaker: Boolean): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val devices = audioManager.availableCommunicationDevices
        val targetDevice = if (useSpeaker) {
          devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
        } else {
          // Prefer connected Bluetooth or wired headset before falling back to phone earpiece
          devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
            ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
            ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET }
            ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
            ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
        }

        if (targetDevice != null) {
          val ok = audioManager.setCommunicationDevice(targetDevice)
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = useSpeaker
          ok
        } else {
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = useSpeaker
          true
        }
      } else {
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = useSpeaker
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun updateProximityLock(enabled: Boolean) {
    try {
      val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      if (enabled) {
        if (!powerManager.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
          return
        }
        if (proximityWakeLock == null) {
          proximityWakeLock = powerManager.newWakeLock(
            PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK,
            "Chatter:CallProximity"
          ).apply {
            setReferenceCounted(false)
          }
        }
        proximityWakeLock?.let { lock ->
          if (!lock.isHeld) {
            // 2-hour max failsafe timeout
            lock.acquire(2 * 60 * 60 * 1000L)
          }
        }
      } else {
        releaseProximityLock()
      }
    } catch (_: Exception) {
    }
  }

  private fun releaseProximityLock() {
    try {
      proximityWakeLock?.let { lock ->
        if (lock.isHeld) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            lock.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
          } else {
            lock.release()
          }
        }
      }
    } catch (_: Exception) {
    }
  }

  @Synchronized
  private fun playIncomingRingtoneInternal() {
    stopRingingInternal()
    try {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      if (audioManager.ringerMode != AudioManager.RINGER_MODE_NORMAL) {
        return
      }
      val ringtoneUri = RingtoneManager.getActualDefaultRingtoneUri(
        context,
        RingtoneManager.TYPE_RINGTONE
      ) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE) ?: return

      try {
        val player = MediaPlayer().apply {
          setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
              .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
              .build()
          )
          setDataSource(context, ringtoneUri)
          isLooping = true
          prepare()
          start()
        }
        ringtonePlayer = player
      } catch (_: Exception) {
        val ringtone = RingtoneManager.getRingtone(context, ringtoneUri)
        if (ringtone != null) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ringtone.isLooping = true
          }
          ringtone.play()
          fallbackRingtone = ringtone
        }
      }
    } catch (_: Exception) {
    }
  }

  @Synchronized
  private fun playOutgoingRingbackInternal() {
    stopRingingInternal()
    try {
      val gen = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 72)
      ringbackToneGen = gen
      val runnable = object : Runnable {
        override fun run() {
          try {
            ringbackToneGen?.startTone(ToneGenerator.TONE_SUP_RINGTONE, 1200)
          } catch (_: Exception) {
          }
          ringHandler.postDelayed(this, 3200L)
        }
      }
      ringbackRunnable = runnable
      ringHandler.post(runnable)
    } catch (_: Exception) {
    }
  }

  private fun registerCommDeviceGuard(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    unregisterCommDeviceGuard(audioManager)
    try {
      val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
        if (isAudioCallSessionActive && !desiredSpeakerOn && device != null &&
          device.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        ) {
          ringHandler.postDelayed({
            if (isAudioCallSessionActive && !desiredSpeakerOn) {
              applySpeakerRoute(audioManager, false)
            }
          }, 80L)
        }
      }
      commDeviceListener = listener
      audioManager.addOnCommunicationDeviceChangedListener(context.mainExecutor, listener)
    } catch (_: Exception) {
    }
  }

  private fun unregisterCommDeviceGuard(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    try {
      commDeviceListener?.let { audioManager.removeOnCommunicationDeviceChangedListener(it) }
    } catch (_: Exception) {
    }
    commDeviceListener = null
  }

  private fun buildEndCallPcmSamples(sampleRate: Int = 16000): ShortArray {
    // Crisp two-tone descending hangup chime: 520 Hz (125ms) -> 50ms gap -> 390 Hz (165ms)
    val tone1Samples = (sampleRate * 0.125).toInt()
    val gapSamples = (sampleRate * 0.050).toInt()
    val tone2Samples = (sampleRate * 0.165).toInt()
    val fadeSamples = (sampleRate * 0.012).toInt()
    val out = ShortArray(tone1Samples + gapSamples + tone2Samples)

    fun writeTone(offset: Int, length: Int, freqHz: Double) {
      for (i in 0 until length) {
        val envIn = if (i < fadeSamples) i.toDouble() / fadeSamples else 1.0
        val envOut = if (i > length - fadeSamples) (length - i).toDouble() / fadeSamples else 1.0
        val env = min(envIn, envOut).coerceIn(0.0, 1.0)
        val sample = sin(2.0 * PI * freqHz * i / sampleRate) * env * 22000.0
        out[offset + i] = sample.toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
      }
    }

    writeTone(0, tone1Samples, 520.0)
    writeTone(tone1Samples + gapSamples, tone2Samples, 390.0)
    return out
  }

  private fun stopEndCallToneResources() {
    try {
      endToneCleanupRunnable?.let { ringHandler.removeCallbacks(it) }
    } catch (_: Exception) {
    }
    endToneCleanupRunnable = null
    try {
      endToneTrack?.apply {
        if (playState == AudioTrack.PLAYSTATE_PLAYING) stop()
        release()
      }
    } catch (_: Exception) {
    }
    endToneTrack = null
    try {
      endToneGen?.stopTone()
      endToneGen?.release()
    } catch (_: Exception) {
    }
    endToneGen = null
  }

  @Synchronized
  private fun playEndCallToneInternal() {
    stopEndCallToneResources()
    endToneActiveUntilMs = SystemClock.elapsedRealtime() + 450L

    val audioManager = try {
      context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    } catch (_: Exception) {
      null
    }

    val useCallSignallingUsage =
      isAudioCallSessionActive || audioManager?.mode == AudioManager.MODE_IN_COMMUNICATION
    val musicMuted = (audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 1) <= 0
    val usage = if (useCallSignallingUsage || musicMuted) {
      AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING
    } else {
      AudioAttributes.USAGE_MEDIA
    }

    try {
      val sampleRate = 16000
      val samples = buildEndCallPcmSamples(sampleRate)
      val attrs = AudioAttributes.Builder()
        .setUsage(usage)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()
      val format = AudioFormat.Builder()
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(sampleRate)
        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .build()
      val track = AudioTrack.Builder()
        .setAudioAttributes(attrs)
        .setAudioFormat(format)
        .setBufferSizeInBytes(samples.size * 2)
        .setTransferMode(AudioTrack.MODE_STATIC)
        .build()
      track.write(samples, 0, samples.size)
      track.setVolume(0.9f)
      track.play()
      endToneTrack = track

      val cleanup = Runnable {
        stopEndCallToneResources()
      }
      endToneCleanupRunnable = cleanup
      ringHandler.postDelayed(cleanup, 460L)
      return
    } catch (_: Exception) {
    }

    // Fallback to ToneGenerator if AudioTrack fails on a device
    try {
      val streamType = if (useCallSignallingUsage || musicMuted) {
        AudioManager.STREAM_VOICE_CALL
      } else {
        AudioManager.STREAM_MUSIC
      }
      val gen = ToneGenerator(streamType, 80)
      endToneGen = gen
      gen.startTone(ToneGenerator.TONE_PROP_PROMPT, 350)
      val cleanup = Runnable {
        stopEndCallToneResources()
      }
      endToneCleanupRunnable = cleanup
      ringHandler.postDelayed(cleanup, 440L)
    } catch (_: Exception) {
    }
  }

  private fun cancelPendingAudioReset() {
    try {
      pendingAudioResetRunnable?.let { ringHandler.removeCallbacks(it) }
    } catch (_: Exception) {
    }
    pendingAudioResetRunnable = null
  }

  private fun resetAudioRouteAndFocus() {
    cancelPendingAudioReset()
    if (isAudioCallSessionActive) return
    try {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      unregisterCommDeviceGuard(audioManager)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        audioManager.clearCommunicationDevice()
      }
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = false
      audioManager.mode = AudioManager.MODE_NORMAL

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
      } else if (legacyAudioFocusGranted) {
        @Suppress("DEPRECATION")
        audioManager.abandonAudioFocus(null)
        legacyAudioFocusGranted = false
      }
    } catch (_: Exception) {
    }
  }

  @Synchronized
  private fun stopRingingInternal() {
    try {
      ringbackRunnable?.let { ringHandler.removeCallbacks(it) }
    } catch (_: Exception) {
    }
    ringbackRunnable = null

    try {
      ringbackToneGen?.stopTone()
      ringbackToneGen?.release()
    } catch (_: Exception) {
    }
    ringbackToneGen = null

    try {
      ringtonePlayer?.apply {
        if (isPlaying) stop()
        release()
      }
    } catch (_: Exception) {
    }
    ringtonePlayer = null

    try {
      fallbackRingtone?.stop()
    } catch (_: Exception) {
    }
    fallbackRingtone = null
  }

  private fun cleanupCallAudio(immediate: Boolean = false) {
    isAudioCallSessionActive = false
    desiredSpeakerOn = false
    stopRingingInternal()
    releaseProximityLock()
    cancelPendingAudioReset()

    val remainingEndToneMs = if (immediate) 0L else endToneActiveUntilMs - SystemClock.elapsedRealtime()
    if (remainingEndToneMs > 20L) {
      val delayedReset = Runnable { resetAudioRouteAndFocus() }
      pendingAudioResetRunnable = delayedReset
      ringHandler.postDelayed(delayedReset, remainingEndToneMs + 40L)
    } else {
      resetAudioRouteAndFocus()
    }
  }
}
