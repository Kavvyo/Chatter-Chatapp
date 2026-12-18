package expo.modules.callaudio

import android.app.Activity
import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.media.PlaybackParams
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
import android.util.Base64
import android.util.Rational
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executor
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

class CallAudioModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private var proximityWakeLock: PowerManager.WakeLock? = null
  private var audioFocusRequest: AudioFocusRequest? = null
  private var legacyAudioFocusGranted = false
  private var ringtonePlayer: MediaPlayer? = null
  private var fallbackRingtone: Ringtone? = null
  private var ringbackToneGen: ToneGenerator? = null
  private var ringbackTrack: AudioTrack? = null
  private var reconnectTrack: AudioTrack? = null
  private var reconnectRunnable: Runnable? = null
  private var endToneGen: ToneGenerator? = null
  private var endToneTrack: AudioTrack? = null
  private var endToneCleanupRunnable: Runnable? = null
  private var pendingAudioResetRunnable: Runnable? = null
  private val ringHandler = Handler(Looper.getMainLooper())
  private var ringbackRunnable: Runnable? = null
  private var commDeviceListener: AudioManager.OnCommunicationDeviceChangedListener? = null
  private var proximityAudioDeviceCallback: AudioDeviceCallback? = null
  @Volatile
  private var desiredProximityEnabled: Boolean = false
  @Volatile
  private var desiredSpeakerOn: Boolean = false
  @Volatile
  private var isAudioCallSessionActive: Boolean = false
  @Volatile
  private var endToneActiveUntilMs: Long = 0L
  @Volatile
  private var pendingCredentialCallback: ((Boolean) -> Unit)? = null
  @Volatile
  private var activeBiometricCancelSignal: CancellationSignal? = null
  private var voiceAudioFocusRequest: AudioFocusRequest? = null
  private var legacyVoiceAudioFocusGranted = false
  private val voiceWakeLockGuard = Any()

  // Voice message recording & playback state
  private var voiceRecorder: MediaRecorder? = null
  private var voiceRecordFile: File? = null
  private var voiceRecordStartMs: Long = 0L
  private var voicePlayer: MediaPlayer? = null
  private var voicePlaybackUri: String? = null
  @Volatile
  private var voicePlaybackCompleted: Boolean = false
  @Volatile
  private var voicePlaybackSpeed: Float = 1.0f
  @Volatile
  private var voiceEarpieceActive: Boolean = false
  private var voiceProximitySensorManager: SensorManager? = null
  private var voiceProximityListener: SensorEventListener? = null
  private var voiceProximityWakeLock: PowerManager.WakeLock? = null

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
      // Never wipe AudioManager mode/communicationDevice while Pure Native Kotlin call owns audio!
      if (!isNativeCallEngineActive()) {
        cleanupCallAudio()
      }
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

    Function("playReconnectTone") {
      playReconnectToneInternal()
      return@Function true
    }

    Function("stopReconnectTone") {
      stopReconnectToneInternal()
      return@Function true
    }

    Function("performHaptic") { style: String ->
      try {
        val activity = appContext.currentActivity ?: return@Function false
        val view = activity.window?.decorView ?: return@Function false
        val constant = when (style) {
          "selection" -> android.view.HapticFeedbackConstants.CLOCK_TICK
          "medium" -> android.view.HapticFeedbackConstants.CONTEXT_CLICK
          "success" -> if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            android.view.HapticFeedbackConstants.CONFIRM
          } else {
            android.view.HapticFeedbackConstants.CONTEXT_CLICK
          }
          else -> android.view.HapticFeedbackConstants.KEYBOARD_TAP
        }
        view.post {
          try {
            view.performHapticFeedback(
              constant,
              android.view.HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING
            )
          } catch (_: Throwable) {}
        }
        true
      } catch (_: Throwable) {
        false
      }
    }

    Function("setNavigationBarAppearance") { navColorHex: String, isDark: Boolean ->
      try {
        val activity = appContext.currentActivity ?: return@Function false
        activity.runOnUiThread {
          try {
            val window = activity.window ?: return@runOnUiThread
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
              window.isNavigationBarContrastEnforced = false
            }
            if (Build.VERSION.SDK_INT < 35) {
              @Suppress("DEPRECATION")
              window.navigationBarColor = android.graphics.Color.parseColor(navColorHex)
            }
            val decor = window.decorView
            androidx.core.view.WindowInsetsControllerCompat(window, decor).isAppearanceLightNavigationBars = !isDark
          } catch (_: Throwable) {}
        }
        true
      } catch (_: Throwable) {
        false
      }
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
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.setRecentsScreenshotEnabled(!enabled)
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

    // ---- Voice Message Recording, Playback & Local Storage ----
    Function("startVoiceRecording") { messageId: String ->
      return@Function startVoiceRecordingInternal(messageId)
    }

    Function("getVoiceRecordingAmplitude") {
      return@Function getVoiceRecordingAmplitudeInternal()
    }

    Function("stopVoiceRecording") {
      return@Function stopVoiceRecordingInternal()
    }

    Function("cancelVoiceRecording") {
      return@Function cancelVoiceRecordingInternal()
    }

    Function("playVoiceFile") { uriOrId: String, startPositionMs: Int, speed: Double ->
      return@Function playVoiceFileInternal(uriOrId, startPositionMs, speed.toFloat())
    }

    Function("pauseVoicePlayback") {
      return@Function pauseVoicePlaybackInternal()
    }

    Function("resumeVoicePlayback") {
      return@Function resumeVoicePlaybackInternal()
    }

    Function("seekVoicePlayback") { positionMs: Int ->
      return@Function seekVoicePlaybackInternal(positionMs)
    }

    Function("setVoicePlaybackSpeed") { speed: Double ->
      return@Function setVoicePlaybackSpeedInternal(speed.toFloat())
    }

    Function("stopVoicePlayback") {
      stopVoicePlaybackInternal()
      return@Function true
    }

    Function("getVoicePlaybackStatus") {
      return@Function getVoicePlaybackStatusInternal()
    }

    Function("saveVoiceBase64") { messageId: String, dataBase64: String ->
      return@Function saveVoiceBase64Internal(messageId, dataBase64)
    }

    Function("readVoiceBase64") { uriOrId: String ->
      return@Function readVoiceBase64Internal(uriOrId)
    }

    Function("voiceFileExists") { uriOrId: String ->
      return@Function voiceFileExistsInternal(uriOrId)
    }

    Function("deleteVoiceFile") { uriOrId: String ->
      return@Function deleteVoiceFileInternal(uriOrId)
    }

    Function("clearAllVoiceFiles") {
      return@Function clearAllVoiceFilesInternal()
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == REQUEST_CODE_CONFIRM_CREDENTIAL) {
        val cb = pendingCredentialCallback
        pendingCredentialCallback = null
        cb?.invoke(payload.resultCode == Activity.RESULT_OK)
      }
    }

    OnDestroy {
      try { activeBiometricCancelSignal?.cancel() } catch (_: Throwable) {}
      activeBiometricCancelSignal = null
      pendingCredentialCallback = null
      cancelVoiceRecordingInternal()
      stopVoicePlaybackInternal()
      try {
        endToneCleanupRunnable?.let { ringHandler.removeCallbacks(it) }
        endToneTrack?.apply { if (playState == AudioTrack.PLAYSTATE_PLAYING) stop(); release() }
        endToneGen?.apply { stopTone(); release() }
      } catch (_: Throwable) {
      }
      endToneCleanupRunnable = null
      endToneTrack = null
      endToneGen = null
      cleanupCallAudio(immediate = true)
      ringHandler.removeCallbacksAndMessages(null)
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
        try { activeBiometricCancelSignal?.cancel() } catch (_: Throwable) {}
        val cancelSignal = CancellationSignal()
        activeBiometricCancelSignal = cancelSignal
        prompt.authenticate(
          cancelSignal,
          mainExecutor,
          object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) {
              if (activeBiometricCancelSignal === cancelSignal) activeBiometricCancelSignal = null
              resolveOnce(true)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
              if (activeBiometricCancelSignal === cancelSignal) activeBiometricCancelSignal = null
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
      context.getSharedPreferences("chatter_app_prefs", Context.MODE_PRIVATE)
        .edit()
        .putString("active_launcher_preset", presetId)
        .commit()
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
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun isNativeCallEngineActive(): Boolean {
    return try {
      val cls = Class.forName("com.kavindu.chatter.NativeLiveKitEngine")
      val inst = cls.getDeclaredField("INSTANCE").get(null)
      val m = cls.getMethod("isCallActive")
      (m.invoke(inst) as? Boolean) == true
    } catch (_: Throwable) {
      false
    }
  }

  private fun notifyAudioFocusChanged(hasFocus: Boolean) {
    try {
      val cls = Class.forName("com.kavindu.chatter.CallPushBridge")
      val m = cls.getMethod("onAudioFocusChanged", Context::class.java, Boolean::class.javaPrimitiveType)
      m.invoke(null, context.applicationContext, hasFocus)
    } catch (_: Throwable) {
    }
  }

  private val callAudioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    when (focusChange) {
      // Never hold a voice call on AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK (notification pings / system sounds)
      AudioManager.AUDIOFOCUS_LOSS,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
        notifyAudioFocusChanged(hasFocus = false)
      }
      AudioManager.AUDIOFOCUS_GAIN,
      AudioManager.AUDIOFOCUS_GAIN_TRANSIENT,
      AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK,
      AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE -> {
        notifyAudioFocusChanged(hasFocus = true)
      }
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
            .setOnAudioFocusChangeListener(callAudioFocusListener, ringHandler)
            .build()
        }
        audioFocusRequest?.let { audioManager.requestAudioFocus(it) }
      } else {
        @Suppress("DEPRECATION")
        val res = audioManager.requestAudioFocus(
          callAudioFocusListener,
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
          if (!ok) {
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = useSpeaker
          }
          ok
        } else {
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = useSpeaker
          true
        }
      } else {
        @Suppress("DEPRECATION")
        if (useSpeaker) {
          try {
            if (audioManager.isBluetoothScoOn) {
              audioManager.isBluetoothScoOn = false
              audioManager.stopBluetoothSco()
            }
          } catch (_: Exception) {
          }
          audioManager.isSpeakerphoneOn = true
        } else {
          audioManager.isSpeakerphoneOn = false
          try {
            val hasBtSco = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
              audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any {
                it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
              }
            if (hasBtSco && audioManager.isBluetoothScoAvailableOffCall) {
              audioManager.startBluetoothSco()
              audioManager.isBluetoothScoOn = true
            }
          } catch (_: Exception) {
          }
        }
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun isExternalHeadsetOrEarphone(device: AudioDeviceInfo): Boolean {
    return when (device.type) {
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
      AudioDeviceInfo.TYPE_USB_DEVICE -> true
      else -> {
        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
          device.type == AudioDeviceInfo.TYPE_USB_HEADSET) ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            device.type == AudioDeviceInfo.TYPE_HEARING_AID) ||
          (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            (device.type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
              device.type == AudioDeviceInfo.TYPE_BLE_SPEAKER))
      }
    }
  }

  private fun hasExternalAudioOutputConnected(audioManager: AudioManager): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        if (outputs.any { isExternalHeadsetOrEarphone(it) }) {
          return true
        }
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val comm = audioManager.communicationDevice
        if (comm != null && isExternalHeadsetOrEarphone(comm)) {
          return true
        }
      }
      @Suppress("DEPRECATION")
      audioManager.isWiredHeadsetOn || audioManager.isBluetoothScoOn || audioManager.isBluetoothA2dpOn
    } catch (_: Exception) {
      false
    }
  }

  private fun registerProximityAudioDeviceCallback() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    if (proximityAudioDeviceCallback != null) return
    try {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      val cb = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
          syncProximityLockForCurrentAudioRoute()
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
          syncProximityLockForCurrentAudioRoute()
        }
      }
      proximityAudioDeviceCallback = cb
      audioManager.registerAudioDeviceCallback(cb, ringHandler)
    } catch (_: Exception) {
    }
  }

  private fun unregisterProximityAudioDeviceCallback() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    val cb = proximityAudioDeviceCallback ?: return
    proximityAudioDeviceCallback = null
    try {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      audioManager.unregisterAudioDeviceCallback(cb)
    } catch (_: Exception) {
    }
  }

  private fun syncProximityLockForCurrentAudioRoute() {
    try {
      if (!desiredProximityEnabled) {
        releaseProximityLock()
        return
      }
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      // Never turn off screen via proximity sensor when wired, USB-C, or Bluetooth earphones are connected!
      if (hasExternalAudioOutputConnected(audioManager)) {
        releaseProximityLock()
        return
      }
      val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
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
    } catch (_: Exception) {
    }
  }

  private fun updateProximityLock(enabled: Boolean) {
    desiredProximityEnabled = enabled
    if (enabled) {
      registerProximityAudioDeviceCallback()
      syncProximityLockForCurrentAudioRoute()
    } else {
      unregisterProximityAudioDeviceCallback()
      releaseProximityLock()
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

  private fun buildRingbackPcmSamples(sampleRate: Int = 16000): ShortArray {
    // Soft dual-tone telephone ringback (440 Hz + 480 Hz, 1.0s burst) on SIGNALLING usage
    // so it never collides with WebRTC's STREAM_VOICE_CALL / USAGE_VOICE_COMMUNICATION track.
    val totalSamples = sampleRate // 1000ms
    val fadeSamples = (sampleRate * 0.025).toInt()
    val out = ShortArray(totalSamples)
    for (i in 0 until totalSamples) {
      val envIn = if (i < fadeSamples) i.toDouble() / fadeSamples else 1.0
      val envOut = if (i > totalSamples - fadeSamples) (totalSamples - i).toDouble() / fadeSamples else 1.0
      val env = min(envIn, envOut).coerceIn(0.0, 1.0)
      val wave = 0.5 * (sin(2.0 * PI * 440.0 * i / sampleRate) + sin(2.0 * PI * 480.0 * i / sampleRate))
      val sample = wave * env * 9500.0
      out[i] = sample.toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
    }
    return out
  }

  @Synchronized
  private fun playOutgoingRingbackInternal() {
    stopRingingInternal()
    try {
      val sampleRate = 16000
      val samples = buildRingbackPcmSamples(sampleRate)
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING)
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
      track.setVolume(0.75f)
      ringbackTrack = track

      val runnable = object : Runnable {
        override fun run() {
          try {
            val activeTrack = ringbackTrack ?: return
            if (activeTrack.playState == AudioTrack.PLAYSTATE_PLAYING) {
              activeTrack.stop()
            }
            activeTrack.reloadStaticData()
            activeTrack.play()
          } catch (_: Exception) {
          }
          ringHandler.postDelayed(this, 3200L)
        }
      }
      ringbackRunnable = runnable
      ringHandler.post(runnable)
      return
    } catch (_: Exception) {
      try {
        ringbackTrack?.release()
      } catch (_: Exception) {
      }
      ringbackTrack = null
    }

    // Fallback to ToneGenerator if static AudioTrack fails on a device
    try {
      val gen = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 65)
      ringbackToneGen = gen
      val runnable = object : Runnable {
        override fun run() {
          try {
            ringbackToneGen?.startTone(ToneGenerator.TONE_SUP_RINGTONE, 1000)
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

  private fun buildReconnectPcmSamples(sampleRate: Int = 16000): ShortArray {
    // Gentle WhatsApp-style reconnect cue: 620 Hz soft 85ms pulse with smooth envelope
    val totalSamples = (sampleRate * 0.085).toInt()
    val fadeSamples = (sampleRate * 0.018).toInt()
    val out = ShortArray(totalSamples)
    for (i in 0 until totalSamples) {
      val envIn = if (i < fadeSamples) i.toDouble() / fadeSamples else 1.0
      val envOut = if (i > totalSamples - fadeSamples) (totalSamples - i).toDouble() / fadeSamples else 1.0
      val env = min(envIn, envOut).coerceIn(0.0, 1.0)
      val sample = sin(2.0 * PI * 620.0 * i / sampleRate) * env * 6200.0
      out[i] = sample.toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
    }
    return out
  }

  @Synchronized
  private fun playReconnectToneInternal() {
    if (reconnectRunnable != null) return
    try {
      val sampleRate = 16000
      val samples = buildReconnectPcmSamples(sampleRate)
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING)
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
      track.setVolume(0.55f)
      reconnectTrack = track

      val runnable = object : Runnable {
        override fun run() {
          try {
            val activeTrack = reconnectTrack ?: return
            if (activeTrack.playState == AudioTrack.PLAYSTATE_PLAYING) {
              activeTrack.stop()
            }
            activeTrack.reloadStaticData()
            activeTrack.play()
          } catch (_: Exception) {
          }
          ringHandler.postDelayed(this, 3400L)
        }
      }
      reconnectRunnable = runnable
      ringHandler.postDelayed(runnable, 600L)
    } catch (_: Exception) {
      stopReconnectToneInternal()
    }
  }

  @Synchronized
  private fun stopReconnectToneInternal() {
    try {
      reconnectRunnable?.let { ringHandler.removeCallbacks(it) }
    } catch (_: Exception) {
    }
    reconnectRunnable = null
    try {
      reconnectTrack?.apply {
        if (playState == AudioTrack.PLAYSTATE_PLAYING) stop()
        release()
      }
    } catch (_: Exception) {
    }
    reconnectTrack = null
  }

  @Synchronized
  private fun stopRingingInternal() {
    stopReconnectToneInternal()
    try {
      ringbackRunnable?.let { ringHandler.removeCallbacks(it) }
    } catch (_: Exception) {
    }
    ringbackRunnable = null

    try {
      ringbackTrack?.apply {
        if (playState == AudioTrack.PLAYSTATE_PLAYING) stop()
        release()
      }
    } catch (_: Exception) {
    }
    ringbackTrack = null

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
    desiredProximityEnabled = false
    stopRingingInternal()
    unregisterProximityAudioDeviceCallback()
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

  // ---- Voice Message Helpers ----

  private fun sanitizeVoiceId(raw: String): String {
    val cleaned = raw.replace(Regex("[^a-zA-Z0-9._-]"), "_")
    return if (cleaned.isBlank()) "voice_${System.currentTimeMillis()}" else cleaned.take(96)
  }

  private fun getVoiceDir(): File {
    val dir = File(context.filesDir, "chatter_voice")
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  private fun resolveVoiceFile(uriOrId: String): File {
    val voiceDir = getVoiceDir().canonicalFile
    val trimmed = uriOrId.trim()
    val rawCandidate: File? = when {
      trimmed.startsWith("file://") -> Uri.parse(trimmed).path?.takeIf { it.isNotBlank() }?.let { File(it) }
      trimmed.startsWith("/") -> File(trimmed)
      else -> null
    }
    if (rawCandidate != null) {
      val canonical = try { rawCandidate.canonicalFile } catch (_: Throwable) { null }
      if (canonical != null && canonical.path.startsWith(voiceDir.path + File.separator)) {
        return canonical
      }
    }
    val safeName = sanitizeVoiceId(trimmed.substringAfterLast('/'))
    val fileName = if (safeName.endsWith(".m4a")) safeName else "$safeName.m4a"
    return File(voiceDir, fileName)
  }

  @Synchronized
  private fun startVoiceRecordingInternal(messageId: String): String {
    if (isAudioCallSessionActive || isNativeCallEngineActive()) return ""
    stopVoicePlaybackInternal()
    cancelVoiceRecordingInternal()

    val file = resolveVoiceFile(messageId)
    file.parentFile?.mkdirs()
    if (file.exists()) file.delete()

    var recorder: MediaRecorder? = null
    return try {
      recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        MediaRecorder(context)
      } else {
        @Suppress("DEPRECATION")
        MediaRecorder()
      }
      recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
      recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      recorder.setAudioChannels(1)
      recorder.setAudioSamplingRate(24000)
      recorder.setAudioEncodingBitRate(32000)
      recorder.setOutputFile(file.absolutePath)
      recorder.prepare()
      recorder.start()

      voiceRecorder = recorder
      voiceRecordFile = file
      voiceRecordStartMs = SystemClock.elapsedRealtime()
      Uri.fromFile(file).toString()
    } catch (_: Throwable) {
      try { recorder?.release() } catch (_: Throwable) {}
      try { file.delete() } catch (_: Throwable) {}
      voiceRecorder = null
      voiceRecordFile = null
      ""
    }
  }

  private fun getVoiceRecordingAmplitudeInternal(): Int {
    val rec = voiceRecorder ?: return 0
    return try {
      val amp = rec.maxAmplitude.coerceAtLeast(0)
      // Square-root curve keeps normal speech clearly visible in live waveform bars
      val normalized = sqrt(amp.toDouble() / 16000.0) * 100.0
      normalized.toInt().coerceIn(0, 100)
    } catch (_: Throwable) {
      0
    }
  }

  @Synchronized
  private fun stopVoiceRecordingInternal(): Map<String, Any> {
    val rec = voiceRecorder
    val file = voiceRecordFile
    val elapsedMs = if (voiceRecordStartMs > 0L) {
      (SystemClock.elapsedRealtime() - voiceRecordStartMs).coerceAtLeast(0L)
    } else {
      0L
    }

    voiceRecorder = null
    voiceRecordFile = null
    voiceRecordStartMs = 0L

    if (rec != null) {
      try {
        rec.stop()
      } catch (_: Throwable) {
      }
      try {
        rec.release()
      } catch (_: Throwable) {
      }
    }

    if (file == null || !file.exists() || file.length() <= 0L) {
      try {
        file?.delete()
      } catch (_: Throwable) {
      }
      return mapOf("uri" to "", "durationMs" to 0, "sizeBytes" to 0)
    }

    // Read accurate container duration from MediaPlayer metadata when available
    var accurateDuration = elapsedMs.toInt()
    var probe: MediaPlayer? = null
    try {
      probe = MediaPlayer().apply {
        setDataSource(file.absolutePath)
        prepare()
      }
      if (probe.duration > 0) {
        accurateDuration = probe.duration
      }
    } catch (_: Throwable) {
    } finally {
      try {
        probe?.release()
      } catch (_: Throwable) {
      }
    }

    return mapOf(
      "uri" to Uri.fromFile(file).toString(),
      "durationMs" to accurateDuration,
      "sizeBytes" to file.length().toInt()
    )
  }

  @Synchronized
  private fun cancelVoiceRecordingInternal(): Boolean {
    val rec = voiceRecorder
    val file = voiceRecordFile
    voiceRecorder = null
    voiceRecordFile = null
    voiceRecordStartMs = 0L

    if (rec != null) {
      try {
        rec.stop()
      } catch (_: Throwable) {
      }
      try {
        rec.release()
      } catch (_: Throwable) {
      }
    }
    if (file != null && file.exists()) {
      try {
        file.delete()
      } catch (_: Throwable) {
      }
    }
    return true
  }

  private fun startVoiceProximityMonitoring() {
    if (isAudioCallSessionActive || isNativeCallEngineActive()) return
    stopVoiceProximityMonitoring()
    try {
      val sm = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return
      val sensor = sm.getDefaultSensor(Sensor.TYPE_PROXIMITY) ?: return
      val listener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent) {
          val rawNear = event.values.isNotEmpty() && event.values[0] < sensor.maximumRange && event.values[0] < 5f
          val audioManager = try {
            context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
          } catch (_: Throwable) {
            null
          }
          val hasEarphones = audioManager != null && hasExternalAudioOutputConnected(audioManager)
          // Only switch voice playback to earpiece & turn off screen when NO wired/Bluetooth earphones are connected
          val near = rawNear && !hasEarphones
          if (near != voiceEarpieceActive) {
            voiceEarpieceActive = near
            applyVoicePlaybackAudioRoute(near)
          }
        }
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
      }
      sm.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_NORMAL)
      voiceProximitySensorManager = sm
      voiceProximityListener = listener
    } catch (_: Throwable) {
    }
  }

  private fun stopVoiceProximityMonitoring() {
    try {
      val listener = voiceProximityListener
      if (listener != null) {
        voiceProximitySensorManager?.unregisterListener(listener)
      }
    } catch (_: Throwable) {
    }
    voiceProximityListener = null
    voiceProximitySensorManager = null
    if (voiceEarpieceActive) {
      voiceEarpieceActive = false
      applyVoicePlaybackAudioRoute(false)
    } else {
      releaseVoiceProximityWakeLock()
    }
  }

  private fun releaseVoiceProximityWakeLock() {
    synchronized(voiceWakeLockGuard) {
      try {
        voiceProximityWakeLock?.let { wl ->
          if (wl.isHeld) {
            wl.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
          }
        }
      } catch (_: Throwable) {
        try {
          if (voiceProximityWakeLock?.isHeld == true) voiceProximityWakeLock?.release()
        } catch (_: Throwable) {
        }
      }
      voiceProximityWakeLock = null
    }
  }

  private fun requestVoiceAudioFocus() {
    if (isAudioCallSessionActive || isNativeCallEngineActive()) return
    try {
      val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        if (voiceAudioFocusRequest == null) {
          val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
          voiceAudioFocusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(attrs)
            .build()
        }
        voiceAudioFocusRequest?.let { am.requestAudioFocus(it) }
      } else {
        @Suppress("DEPRECATION")
        val res = am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
        legacyVoiceAudioFocusGranted = (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
      }
    } catch (_: Throwable) {
    }
  }

  private fun abandonVoiceAudioFocus() {
    try {
      val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        voiceAudioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
      } else if (legacyVoiceAudioFocusGranted) {
        @Suppress("DEPRECATION")
        am.abandonAudioFocus(null)
        legacyVoiceAudioFocusGranted = false
      }
    } catch (_: Throwable) {
    }
  }

  private fun applyVoicePlaybackAudioRoute(earpiece: Boolean) {
    if (isAudioCallSessionActive || isNativeCallEngineActive()) return
    try {
      val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      if (earpiece) {
        am.mode = AudioManager.MODE_IN_COMMUNICATION
        applySpeakerRoute(am, false)
        synchronized(voiceWakeLockGuard) {
          val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
          if (voiceProximityWakeLock == null && pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            voiceProximityWakeLock = pm.newWakeLock(
              PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK,
              "Chatter::VoiceMessageProximity"
            ).apply {
              setReferenceCounted(false)
            }
          }
          if (voiceProximityWakeLock?.isHeld == false) {
            voiceProximityWakeLock?.acquire(5 * 60 * 1000L)
          }
        }
      } else {
        releaseVoiceProximityWakeLock()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          am.clearCommunicationDevice()
        }
        @Suppress("DEPRECATION")
        am.isSpeakerphoneOn = false
        am.mode = AudioManager.MODE_NORMAL
      }
    } catch (_: Throwable) {
    }
  }

  @Synchronized
  private fun playVoiceFileInternal(uriOrId: String, startPositionMs: Int, speed: Float): Boolean {
    if (isAudioCallSessionActive || isNativeCallEngineActive()) return false
    stopVoicePlaybackInternal()
    val file = resolveVoiceFile(uriOrId)
    if (!file.exists() || file.length() <= 0L) return false

    val safeSpeed = speed.coerceIn(0.5f, 2.5f)
    voicePlaybackSpeed = safeSpeed
    voicePlaybackCompleted = false

    var player: MediaPlayer? = null
    return try {
      requestVoiceAudioFocus()
      player = MediaPlayer().apply {
        setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        )
        setDataSource(file.absolutePath)
        prepare()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          try {
            playbackParams = PlaybackParams().setSpeed(safeSpeed)
          } catch (_: Throwable) {
          }
        }
        if (startPositionMs > 0 && startPositionMs < duration) {
          seekTo(startPositionMs)
        }
        setOnCompletionListener {
          voicePlaybackCompleted = true
          stopVoiceProximityMonitoring()
          abandonVoiceAudioFocus()
        }
        setOnErrorListener { _, _, _ ->
          voicePlaybackCompleted = true
          stopVoicePlaybackInternal()
          true
        }
        start()
      }
      voicePlayer = player
      voicePlaybackUri = Uri.fromFile(file).toString()
      startVoiceProximityMonitoring()
      true
    } catch (_: Throwable) {
      try { player?.release() } catch (_: Throwable) {}
      stopVoicePlaybackInternal()
      false
    }
  }

  @Synchronized
  private fun pauseVoicePlaybackInternal(): Boolean {
    val player = voicePlayer ?: return false
    return try {
      if (player.isPlaying) {
        player.pause()
      }
      stopVoiceProximityMonitoring()
      true
    } catch (_: Throwable) {
      false
    }
  }

  @Synchronized
  private fun resumeVoicePlaybackInternal(): Boolean {
    val player = voicePlayer ?: return false
    return try {
      voicePlaybackCompleted = false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        try {
          player.playbackParams = PlaybackParams().setSpeed(voicePlaybackSpeed)
        } catch (_: Throwable) {
        }
      }
      if (!player.isPlaying) {
        player.start()
      }
      startVoiceProximityMonitoring()
      true
    } catch (_: Throwable) {
      false
    }
  }

  @Synchronized
  private fun seekVoicePlaybackInternal(positionMs: Int): Boolean {
    val player = voicePlayer ?: return false
    return try {
      val clamped = positionMs.coerceIn(0, player.duration.coerceAtLeast(0))
      player.seekTo(clamped)
      true
    } catch (_: Throwable) {
      false
    }
  }

  @Synchronized
  private fun setVoicePlaybackSpeedInternal(speed: Float): Boolean {
    val safeSpeed = speed.coerceIn(0.5f, 2.5f)
    voicePlaybackSpeed = safeSpeed
    val player = voicePlayer ?: return true
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val wasPlaying = player.isPlaying
        player.playbackParams = PlaybackParams().setSpeed(safeSpeed)
        if (!wasPlaying && player.isPlaying) {
          player.pause()
        }
      }
      true
    } catch (_: Throwable) {
      false
    }
  }

  @Synchronized
  private fun stopVoicePlaybackInternal() {
    val player = voicePlayer
    voicePlayer = null
    voicePlaybackUri = null
    if (player != null) {
      try {
        if (player.isPlaying) player.stop()
      } catch (_: Throwable) {
      }
      try {
        player.release()
      } catch (_: Throwable) {
      }
    }
    stopVoiceProximityMonitoring()
    abandonVoiceAudioFocus()
  }

  private fun getVoicePlaybackStatusInternal(): Map<String, Any> {
    val player = voicePlayer
    if (player == null) {
      return mapOf(
        "isPlaying" to false,
        "positionMs" to 0,
        "durationMs" to 0,
        "uri" to (voicePlaybackUri ?: ""),
        "completed" to voicePlaybackCompleted
      )
    }
    return try {
      val playing = player.isPlaying
      val pos = player.currentPosition.coerceAtLeast(0)
      val dur = player.duration.coerceAtLeast(0)
      mapOf(
        "isPlaying" to playing,
        "positionMs" to pos,
        "durationMs" to dur,
        "uri" to (voicePlaybackUri ?: ""),
        "completed" to voicePlaybackCompleted
      )
    } catch (_: Throwable) {
      mapOf(
        "isPlaying" to false,
        "positionMs" to 0,
        "durationMs" to 0,
        "uri" to (voicePlaybackUri ?: ""),
        "completed" to voicePlaybackCompleted
      )
    }
  }

  private fun saveVoiceBase64Internal(messageId: String, dataBase64: String): String {
    if (messageId.isBlank() || dataBase64.isBlank()) return ""
    return try {
      val cleaned = if (dataBase64.contains(",")) dataBase64.substringAfterLast(",") else dataBase64
      val bytes = Base64.decode(cleaned, Base64.DEFAULT)
      if (bytes.isEmpty()) return ""
      val file = resolveVoiceFile(messageId)
      file.parentFile?.mkdirs()
      FileOutputStream(file).use { it.write(bytes) }
      Uri.fromFile(file).toString()
    } catch (_: Throwable) {
      ""
    }
  }

  private fun readVoiceBase64Internal(uriOrId: String): String {
    val file = resolveVoiceFile(uriOrId)
    if (!file.exists() || file.length() <= 0L) return ""
    return try {
      Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
    } catch (_: Throwable) {
      ""
    }
  }

  private fun voiceFileExistsInternal(uriOrId: String): Boolean {
    if (uriOrId.isBlank()) return false
    return try {
      val file = resolveVoiceFile(uriOrId)
      file.exists() && file.length() > 0L
    } catch (_: Throwable) {
      false
    }
  }

  private fun deleteVoiceFileInternal(uriOrId: String): Boolean {
    if (uriOrId.isBlank()) return false
    return try {
      val file = resolveVoiceFile(uriOrId)
      val targetUri = Uri.fromFile(file).toString()
      if (voicePlaybackUri == targetUri) {
        stopVoicePlaybackInternal()
      }
      if (file.exists()) file.delete() else true
    } catch (_: Throwable) {
      false
    }
  }

  private fun clearAllVoiceFilesInternal(): Boolean {
    cancelVoiceRecordingInternal()
    stopVoicePlaybackInternal()
    return try {
      val dir = getVoiceDir()
      dir.listFiles()?.forEach { child ->
        try {
          child.delete()
        } catch (_: Throwable) {
        }
      }
      true
    } catch (_: Throwable) {
      false
    }
  }
}
