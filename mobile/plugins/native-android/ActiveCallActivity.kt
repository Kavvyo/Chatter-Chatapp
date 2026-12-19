package com.kavindu.chatter

import android.Manifest
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.Activity
import android.app.KeyguardManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.text.TextUtils
import android.util.Rational
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.graphics.PathParser
import com.facebook.proguard.annotations.DoNotStrip
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.track.VideoTrack
import livekit.org.webrtc.RendererCommon
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import kotlin.math.abs

/**
 * Pure Native Android Active Call Screen (Tier 3 Option A1).
 *
 * Matches Chatter's Obsidian Liquid Glass design system (`ActiveCallView.tsx` + `CallFullScreenBackdrop.tsx`):
 * - Deep neutral obsidian canvas (#090A0D / #0B0D12) with full-bleed portrait backdrop & subtle vignette
 * - Frosted Liquid Glass top status capsule (SignalBars + tabular timer) + bold participant header
 * - Floating top-left Minimize and top-right Flip Camera glass circles (never overcrowding bottom bar!)
 * - Voice calls: 3x2 Frosted Obsidian Liquid Glass console (Speaker, Video, Mute / Chat, End, Flip)
 * - Video calls: Sleek 4-button Frosted Liquid Glass pill (Video, Speaker, Mute, End) that fits every screen
 * - Draggable 4-corner rounded self-view PiP tile (tap to swap) + native Android System PiP
 * - Crisp Lucide-matched vector glyphs with razor-thin glass specular hairlines & spring press feedback
 */
@DoNotStrip
class ActiveCallActivity : Activity(), NativeLiveKitEngine.Listener {

  companion object {
    private const val REQ_CALL_PERMISSIONS = 4401
    private const val REQ_CAMERA_PERMISSION = 4402

    private val COLOR_OBSIDIAN_BG = Color.parseColor("#0B0D12")
    private val COLOR_GLASS_CONSOLE = Color.argb(194, 16, 19, 25)    // rgba(16, 19, 25, 0.76)
    private val COLOR_GLASS_PILL = Color.argb(160, 16, 19, 25)       // rgba(16, 19, 25, 0.63)
    private val COLOR_GLASS_RIM = Color.argb(36, 255, 255, 255)      // rgba(255, 255, 255, 0.14)
    private val COLOR_GLASS_RIM_SOFT = Color.argb(28, 255, 255, 255) // rgba(255, 255, 255, 0.11)
    private val COLOR_BTN_IDLE = Color.argb(38, 255, 255, 255)       // rgba(255, 255, 255, 0.15)
    private val COLOR_BTN_DISABLED = Color.argb(18, 255, 255, 255)   // rgba(255, 255, 255, 0.07)
    private val COLOR_BTN_RIM_DISABLED = Color.argb(15, 255, 255, 255)
    private val COLOR_ACTIVE_INK = Color.parseColor("#0B0D12")
    private val COLOR_END_RED = Color.parseColor("#FF3B30")
    private val COLOR_END_RIM = Color.argb(56, 255, 255, 255)
  }

  private val uiHandler = Handler(Looper.getMainLooper())
  private var snapshot: NativeCallSnapshot = NativeLiveKitEngine.getSnapshot()
  private var localVideoTrack: VideoTrack? = null
  private var remoteVideoTrack: VideoTrack? = null

  private var isSwapped: Boolean = false
  private var controlsVisible: Boolean = true
  private var isInPipMode: Boolean = false
  private var uiBuilt: Boolean = false
  private var returningToMainApp: Boolean = false
  private var currentPaletteKey: String = ""
  private var proximityWakeLock: PowerManager.WakeLock? = null
  private var audioDeviceCallback: AudioDeviceCallback? = null
  private var lastBarsShown: Boolean = true

  // Root & backdrop views
  private lateinit var rootLayout: FrameLayout
  private lateinit var ambientBackdrop: AmbientCallBackdropView
  private lateinit var videoTopScrim: View
  private lateinit var videoBottomScrim: View

  // LiveKit native TextureView video renderers
  private lateinit var primaryRenderer: TextureViewRenderer
  private lateinit var pipContainer: FrameLayout
  private lateinit var pipRenderer: TextureViewRenderer
  private var primaryRendererRoomId = 0
  private var pipRendererRoomId = 0
  private var boundPrimaryTrack: VideoTrack? = null
  private var boundPipTrack: VideoTrack? = null

  // Top chrome (corner utilities + centered Liquid Glass header)
  private lateinit var topOverlay: FrameLayout
  private lateinit var topCornerRow: FrameLayout
  private lateinit var minimizeBtn: FrameLayout
  private lateinit var topFlipBtn: FrameLayout
  private lateinit var centerHeader: LinearLayout
  private lateinit var signalBarsView: SignalQualityBarsView
  private lateinit var statusText: TextView
  private lateinit var nameText: TextView
  private lateinit var badgePill: TextView
  private lateinit var avatarRingContainer: FrameLayout
  private lateinit var avatarInitialText: TextView
  private lateinit var avatarPhotoView: ImageView
  private var loadedSmallAvatarUrl: String = ""

  // Compact System PiP overlay
  private lateinit var pipCompactOverlay: LinearLayout
  private lateinit var pipCompactName: TextView
  private lateinit var pipCompactTimer: TextView

  // Bottom controls: 3x2 Voice Console vs 4-button Video Pill
  private lateinit var bottomBarWrapper: FrameLayout
  private lateinit var voiceConsoleBox: LinearLayout
  private lateinit var voiceSpeakerBtn: FrameLayout
  private lateinit var voiceSpeakerIcon: ControlIconView
  private lateinit var voiceVideoBtn: FrameLayout
  private lateinit var voiceVideoIcon: ControlIconView
  private lateinit var voiceMicBtn: FrameLayout
  private lateinit var voiceMicIcon: ControlIconView
  private lateinit var voiceMicLabel: TextView
  private lateinit var voiceEndBtn: FrameLayout

  private lateinit var videoPillDock: LinearLayout
  private lateinit var videoCamBtn: FrameLayout
  private lateinit var videoCamIcon: ControlIconView
  private lateinit var videoSpeakerBtn: FrameLayout
  private lateinit var videoSpeakerIcon: ControlIconView
  private lateinit var videoMicBtn: FrameLayout
  private lateinit var videoMicIcon: ControlIconView
  private lateinit var videoEndBtn: FrameLayout

  private var topInsetPx = 0
  private var bottomInsetPx = 0
  private var pipInitializedPos = false
  private var isPipEnlarged = false
  private var pipCornerIsTop = false
  private var pipCornerIsLeft = false
  private var pipCornerRadiusDp = 16f
  private var pipSizeAnimator: ValueAnimator? = null

  private val shrinkPipRunnable = Runnable {
    setPipEnlarged(false, animate = true)
  }

  private val durationTicker = object : Runnable {
    override fun run() {
      updateStatusAndTimerText()
      if (snapshot.active && snapshot.status == "connected" && snapshot.connectedAtMs > 0L) {
        uiHandler.postDelayed(this, 1000L)
      }
    }
  }

  private val autoHideControlsRunnable = Runnable {
    if (shouldAllowAutoHideControls() && controlsVisible && !isInPipMode) {
      setControlsVisible(false)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.parseColor("#0B0F17")))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, 0, 0)
      overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
    } else {
      @Suppress("DEPRECATION")
      overridePendingTransition(0, 0)
    }

    handleDirectAcceptIntent(intent)
    snapshot = NativeLiveKitEngine.getSnapshot()
    if (!snapshot.active) {
      finishAndRemoveTaskSafely()
      return
    }

    // Bind hardware Volume Up/Down keys directly to the active voice call stream (not Media volume!)
    volumeControlStream = AudioManager.STREAM_VOICE_CALL

    applyWindowFlags()
    buildUi()
    uiBuilt = true
    NativeLiveKitEngine.attachActivity(this)
    NativeLiveKitEngine.addListener(this)
    ensureRequiredPermissions()
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    if (intent != null) setIntent(intent)
    handleDirectAcceptIntent(intent)
    snapshot = NativeLiveKitEngine.getSnapshot()
    if (!snapshot.active) {
      finishAndRemoveTaskSafely()
    } else if (uiBuilt) {
      renderState()
    }
  }

  private fun handleDirectAcceptIntent(src: Intent?) {
    if (src == null) return
    val action = src.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION)?.trim().orEmpty()
    if (action != "accept") return
    src.removeExtra(CallPushBridge.EXTRA_CALL_ACTION)

    val callerId = src.getStringExtra(CallPushBridge.EXTRA_CALLER_ID)?.trim().orEmpty()
    val callId = src.getStringExtra(CallPushBridge.EXTRA_CALL_ID)?.trim().orEmpty()
    if (callerId.isEmpty() || callId.isEmpty()) return

    val payload = NativeCallActionPayload(
      action = "accept",
      callerId = callerId,
      callerName = src.getStringExtra(CallPushBridge.EXTRA_CALLER_NAME)?.trim().orEmpty()
        .ifEmpty { "Incoming Caller" },
      callerAvatar = src.getStringExtra(CallPushBridge.EXTRA_CALLER_AVATAR)?.trim().orEmpty(),
      callType = src.getStringExtra(CallPushBridge.EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" },
      callId = callId,
      token = src.getStringExtra(CallPushBridge.EXTRA_CALL_TOKEN)?.trim().orEmpty(),
      livekitUrl = src.getStringExtra(CallPushBridge.EXTRA_CALL_URL)?.trim().orEmpty(),
      sentAtMs = src.getLongExtra(CallPushBridge.EXTRA_CALL_SENT_AT, 0L),
      callerScreenshotPrivacy = src.getBooleanExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, true),
      signalToken = src.getStringExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN)?.trim().orEmpty(),
    )
    // ActiveCallActivity is ALREADY launching/foreground here -> pass launchActivity = false
    // to prevent redundant startActivity -> onNewIntent double-render churn!
    NativeLiveKitEngine.acceptIncomingCall(applicationContext, payload, launchActivity = false)
  }

  override fun onStart() {
    super.onStart()
    val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
    if (km?.isKeyguardLocked != true) {
      NativeLiveKitEngine.setCameraAutoPaused(false)
    }
  }

  override fun onResume() {
    super.onResume()
    returningToMainApp = false
    if (!uiBuilt) {
      finishAndRemoveTaskSafely()
      return
    }
    NativeLiveKitEngine.attachActivity(this)
    if (!NativeLiveKitEngine.isCallActive()) {
      finishAndRemoveTaskSafely()
      return
    }
    val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
    if (km?.isKeyguardLocked == true) {
      NativeLiveKitEngine.setCameraAutoPaused(true)
    } else {
      NativeLiveKitEngine.onActivityResumed(this)
    }
    window?.decorView?.post {
      CallPushBridge.dismissIncomingActivityOnly()
    }
    CallPushBridge.tryResumeFromExternalHoldOnForeground(this)
    refreshPipParams()
    updateStatusAndTimerText()
    registerAudioDeviceCallback()
    syncProximityWakeLock()
    if (::ambientBackdrop.isInitialized) {
      ambientBackdrop.setAnimationPaused(primaryRenderer.visibility == View.VISIBLE || isInPipMode)
    }
  }

  override fun onPause() {
    if (::ambientBackdrop.isInitialized) {
      ambientBackdrop.setAnimationPaused(true)
    }
    unregisterAudioDeviceCallback()
    releaseProximityWakeLock()
    super.onPause()
  }

  override fun onStop() {
    uiHandler.removeCallbacks(durationTicker)
    uiHandler.removeCallbacks(autoHideControlsRunnable)
    uiHandler.removeCallbacks(shrinkPipRunnable)
    if (!isInPipMode && !isChangingConfigurations && snapshot.active) {
      NativeLiveKitEngine.setCameraAutoPaused(true)
    }
    super.onStop()
  }

  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (returningToMainApp) return
    // On Android 12+ (API 31+), setAutoEnterEnabled(true) already handles system PiP entry cleanly
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return
    if (snapshot.active && isVideoCallActive() && !isFinishing && !isDestroyed) {
      enterNativePip()
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    if (snapshot.active) {
      returnToLastAppScreen()
    } else {
      finishAndRemoveTaskSafely()
    }
  }

  private fun returnToLastAppScreen() {
    returningToMainApp = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      // Temporarily disable auto-enter PiP so switching back to chat doesn't pop a System PiP over chat
      try {
        buildPipParams(forceAutoEnterDisabled = true)?.let { setPictureInPictureParams(it) }
      } catch (_: Throwable) {
      }
    }
    try {
      val intent = Intent(this, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
            Intent.FLAG_ACTIVITY_SINGLE_TOP
        )
      }
      startActivity(intent)
      @Suppress("DEPRECATION")
      overridePendingTransition(0, 0)
    } catch (_: Throwable) {
      try {
        moveTaskToBack(true)
      } catch (_: Throwable) {
      }
    }
  }

  override fun onPictureInPictureModeChanged(
    isInPictureInPictureMode: Boolean,
    newConfig: Configuration,
  ) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    isInPipMode = isInPictureInPictureMode
    if (isInPipMode && isPipEnlarged) {
      uiHandler.removeCallbacks(shrinkPipRunnable)
      isPipEnlarged = false
    }
    renderState()
    if (::rootLayout.isInitialized) {
      rootLayout.post { layoutPipForCurrentMode(animate = false) }
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == REQ_CALL_PERMISSIONS) {
      NativeLiveKitEngine.onPermissionsGranted(this)
    } else if (requestCode == REQ_CAMERA_PERMISSION) {
      val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
        PackageManager.PERMISSION_GRANTED
      if (granted && snapshot.isCameraOff) {
        NativeLiveKitEngine.toggleCamera()
      }
    }
  }

  override fun onDestroy() {
    releaseProximityWakeLock()
    pipSizeAnimator?.cancel()
    pipSizeAnimator = null
    uiHandler.removeCallbacks(durationTicker)
    uiHandler.removeCallbacks(autoHideControlsRunnable)
    uiHandler.removeCallbacks(shrinkPipRunnable)
    NativeLiveKitEngine.removeListener(this)
    NativeLiveKitEngine.clearActivity(this)
    detachAndReleaseRenderers()
    super.onDestroy()
  }

  /**
   * Synchronously detaches any bound VideoTracks and releases both TextureViewRenderers
   * BEFORE NativeLiveKitEngine disposes the Room (EglBase + PeerConnectionFactory).
   * Safe to call multiple times (idempotent).
   */
  fun detachAndReleaseRenderers() {
    if (!this::primaryRenderer.isInitialized) return
    detachAllRenderers()
    if (primaryRendererRoomId != 0) {
      primaryRendererRoomId = 0
      try {
        primaryRenderer.release()
      } catch (_: Throwable) {
      }
    }
    if (this::pipRenderer.isInitialized && pipRendererRoomId != 0) {
      pipRendererRoomId = 0
      try {
        pipRenderer.release()
      } catch (_: Throwable) {
      }
    }
    primaryRenderer.visibility = View.INVISIBLE
    if (this::pipContainer.isInitialized) {
      pipContainer.visibility = View.GONE
    }
  }

  fun detachTrackIfBound(track: VideoTrack) {
    if (!this::primaryRenderer.isInitialized) return
    if (boundPrimaryTrack === track) {
      try {
        boundPrimaryTrack?.removeRenderer(primaryRenderer)
      } catch (_: Throwable) {
      }
      if (primaryRendererRoomId != 0) {
        try {
          primaryRenderer.clearImage()
        } catch (_: Throwable) {
        }
      }
      boundPrimaryTrack = null
      if (localVideoTrack === track) localVideoTrack = null
      if (remoteVideoTrack === track) remoteVideoTrack = null
      primaryRenderer.visibility = View.INVISIBLE
    }
    if (this::pipRenderer.isInitialized && boundPipTrack === track) {
      try {
        boundPipTrack?.removeRenderer(pipRenderer)
      } catch (_: Throwable) {
      }
      if (pipRendererRoomId != 0) {
        try {
          pipRenderer.clearImage()
        } catch (_: Throwable) {
        }
      }
      boundPipTrack = null
      if (localVideoTrack === track) localVideoTrack = null
      if (remoteVideoTrack === track) remoteVideoTrack = null
      if (this::pipContainer.isInitialized) {
        pipContainer.visibility = View.GONE
      }
    }
  }

  fun finishAndRemoveTaskSafely() {
    try {
      if (isTaskRoot && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        finishAndRemoveTask()
      } else {
        finish()
      }
      @Suppress("DEPRECATION")
      overridePendingTransition(0, 0)
    } catch (_: Throwable) {
      try {
        finish()
      } catch (_: Throwable) {
      }
    }
  }

  override fun onStateChanged(snapshot: NativeCallSnapshot) {
    this.snapshot = snapshot
    if (!snapshot.active) {
      finishAndRemoveTaskSafely()
      return
    }
    if (!uiBuilt) return
    renderState()
    refreshPipParams()
  }

  override fun onTracksChanged(localVideo: VideoTrack?, remoteVideo: VideoTrack?) {
    this.localVideoTrack = localVideo
    this.remoteVideoTrack = remoteVideo
    if (!uiBuilt || !snapshot.active || isFinishing || isDestroyed) return
    bindVideoRenderers()
    renderState()
  }

  private fun applyWindowFlags() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    }
    @Suppress("DEPRECATION")
    window.addFlags(
      WindowManager.LayoutParams.FLAG_ALLOW_LOCK_WHILE_SCREEN_ON or
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
        WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
    )
    @Suppress("DEPRECATION")
    window.decorView.systemUiVisibility = (
      View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
    )
    window.statusBarColor = Color.TRANSPARENT
    window.navigationBarColor = Color.TRANSPARENT
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
    window.setFlags(
      WindowManager.LayoutParams.FLAG_SECURE,
      WindowManager.LayoutParams.FLAG_SECURE
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      setRecentsScreenshotEnabled(false)
    }
  }

  private fun ensureRequiredPermissions() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
      NativeLiveKitEngine.onPermissionsGranted(this)
      return
    }
    val needed = ArrayList<String>()
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      needed.add(Manifest.permission.RECORD_AUDIO)
    }
    if (
      snapshot.callType == "video" &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
    ) {
      needed.add(Manifest.permission.CAMERA)
    }
    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
    ) {
      needed.add(Manifest.permission.BLUETOOTH_CONNECT)
    }
    if (needed.isEmpty()) {
      NativeLiveKitEngine.onPermissionsGranted(this)
    } else {
      requestPermissions(needed.toTypedArray(), REQ_CALL_PERMISSIONS)
    }
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

  private fun dpF(value: Float): Float =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, resources.displayMetrics)

  private fun hairlinePx(): Int = maxOf(1, dpF(0.75f).toInt())

  private fun makeGlassDrawable(
    fillColor: Int,
    cornerRadiusDp: Float = 999f,
    strokeColor: Int = COLOR_GLASS_RIM,
    oval: Boolean = false,
  ): GradientDrawable {
    return GradientDrawable().apply {
      if (oval) {
        shape = GradientDrawable.OVAL
      } else {
        cornerRadius = dpF(cornerRadiusDp)
      }
      setColor(fillColor)
      setStroke(hairlinePx(), strokeColor)
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun attachSpringPress(view: View, scaleTo: Float = 0.91f) {
    view.setOnTouchListener { v, event ->
      if (!v.isEnabled) return@setOnTouchListener false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          v.animate().cancel()
          v.animate().scaleX(scaleTo).scaleY(scaleTo).setDuration(90L).start()
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          v.animate().cancel()
          v.animate().scaleX(1f).scaleY(1f).setDuration(140L).start()
        }
      }
      false
    }
  }

  private fun onCameraButtonClicked() {
    if (snapshot.isCameraOff && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
    ) {
      requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA_PERMISSION)
    } else {
      NativeLiveKitEngine.toggleCamera()
    }
    resetAutoHideTimer()
  }

  private fun buildUi() {
    val screenWidthPx = resources.displayMetrics.widthPixels

    rootLayout = FrameLayout(this).apply {
      setBackgroundColor(COLOR_OBSIDIAN_BG)
    }

    // 1. Living profile-derived ambient mesh gradient backdrop (Style A — pure typographic luxury)
    ambientBackdrop = AmbientCallBackdropView(this)
    val initialLookup = CallPaletteCache.getCachedPalette(this, snapshot.peerId, snapshot.peerName, snapshot.peerAvatar)
    ambientBackdrop.setPalette(initialLookup.colors, animate = false)
    rootLayout.addView(
      ambientBackdrop,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    // 2. Full-screen primary video renderer (keep INVISIBLE when idle so SurfaceTexture stays
    //    laid out at full viewport size and ready for the very first decoded video frame)
    primaryRenderer = TextureViewRenderer(this).apply {
      visibility = View.INVISIBLE
      setOnClickListener {
        if (isPipEnlarged) {
          setPipEnlarged(false, animate = true)
          return@setOnClickListener
        }
        if (shouldAllowAutoHideControls()) {
          setControlsVisible(!controlsVisible)
        }
      }
    }
    rootLayout.addView(
      primaryRenderer,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    // Re-layout self-video PiP cleanly whenever window resizes (e.g. entering/exiting System PiP)
    rootLayout.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
      if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) {
        if (pipInitializedPos || isInPipMode) {
          rootLayout.post { layoutPipForCurrentMode(animate = false) }
        }
      }
    }

    // Subtle top & bottom gradient scrims over live video so glass pills stay crisp over bright scenes
    videoTopScrim = View(this).apply {
      visibility = View.GONE
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(Color.argb(150, 9, 10, 13), Color.TRANSPARENT)
      )
    }
    rootLayout.addView(
      videoTopScrim,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, dp(190), Gravity.TOP)
    )

    videoBottomScrim = View(this).apply {
      visibility = View.GONE
      background = GradientDrawable(
        GradientDrawable.Orientation.BOTTOM_TOP,
        intArrayOf(Color.argb(165, 9, 10, 13), Color.TRANSPARENT)
      )
    }
    rootLayout.addView(
      videoBottomScrim,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, dp(180), Gravity.BOTTOM)
    )

    // 3. Draggable 4-corner rounded PiP self-preview / swapped peer tile (WhatsApp-style compact size)
    pipContainer = FrameLayout(this).apply {
      visibility = View.GONE
      background = makeGlassDrawable(
        fillColor = Color.parseColor("#12151C"),
        cornerRadiusDp = pipCornerRadiusDp,
        strokeColor = Color.argb(62, 255, 255, 255),
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(10f)
        outlineProvider = object : ViewOutlineProvider() {
          override fun getOutline(view: View, outline: Outline) {
            outline.setRoundRect(0, 0, view.width, view.height, dpF(pipCornerRadiusDp))
          }
        }
        clipToOutline = true
      }
    }
    pipRenderer = TextureViewRenderer(this)
    pipContainer.addView(
      pipRenderer,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )
    attachPipDragAndSwap(pipContainer)
    rootLayout.addView(pipContainer, FrameLayout.LayoutParams(dp(88), dp(124)))

    // 4. Top overlay: Corner utility buttons (Minimize left, Flip Camera right) + Liquid Glass header
    topOverlay = FrameLayout(this)

    topCornerRow = FrameLayout(this)
    minimizeBtn = FrameLayout(this).apply {
      background = makeGlassDrawable(
        fillColor = COLOR_GLASS_PILL,
        strokeColor = Color.argb(42, 255, 255, 255),
        oval = true,
      )
      isClickable = true
      isFocusable = true
      setOnClickListener {
        it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        returnToLastAppScreen()
      }
    }
    attachSpringPress(minimizeBtn, 0.90f)
    minimizeBtn.addView(
      ControlIconView(this, ControlIconView.Kind.MINIMIZE, Color.WHITE),
      FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER),
    )
    topCornerRow.addView(
      minimizeBtn,
      FrameLayout.LayoutParams(dp(42), dp(42), Gravity.TOP or Gravity.START),
    )

    topFlipBtn = FrameLayout(this).apply {
      background = makeGlassDrawable(
        fillColor = COLOR_GLASS_PILL,
        strokeColor = Color.argb(42, 255, 255, 255),
        oval = true,
      )
      isClickable = true
      isFocusable = true
      visibility = View.GONE
      setOnClickListener {
        it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        NativeLiveKitEngine.switchCamera()
        resetAutoHideTimer()
      }
    }
    attachSpringPress(topFlipBtn, 0.90f)
    topFlipBtn.addView(
      ControlIconView(this, ControlIconView.Kind.FLIP_CAMERA, Color.WHITE),
      FrameLayout.LayoutParams(dp(19), dp(19), Gravity.CENTER),
    )
    topCornerRow.addView(
      topFlipBtn,
      FrameLayout.LayoutParams(dp(42), dp(42), Gravity.TOP or Gravity.END),
    )

    topOverlay.addView(
      topCornerRow,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP,
      ).apply {
        leftMargin = dp(16)
        rightMargin = dp(16)
        topMargin = dp(10)
      }
    )

    // Centered Liquid Glass Status Capsule + Participant Name + Contextual Badge (matches CallFullScreenBackdrop.tsx)
    centerHeader = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }

    val statusGlassPill = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(dp(13), dp(6), dp(13), dp(6))
      background = makeGlassDrawable(
        fillColor = COLOR_GLASS_PILL,
        cornerRadiusDp = 999f,
        strokeColor = Color.argb(42, 255, 255, 255),
      )
    }
    signalBarsView = SignalQualityBarsView(this)
    statusText = TextView(this).apply {
      text = "Connecting..."
      setTextColor(Color.argb(236, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      letterSpacing = 0.01f
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        fontFeatureSettings = "tnum"
      }
    }
    statusGlassPill.addView(
      signalBarsView,
      LinearLayout.LayoutParams(dp(14), dp(11)).apply { marginEnd = dp(8) }
    )
    statusGlassPill.addView(
      statusText,
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    )
    centerHeader.addView(
      statusGlassPill,
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    )

    nameText = TextView(this).apply {
      text = snapshot.peerName
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
      typeface = Typeface.create("sans-serif", Typeface.BOLD)
      letterSpacing = -0.02f
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(8f), 0f, dpF(2f), Color.argb(120, 0, 0, 0))
    }
    centerHeader.addView(
      nameText,
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(10)
      }
    )

    badgePill = TextView(this).apply {
      text = "Microphone muted"
      setTextColor(Color.parseColor("#FECACA"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      setPadding(dp(12), dp(4), dp(12), dp(4))
      background = makeGlassDrawable(
        fillColor = Color.argb(74, 239, 68, 68),
        cornerRadiusDp = 999f,
        strokeColor = Color.argb(90, 248, 113, 113),
      )
      visibility = View.GONE
    }
    centerHeader.addView(
      badgePill,
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(10)
      }
    )

    // Small circular participant avatar — clean borderless circle (hidden when live video is active)
    val avatarSizePx = dp(84)
    avatarRingContainer = FrameLayout(this).apply {
      setBackgroundColor(Color.argb(140, 24, 28, 38))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        outlineProvider = object : ViewOutlineProvider() {
          override fun getOutline(view: View, outline: Outline) {
            outline.setOval(0, 0, view.width, view.height)
          }
        }
        clipToOutline = true
        elevation = dpF(6f)
      }
    }
    avatarInitialText = TextView(this).apply {
      text = snapshot.peerName.trim().take(1).uppercase().ifEmpty { "?" }
      setTextColor(Color.argb(230, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.CENTER
    }
    avatarPhotoView = ImageView(this).apply {
      scaleType = ImageView.ScaleType.CENTER_CROP
      alpha = 0f
    }
    avatarRingContainer.addView(
      avatarInitialText,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )
    avatarRingContainer.addView(
      avatarPhotoView,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )
    centerHeader.addView(
      avatarRingContainer,
      LinearLayout.LayoutParams(avatarSizePx, avatarSizePx).apply {
        topMargin = dp(22)
      }
    )

    topOverlay.addView(
      centerHeader,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.CENTER_HORIZONTAL,
      ).apply {
        leftMargin = dp(24)
        rightMargin = dp(24)
        topMargin = dp(58)
      }
    )

    rootLayout.addView(
      topOverlay,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP,
      )
    )

    // 5. Compact System PiP overlay (shown only when shrunk into Android System PiP on voice call)
    pipCompactOverlay = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      visibility = View.GONE
      setPadding(dp(8), dp(8), dp(8), dp(8))
    }
    pipCompactName = TextView(this).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(4f), 0f, dpF(1f), Color.argb(170, 0, 0, 0))
    }
    pipCompactTimer = TextView(this).apply {
      setTextColor(Color.argb(225, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      gravity = Gravity.CENTER
      setShadowLayer(dpF(4f), 0f, dpF(1f), Color.argb(170, 0, 0, 0))
    }
    pipCompactOverlay.addView(pipCompactName)
    pipCompactOverlay.addView(pipCompactTimer)
    rootLayout.addView(
      pipCompactOverlay,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
      ).apply {
        bottomMargin = dp(10)
      }
    )

    // 6. Bottom Controls Wrapper — swaps cleanly between 3x2 Voice Console and 4-Button Video Pill
    bottomBarWrapper = FrameLayout(this).apply {
      setPadding(dp(16), 0, dp(16), dp(28))
    }

    // 6A. Voice Call: Clean 4-Button Frosted Obsidian Liquid Glass Bar (Speaker, Video, Mute, End)
    val compactVoice = screenWidthPx < dp(360)
    val voiceBtnSizeDp = if (compactVoice) 50 else 54
    val consoleWidthPx = minOf(screenWidthPx - dp(32), dp(356))
    voiceConsoleBox = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(dp(12), dp(16), dp(12), dp(16))
      background = makeGlassDrawable(
        fillColor = COLOR_GLASS_CONSOLE,
        cornerRadiusDp = 32f,
        strokeColor = COLOR_GLASS_RIM,
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(8f)
      }
    }

    val (vSpkCol, vSpkBtn, vSpkIc, _) = makeConsoleItem(
      kind = ControlIconView.Kind.SPEAKER_OFF,
      label = "Speaker",
      btnSizeDp = voiceBtnSizeDp,
    ) {
      NativeLiveKitEngine.toggleSpeaker()
    }
    voiceSpeakerBtn = vSpkBtn
    voiceSpeakerIcon = vSpkIc

    val (vVidCol, vVidBtn, vVidIc, _) = makeConsoleItem(
      kind = ControlIconView.Kind.VIDEO_OFF,
      label = "Video",
      btnSizeDp = voiceBtnSizeDp,
    ) {
      onCameraButtonClicked()
    }
    voiceVideoBtn = vVidBtn
    voiceVideoIcon = vVidIc

    val (vMicCol, vMicBtn, vMicIc, vMicLbl) = makeConsoleItem(
      kind = ControlIconView.Kind.MIC_ON,
      label = "Mute",
      btnSizeDp = voiceBtnSizeDp,
    ) {
      NativeLiveKitEngine.toggleMic()
    }
    voiceMicBtn = vMicBtn
    voiceMicIcon = vMicIc
    voiceMicLabel = vMicLbl

    val (vEndCol, vEndBtn, _, _) = makeConsoleItem(
      kind = ControlIconView.Kind.END_CALL,
      label = "End",
      bgColor = COLOR_END_RED,
      strokeColor = COLOR_END_RIM,
      btnSizeDp = voiceBtnSizeDp,
    ) {
      finishAndRemoveTaskSafely()
      NativeLiveKitEngine.endCall(applicationContext, notifyRemote = true, reason = "ended")
    }
    voiceEndBtn = vEndBtn

    val colLp = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    voiceConsoleBox.addView(vSpkCol, LinearLayout.LayoutParams(colLp))
    voiceConsoleBox.addView(vVidCol, LinearLayout.LayoutParams(colLp))
    voiceConsoleBox.addView(vMicCol, LinearLayout.LayoutParams(colLp))
    voiceConsoleBox.addView(vEndCol, LinearLayout.LayoutParams(colLp))

    bottomBarWrapper.addView(
      voiceConsoleBox,
      FrameLayout.LayoutParams(
        consoleWidthPx,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
      )
    )

    // 6B. Video Call: Sleek 4-Button Frosted Liquid Glass Pill (Video, Speaker, Mute, End — zero overflow!)
    // Responsive sizing ensures clean fit on 320dp-480dp+ devices (max width ~288dp)
    val compactScreen = screenWidthPx < dp(360)
    val pillBtnSize = dp(if (compactScreen) 50 else 56)
    val pillGap = dp(if (compactScreen) 10 else 13)
    val pillPadH = dp(if (compactScreen) 10 else 12)
    val pillPadV = dp(if (compactScreen) 8 else 10)

    videoPillDock = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(pillPadH, pillPadV, pillPadH, pillPadV)
      background = makeGlassDrawable(
        fillColor = COLOR_GLASS_CONSOLE,
        cornerRadiusDp = 999f,
        strokeColor = COLOR_GLASS_RIM,
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(8f)
      }
    }

    val (pCamBtn, pCamIc) = makeCircleControlButton(ControlIconView.Kind.VIDEO_ON, iconSizeDp = 23) {
      onCameraButtonClicked()
    }
    videoCamBtn = pCamBtn
    videoCamIcon = pCamIc

    val (pSpkBtn, pSpkIc) = makeCircleControlButton(ControlIconView.Kind.SPEAKER_ON, iconSizeDp = 23) {
      NativeLiveKitEngine.toggleSpeaker()
      resetAutoHideTimer()
    }
    videoSpeakerBtn = pSpkBtn
    videoSpeakerIcon = pSpkIc

    val (pMicBtn, pMicIc) = makeCircleControlButton(ControlIconView.Kind.MIC_ON, iconSizeDp = 23) {
      NativeLiveKitEngine.toggleMic()
      resetAutoHideTimer()
    }
    videoMicBtn = pMicBtn
    videoMicIcon = pMicIc

    val (pEndBtn, _) = makeCircleControlButton(
      kind = ControlIconView.Kind.END_CALL,
      iconSizeDp = 23,
      bgColor = COLOR_END_RED,
      strokeColor = COLOR_END_RIM,
    ) {
      finishAndRemoveTaskSafely()
      NativeLiveKitEngine.endCall(applicationContext, notifyRemote = true, reason = "ended")
    }
    videoEndBtn = pEndBtn

    videoPillDock.addView(videoCamBtn, LinearLayout.LayoutParams(pillBtnSize, pillBtnSize))
    videoPillDock.addView(videoSpeakerBtn, LinearLayout.LayoutParams(pillBtnSize, pillBtnSize).apply { marginStart = pillGap })
    videoPillDock.addView(videoMicBtn, LinearLayout.LayoutParams(pillBtnSize, pillBtnSize).apply { marginStart = pillGap })
    videoPillDock.addView(videoEndBtn, LinearLayout.LayoutParams(pillBtnSize, pillBtnSize).apply { marginStart = pillGap })

    bottomBarWrapper.addView(
      videoPillDock,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
      )
    )

    rootLayout.addView(
      bottomBarWrapper,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM,
      )
    )

    rootLayout.setOnApplyWindowInsetsListener { _, insets ->
      @Suppress("DEPRECATION")
      topInsetPx = insets.systemWindowInsetTop
      @Suppress("DEPRECATION")
      bottomInsetPx = insets.systemWindowInsetBottom
      topOverlay.setPadding(0, topInsetPx + dp(6), 0, 0)
      bottomBarWrapper.setPadding(dp(16), 0, dp(16), bottomInsetPx + dp(22))
      if (!pipInitializedPos && rootLayout.width > 0) {
        positionPipDefault()
      }
      insets
    }

    rootLayout.post {
      if (!pipInitializedPos) {
        positionPipDefault()
      }
    }

    setContentView(rootLayout)
    renderState()
  }

  private data class ConsoleItemViews(
    val column: LinearLayout,
    val button: FrameLayout,
    val icon: ControlIconView,
    val label: TextView,
  )

  private fun makeConsoleItem(
    kind: ControlIconView.Kind,
    label: String,
    bgColor: Int = COLOR_BTN_IDLE,
    strokeColor: Int = COLOR_GLASS_RIM_SOFT,
    btnSizeDp: Int = 54,
    onClick: () -> Unit,
  ): ConsoleItemViews {
    val col = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }
    val (btn, ic) = makeCircleControlButton(
      kind = kind,
      iconSizeDp = 22,
      bgColor = bgColor,
      strokeColor = strokeColor,
      onClick = onClick,
    )
    val btnSize = dp(btnSizeDp)
    col.addView(btn, LinearLayout.LayoutParams(btnSize, btnSize))

    val lbl = TextView(this).apply {
      text = label
      setTextColor(Color.argb(238, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      gravity = Gravity.CENTER
      maxLines = 1
    }
    col.addView(
      lbl,
      LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(7)
      }
    )
    return ConsoleItemViews(col, btn, ic, lbl)
  }

  private fun makeCircleControlButton(
    kind: ControlIconView.Kind,
    iconSizeDp: Int = 23,
    bgColor: Int = COLOR_BTN_IDLE,
    strokeColor: Int = COLOR_GLASS_RIM_SOFT,
    onClick: () -> Unit,
  ): Pair<FrameLayout, ControlIconView> {
    val icon = ControlIconView(this, kind, Color.WHITE)
    val btn = FrameLayout(this).apply {
      background = makeGlassDrawable(fillColor = bgColor, strokeColor = strokeColor, oval = true)
      isClickable = true
      isFocusable = true
      setOnClickListener {
        it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        onClick()
      }
    }
    attachSpringPress(btn, 0.90f)
    btn.addView(icon, FrameLayout.LayoutParams(dp(iconSizeDp), dp(iconSizeDp), Gravity.CENTER))
    return Pair(btn, icon)
  }

  private fun styleToggleButton(
    btn: FrameLayout,
    icon: ControlIconView,
    activeHighlight: Boolean,
    disabled: Boolean = false,
  ) {
    btn.isEnabled = !disabled
    val bg = btn.background as? GradientDrawable
    when {
      disabled -> {
        bg?.setColor(COLOR_BTN_DISABLED)
        bg?.setStroke(hairlinePx(), COLOR_BTN_RIM_DISABLED)
        icon.setTint(Color.argb(96, 255, 255, 255))
      }
      activeHighlight -> {
        bg?.setColor(Color.WHITE)
        bg?.setStroke(hairlinePx(), Color.WHITE)
        icon.setTint(COLOR_ACTIVE_INK)
      }
      else -> {
        bg?.setColor(COLOR_BTN_IDLE)
        bg?.setStroke(hairlinePx(), COLOR_GLASS_RIM_SOFT)
        icon.setTint(Color.WHITE)
      }
    }
  }

  private fun animateBarVisibility(view: View, show: Boolean, slideYDp: Float) {
    view.animate().cancel()
    if (show) {
      if (view.visibility != View.VISIBLE) {
        view.alpha = 0f
        view.translationY = dpF(slideYDp)
        view.visibility = View.VISIBLE
      }
      view.animate().alpha(1f).translationY(0f).setDuration(190L).start()
    } else if (view.visibility == View.VISIBLE) {
      view.animate()
        .alpha(0f)
        .translationY(dpF(slideYDp))
        .setDuration(170L)
        .withEndAction {
          if (!controlsVisible || isInPipMode) {
            view.visibility = View.GONE
          }
        }
        .start()
    }
  }

  private fun renderState() {
    val s = snapshot
    nameText.text = s.peerName
    pipCompactName.text = s.peerName
    avatarInitialText.text = s.peerName.trim().take(1).uppercase().ifEmpty { "?" }

    if (s.peerAvatar != loadedSmallAvatarUrl) {
      loadedSmallAvatarUrl = s.peerAvatar
      if (s.peerAvatar.startsWith("http://") || s.peerAvatar.startsWith("https://")) {
        val expectedUrl = s.peerAvatar
        CallPaletteCache.loadSmallAvatarBitmapAsync(this, expectedUrl, dp(84)) { bmp ->
          if (!isFinishing && !isDestroyed && loadedSmallAvatarUrl == expectedUrl) {
            avatarPhotoView.setImageBitmap(bmp)
            avatarPhotoView.animate().alpha(1f).setDuration(180L).start()
          }
        }
      } else {
        avatarPhotoView.setImageDrawable(null)
        avatarPhotoView.alpha = 0f
      }
    }

    val paletteKey = "${s.peerId}|${s.peerAvatar}"
    if (paletteKey != currentPaletteKey) {
      currentPaletteKey = paletteKey
      val lookup = CallPaletteCache.getCachedPalette(this, s.peerId, s.peerName, s.peerAvatar)
      ambientBackdrop.setPalette(lookup.colors, animate = false)
      if (!lookup.exactMatch) {
        CallPaletteCache.resolvePaletteAsync(this, s.peerId, s.peerName, s.peerAvatar) { colors ->
          if (!isFinishing && !isDestroyed && currentPaletteKey == paletteKey) {
            ambientBackdrop.setPalette(colors, animate = true)
          }
        }
      }
    }

    signalBarsView.setQuality(s.connectionQuality, s.status)

    // Contextual badge pill (Local Hold > Remote Hold > Microphone muted)
    when {
      isInPipMode -> badgePill.visibility = View.GONE
      s.isOnExternalHold || s.remoteOnHold -> {
        badgePill.text = if (s.isOnExternalHold) "Call on hold · Tap to resume" else "On hold"
        badgePill.setTextColor(Color.parseColor("#FEF3C7"))
        badgePill.background = makeGlassDrawable(
          fillColor = Color.argb(74, 245, 158, 11),
          cornerRadiusDp = 999f,
          strokeColor = Color.argb(108, 251, 191, 36),
        )
        badgePill.setOnClickListener(
          if (s.isOnExternalHold) {
            View.OnClickListener {
              CallPushBridge.tryResumeFromExternalHoldOnForeground(this)
            }
          } else {
            null
          }
        )
        badgePill.visibility = View.VISIBLE
      }
      s.remoteAudioMuted -> {
        badgePill.setOnClickListener(null)
        badgePill.text = "Microphone muted"
        badgePill.setTextColor(Color.parseColor("#FECACA"))
        badgePill.background = makeGlassDrawable(
          fillColor = Color.argb(74, 239, 68, 68),
          cornerRadiusDp = 999f,
          strokeColor = Color.argb(90, 248, 113, 113),
        )
        badgePill.visibility = View.VISIBLE
      }
      else -> {
        badgePill.setOnClickListener(null)
        badgePill.visibility = View.GONE
      }
    }

    val hasAnyVideo = primaryRenderer.visibility == View.VISIBLE
    val isVoiceLayout = s.callType == "voice" && !hasAnyVideo

    // Switch cleanly between 3x2 Voice Console and 4-Button Video Pill
    voiceConsoleBox.visibility = if (isVoiceLayout) View.VISIBLE else View.GONE
    videoPillDock.visibility = if (isVoiceLayout) View.GONE else View.VISIBLE

    // Top-right Flip Camera button shown on video calls whenever local camera is active
    topFlipBtn.visibility = if (!isVoiceLayout && !s.isCameraOff) View.VISIBLE else View.GONE

    // Sync Voice Console button states
    voiceSpeakerIcon.setKind(if (s.isSpeakerOn) ControlIconView.Kind.SPEAKER_ON else ControlIconView.Kind.SPEAKER_OFF)
    styleToggleButton(voiceSpeakerBtn, voiceSpeakerIcon, activeHighlight = s.isSpeakerOn)

    voiceVideoIcon.setKind(if (s.isCameraOff) ControlIconView.Kind.VIDEO_OFF else ControlIconView.Kind.VIDEO_ON)
    styleToggleButton(voiceVideoBtn, voiceVideoIcon, activeHighlight = !s.isCameraOff)

    voiceMicIcon.setKind(if (s.isMicMuted) ControlIconView.Kind.MIC_OFF else ControlIconView.Kind.MIC_ON)
    voiceMicLabel.text = if (s.isMicMuted) "Unmute" else "Mute"
    styleToggleButton(voiceMicBtn, voiceMicIcon, activeHighlight = s.isMicMuted)

    // Sync Video Pill button states
    videoCamIcon.setKind(if (s.isCameraOff) ControlIconView.Kind.VIDEO_OFF else ControlIconView.Kind.VIDEO_ON)
    styleToggleButton(videoCamBtn, videoCamIcon, activeHighlight = s.isCameraOff)

    videoSpeakerIcon.setKind(if (s.isSpeakerOn) ControlIconView.Kind.SPEAKER_ON else ControlIconView.Kind.SPEAKER_OFF)
    styleToggleButton(videoSpeakerBtn, videoSpeakerIcon, activeHighlight = s.isSpeakerOn)

    videoMicIcon.setKind(if (s.isMicMuted) ControlIconView.Kind.MIC_OFF else ControlIconView.Kind.MIC_ON)
    styleToggleButton(videoMicBtn, videoMicIcon, activeHighlight = s.isMicMuted)

    // System PiP vs full-screen visibility
    if (isInPipMode) {
      topOverlay.animate().cancel()
      bottomBarWrapper.animate().cancel()
      topOverlay.visibility = View.GONE
      bottomBarWrapper.visibility = View.GONE
      videoTopScrim.visibility = View.GONE
      videoBottomScrim.visibility = View.GONE
      // WhatsApp-style: keep self-video PiP visible inside the caller video in System PiP!
      pipContainer.visibility = if (boundPipTrack != null) View.VISIBLE else View.GONE
      pipCompactOverlay.visibility = if (hasAnyVideo) View.GONE else View.VISIBLE
      lastBarsShown = false
    } else {
      pipCompactOverlay.visibility = View.GONE
      val showBars = controlsVisible || !shouldAllowAutoHideControls()
      if (showBars != lastBarsShown) {
        lastBarsShown = showBars
        animateBarVisibility(topOverlay, showBars, -10f)
        animateBarVisibility(bottomBarWrapper, showBars, 14f)
        if (boundPipTrack != null && pipInitializedPos) {
          layoutPipForCurrentMode(animate = true)
        }
      } else {
        topOverlay.visibility = if (showBars) View.VISIBLE else View.GONE
        bottomBarWrapper.visibility = if (showBars) View.VISIBLE else View.GONE
      }
      videoTopScrim.visibility = if (hasAnyVideo && showBars) View.VISIBLE else View.GONE
      videoBottomScrim.visibility = if (hasAnyVideo && showBars) View.VISIBLE else View.GONE
      pipContainer.visibility = if (boundPipTrack != null) View.VISIBLE else View.GONE
    }

    // Keep camera mirroring synced immediately after front/back camera flip
    if (primaryRendererRoomId != 0 && boundPrimaryTrack != null) {
      primaryRenderer.setMirror(boundPrimaryTrack === localVideoTrack && s.isFrontCamera)
    }
    if (pipRendererRoomId != 0 && boundPipTrack != null) {
      pipRenderer.setMirror(boundPipTrack === localVideoTrack && s.isFrontCamera)
    }

    ambientBackdrop.visibility = if (hasAnyVideo) View.GONE else View.VISIBLE
    ambientBackdrop.setAnimationPaused(hasAnyVideo || isInPipMode)
    avatarRingContainer.visibility = if (hasAnyVideo || isInPipMode) View.GONE else View.VISIBLE

    uiHandler.removeCallbacks(durationTicker)
    updateStatusAndTimerText()
    if (s.active && s.status == "connected" && s.connectedAtMs > 0L) {
      uiHandler.postDelayed(durationTicker, 1000L)
    }

    if (shouldAllowAutoHideControls() && controlsVisible && !isInPipMode) {
      resetAutoHideTimer()
    } else {
      uiHandler.removeCallbacks(autoHideControlsRunnable)
    }
    syncScreenOnFlag()
    syncProximityWakeLock()
  }

  private fun isVideoCallActive(): Boolean {
    return snapshot.callType == "video" ||
      (this::primaryRenderer.isInitialized && primaryRenderer.visibility == View.VISIBLE)
  }

  private fun syncScreenOnFlag() {
    val shouldKeepOn = snapshot.active && (
      isVideoCallActive() ||
        snapshot.status == "calling" ||
        snapshot.status == "ringing" ||
        snapshot.status == "connecting"
    )
    try {
      if (shouldKeepOn) {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    } catch (_: Throwable) {
    }
  }

  private fun hasExternalAudioOutputConnected(): Boolean {
    return try {
      val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        for (dev in outputs) {
          when (dev.type) {
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_USB_DEVICE -> return true
            else -> {
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && dev.type == AudioDeviceInfo.TYPE_USB_HEADSET) return true
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && dev.type == AudioDeviceInfo.TYPE_HEARING_AID) return true
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                (dev.type == AudioDeviceInfo.TYPE_BLE_HEADSET || dev.type == AudioDeviceInfo.TYPE_BLE_SPEAKER)
              ) return true
            }
          }
        }
      }
      @Suppress("DEPRECATION")
      am.isWiredHeadsetOn || am.isBluetoothScoOn || am.isBluetoothA2dpOn
    } catch (_: Throwable) {
      false
    }
  }

  private fun registerAudioDeviceCallback() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || audioDeviceCallback != null) return
    try {
      val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      val cb = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
          syncProximityWakeLock()
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
          syncProximityWakeLock()
        }
      }
      am.registerAudioDeviceCallback(cb, uiHandler)
      audioDeviceCallback = cb
    } catch (_: Throwable) {
    }
  }

  private fun unregisterAudioDeviceCallback() {
    val cb = audioDeviceCallback ?: return
    audioDeviceCallback = null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      try {
        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        am?.unregisterAudioDeviceCallback(cb)
      } catch (_: Throwable) {
      }
    }
  }

  private fun syncProximityWakeLock() {
    val shouldUseProximity = snapshot.active &&
      snapshot.callType == "voice" &&
      !snapshot.isSpeakerOn &&
      !hasExternalAudioOutputConnected() &&
      !isInPipMode &&
      !isFinishing &&
      !isDestroyed
    if (shouldUseProximity) {
      acquireProximityWakeLock()
    } else {
      releaseProximityWakeLock()
    }
  }

  private fun acquireProximityWakeLock() {
    try {
      if (proximityWakeLock == null) {
        val pm = getSystemService(POWER_SERVICE) as? PowerManager ?: return
        if (pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
          proximityWakeLock = pm.newWakeLock(
            PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK,
            "Chatter:ActiveCallProximity",
          ).apply {
            setReferenceCounted(false)
          }
        }
      }
      proximityWakeLock?.let { wl ->
        if (!wl.isHeld) {
          wl.acquire(4L * 60L * 60L * 1000L)
        }
      }
    } catch (_: Throwable) {
    }
  }

  private fun releaseProximityWakeLock() {
    try {
      proximityWakeLock?.let { wl ->
        if (wl.isHeld) {
          wl.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
        }
      }
    } catch (_: Throwable) {
      try {
        if (proximityWakeLock?.isHeld == true) {
          proximityWakeLock?.release()
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun updateStatusAndTimerText() {
    val s = snapshot
    val label = when {
      !s.active || s.status == "ended" || s.status == "idle" -> "Call ended"
      s.isOnExternalHold || s.remoteOnHold -> "On hold"
      s.status == "connected" && s.connectedAtMs > 0L -> {
        val elapsedSec = ((System.currentTimeMillis() - s.connectedAtMs) / 1000L).coerceAtLeast(0L)
        val mins = elapsedSec / 60L
        val secs = elapsedSec % 60L
        String.format("%02d:%02d", mins, secs)
      }
      s.status == "calling" -> "Calling..."
      s.status == "ringing" -> "Ringing..."
      s.status == "reconnecting" -> "Reconnecting..."
      else -> "Connecting..."
    }
    statusText.text = label
    pipCompactTimer.text = label
  }

  private fun shouldAllowAutoHideControls(): Boolean {
    return snapshot.status == "connected" && primaryRenderer.visibility == View.VISIBLE
  }

  private fun setControlsVisible(visible: Boolean) {
    controlsVisible = visible
    renderState()
  }

  private fun resetAutoHideTimer() {
    uiHandler.removeCallbacks(autoHideControlsRunnable)
    if (shouldAllowAutoHideControls()) {
      uiHandler.postDelayed(autoHideControlsRunnable, 4500L)
    }
  }

  private fun bindVideoRenderers() {
    val localVid = localVideoTrack
    val remoteVid = remoteVideoTrack

    val desiredPrimary: VideoTrack?
    val desiredPip: VideoTrack?
    val primaryMirror: Boolean
    val pipMirror: Boolean

    when {
      remoteVid != null && localVid != null -> {
        if (isSwapped) {
          desiredPrimary = localVid
          desiredPip = remoteVid
          primaryMirror = snapshot.isFrontCamera
          pipMirror = false
        } else {
          desiredPrimary = remoteVid
          desiredPip = localVid
          primaryMirror = false
          pipMirror = snapshot.isFrontCamera
        }
      }
      remoteVid != null -> {
        desiredPrimary = remoteVid
        desiredPip = null
        primaryMirror = false
        pipMirror = false
      }
      localVid != null -> {
        desiredPrimary = localVid
        desiredPip = null
        primaryMirror = snapshot.isFrontCamera
        pipMirror = false
      }
      else -> {
        desiredPrimary = null
        desiredPip = null
        primaryMirror = false
        pipMirror = false
      }
    }

    val safePip = if (desiredPip !== desiredPrimary) desiredPip else null
    val activeRoomId = NativeLiveKitEngine.getActiveRoomIdentity()

    // Bind primary renderer
    if (boundPrimaryTrack !== desiredPrimary || (desiredPrimary != null && primaryRendererRoomId != activeRoomId)) {
      try {
        boundPrimaryTrack?.removeRenderer(primaryRenderer)
      } catch (_: Throwable) {
      }
      if (primaryRendererRoomId != 0 && desiredPrimary == null) {
        try {
          primaryRenderer.clearImage()
        } catch (_: Throwable) {
        }
      }
      boundPrimaryTrack = null
      if (desiredPrimary != null) {
        if (primaryRendererRoomId != 0 && primaryRendererRoomId != activeRoomId) {
          primaryRendererRoomId = 0
          try {
            primaryRenderer.release()
          } catch (_: Throwable) {
          }
        }
        if (primaryRendererRoomId == 0) {
          primaryRendererRoomId = NativeLiveKitEngine.initVideoRenderer(primaryRenderer)
          if (primaryRendererRoomId != 0) {
            primaryRenderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
          }
        }
        if (primaryRendererRoomId != 0) {
          // Make visible BEFORE addRenderer so LiveKit adaptiveStream ViewVisibility immediately
          // reports a visible non-zero viewport and requests active video frames from the SFU.
          primaryRenderer.visibility = View.VISIBLE
          try {
            desiredPrimary.addRenderer(primaryRenderer)
            boundPrimaryTrack = desiredPrimary
          } catch (_: Throwable) {
          }
        }
      }
    }
    if (primaryRendererRoomId != 0) {
      primaryRenderer.setMirror(primaryMirror)
    }
    primaryRenderer.visibility = if (boundPrimaryTrack != null) View.VISIBLE else View.INVISIBLE

    // Bind corner PiP renderer
    if (boundPipTrack !== safePip || (safePip != null && pipRendererRoomId != activeRoomId)) {
      try {
        boundPipTrack?.removeRenderer(pipRenderer)
      } catch (_: Throwable) {
      }
      if (pipRendererRoomId != 0) {
        try {
          pipRenderer.clearImage()
        } catch (_: Throwable) {
        }
      }
      boundPipTrack = null
      if (safePip != null) {
        if (pipRendererRoomId != 0 && pipRendererRoomId != activeRoomId) {
          pipRendererRoomId = 0
          try {
            pipRenderer.release()
          } catch (_: Throwable) {
          }
        }
        if (pipRendererRoomId == 0) {
          pipRendererRoomId = NativeLiveKitEngine.initVideoRenderer(pipRenderer)
          if (pipRendererRoomId != 0) {
            pipRenderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
          }
        }
        if (pipRendererRoomId != 0) {
          pipContainer.visibility = View.VISIBLE
          try {
            safePip.addRenderer(pipRenderer)
            boundPipTrack = safePip
          } catch (_: Throwable) {
          }
        }
      }
    }
    if (pipRendererRoomId != 0) {
      pipRenderer.setMirror(pipMirror)
    }
    pipContainer.visibility = if (boundPipTrack != null) View.VISIBLE else View.GONE
    if (boundPipTrack != null && (pipInitializedPos || isInPipMode)) {
      rootLayout.post { layoutPipForCurrentMode(animate = false) }
    }
  }

  private fun detachAllRenderers() {
    try {
      boundPrimaryTrack?.removeRenderer(primaryRenderer)
    } catch (_: Throwable) {
    }
    try {
      boundPipTrack?.removeRenderer(pipRenderer)
    } catch (_: Throwable) {
    }
    if (primaryRendererRoomId != 0) {
      try {
        primaryRenderer.clearImage()
      } catch (_: Throwable) {
      }
    }
    if (pipRendererRoomId != 0) {
      try {
        pipRenderer.clearImage()
      } catch (_: Throwable) {
      }
    }
    boundPrimaryTrack = null
    boundPipTrack = null
  }

  private fun getTargetPipSizePx(): Pair<Int, Int> {
    val parentW = rootLayout.width
    val parentH = rootLayout.height
    if (isInPipMode && parentW > 0 && parentH > 0) {
      val miniW = (parentW * 0.29f).toInt().coerceIn(dp(34), dp(64))
      val miniH = (parentH * 0.34f).toInt().coerceIn(dp(48), dp(90))
      return Pair(miniW, miniH)
    }
    return if (isPipEnlarged) {
      Pair(dp(136), dp(192))
    } else {
      Pair(dp(88), dp(124))
    }
  }

  private fun getPipSnapCoords(pipW: Int, pipH: Int): Pair<Float, Float> {
    val parentW = rootLayout.width
    val parentH = rootLayout.height
    if (parentW <= 0 || parentH <= 0) return Pair(0f, 0f)
    if (isInPipMode) {
      val margin = dp(6)
      return Pair(
        (parentW - pipW - margin).coerceAtLeast(margin).toFloat(),
        (parentH - pipH - margin).coerceAtLeast(margin).toFloat(),
      )
    }
    val marginX = dp(14)
    val minY = topInsetPx + dp(12)
    val barsShowing = controlsVisible || !shouldAllowAutoHideControls()
    val bottomClearance = if (barsShowing) dp(98) else dp(14)
    val maxY = (parentH - pipH - bottomInsetPx - bottomClearance).coerceAtLeast(minY)
    val x = if (pipCornerIsLeft) marginX.toFloat() else (parentW - pipW - marginX).coerceAtLeast(marginX).toFloat()
    val y = if (pipCornerIsTop) minY.toFloat() else maxY.toFloat()
    return Pair(x, y)
  }

  private fun layoutPipForCurrentMode(animate: Boolean) {
    if (!::pipContainer.isInitialized || !::rootLayout.isInitialized) return
    val parentW = rootLayout.width
    val parentH = rootLayout.height
    if (parentW <= 0 || parentH <= 0) return

    val desiredRadius = if (isInPipMode) 8f else 16f
    if (pipCornerRadiusDp != desiredRadius) {
      pipCornerRadiusDp = desiredRadius
      pipContainer.background = makeGlassDrawable(
        fillColor = Color.parseColor("#12151C"),
        cornerRadiusDp = desiredRadius,
        strokeColor = Color.argb(62, 255, 255, 255),
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        pipContainer.invalidateOutline()
      }
    }

    val (targetW, targetH) = getTargetPipSizePx()
    val (targetX, targetY) = getPipSnapCoords(targetW, targetH)

    val lp = pipContainer.layoutParams as? FrameLayout.LayoutParams
    val startW = if (pipContainer.width > 0) pipContainer.width else (lp?.width ?: targetW)
    val startH = if (pipContainer.height > 0) pipContainer.height else (lp?.height ?: targetH)
    val startX = pipContainer.x
    val startY = pipContainer.y

    pipSizeAnimator?.cancel()
    pipSizeAnimator = null
    pipContainer.animate().cancel()

    if (animate && !isInPipMode && lp != null) {
      pipSizeAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 220L
        interpolator = DecelerateInterpolator(1.6f)
        addUpdateListener { anim ->
          val f = anim.animatedValue as Float
          val curW = (startW + (targetW - startW) * f).toInt()
          val curH = (startH + (targetH - startH) * f).toInt()
          if (lp.width != curW || lp.height != curH) {
            lp.width = curW
            lp.height = curH
            pipContainer.layoutParams = lp
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
              pipContainer.invalidateOutline()
            }
          }
          pipContainer.x = startX + (targetX - startX) * f
          pipContainer.y = startY + (targetY - startY) * f
        }
        start()
      }
    } else {
      if (lp != null && (lp.width != targetW || lp.height != targetH)) {
        lp.width = targetW
        lp.height = targetH
        pipContainer.layoutParams = lp
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
          pipContainer.invalidateOutline()
        }
      }
      pipContainer.x = targetX
      pipContainer.y = targetY
    }
  }

  private fun setPipEnlarged(enlarged: Boolean, animate: Boolean = true) {
    uiHandler.removeCallbacks(shrinkPipRunnable)
    if (isInPipMode && enlarged) return
    val changed = isPipEnlarged != enlarged
    isPipEnlarged = enlarged
    if (enlarged) {
      uiHandler.postDelayed(shrinkPipRunnable, 5000L)
    }
    if (changed) {
      layoutPipForCurrentMode(animate = animate)
    }
  }

  private fun positionPipDefault() {
    val parentW = rootLayout.width
    val parentH = rootLayout.height
    if (parentW <= 0 || parentH <= 0) return
    pipInitializedPos = true
    pipCornerIsTop = false
    pipCornerIsLeft = false
    layoutPipForCurrentMode(animate = false)
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun attachPipDragAndSwap(target: View) {
    var downRawX = 0f
    var downRawY = 0f
    var startX = 0f
    var startY = 0f
    var moved = false

    target.setOnTouchListener { v, event ->
      if (isInPipMode) return@setOnTouchListener false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          pipSizeAnimator?.cancel()
          pipSizeAnimator = null
          v.animate().cancel()
          downRawX = event.rawX
          downRawY = event.rawY
          startX = v.x
          startY = v.y
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - downRawX
          val dy = event.rawY - downRawY
          if (abs(dx) > dp(6) || abs(dy) > dp(6)) {
            moved = true
          }
          val marginX = dp(10).toFloat()
          val minY = (topInsetPx + dp(10)).toFloat()
          val maxX = (rootLayout.width - v.width - marginX).coerceAtLeast(marginX)
          val maxY = (rootLayout.height - v.height - bottomInsetPx - dp(12)).toFloat().coerceAtLeast(minY)
          v.x = (startX + dx).coerceIn(marginX, maxX)
          v.y = (startY + dy).coerceIn(minY, maxY)
          true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          if (!moved) {
            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            if (!isPipEnlarged) {
              setPipEnlarged(true, animate = true)
            } else {
              isSwapped = !isSwapped
              bindVideoRenderers()
              uiHandler.removeCallbacks(shrinkPipRunnable)
              uiHandler.postDelayed(shrinkPipRunnable, 5000L)
            }
          } else {
            pipCornerIsLeft = (v.x + v.width / 2f) < (rootLayout.width / 2f)
            pipCornerIsTop = (v.y + v.height / 2f) < (rootLayout.height / 2f)
            layoutPipForCurrentMode(animate = true)
            if (isPipEnlarged) {
              uiHandler.removeCallbacks(shrinkPipRunnable)
              uiHandler.postDelayed(shrinkPipRunnable, 5000L)
            }
          }
          true
        }
        else -> false
      }
    }
  }

  private fun buildPipParams(forceAutoEnterDisabled: Boolean = false): PictureInPictureParams? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
    val builder = PictureInPictureParams.Builder()
      .setAspectRatio(Rational(9, 16))

    val micIntent = Intent(this, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_TOGGLE_MIC
    }
    val micPi = PendingIntent.getBroadcast(
      this,
      4901,
      micIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val micAction = RemoteAction(
      Icon.createWithResource(
        this,
        if (snapshot.isMicMuted) android.R.drawable.ic_lock_silent_mode else android.R.drawable.ic_btn_speak_now
      ),
      if (snapshot.isMicMuted) "Unmute" else "Mute",
      if (snapshot.isMicMuted) "Unmute microphone" else "Mute microphone",
      micPi,
    )

    val endIntent = Intent(this, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_END_CALL
    }
    val endPi = PendingIntent.getBroadcast(
      this,
      4902,
      endIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val endAction = RemoteAction(
      Icon.createWithResource(this, android.R.drawable.ic_menu_call),
      "End Call",
      "End current call",
      endPi,
    )

    builder.setActions(listOf(micAction, endAction))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setAutoEnterEnabled(!forceAutoEnterDisabled && isVideoCallActive())
      builder.setSeamlessResizeEnabled(true)
    }
    return builder.build()
  }

  private fun refreshPipParams() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (isFinishing || isDestroyed) return
    try {
      buildPipParams()?.let { setPictureInPictureParams(it) }
    } catch (_: Throwable) {
    }
  }

  private fun enterNativePip() {
    if (isVideoCallActive() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        val params = buildPipParams() ?: return
        enterPictureInPictureMode(params)
        return
      } catch (_: Throwable) {
      }
    }
    try {
      moveTaskToBack(true)
    } catch (_: Throwable) {
    }
  }

  private class SignalQualityBarsView(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private var activeBars = 3
    private var activeColor = Color.argb(235, 52, 211, 153)

    fun setQuality(quality: String, status: String) {
      when {
        status == "reconnecting" || quality == "lost" -> {
          activeBars = 1
          activeColor = Color.parseColor("#F87171")
        }
        quality == "poor" -> {
          activeBars = 2
          activeColor = Color.parseColor("#FBBF24")
        }
        else -> {
          activeBars = 3
          activeColor = Color.argb(235, 52, 211, 153)
        }
      }
      invalidate()
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val w = width.toFloat()
      val h = height.toFloat()
      val barW = w / 5f
      val gap = barW * 0.65f
      val r = barW / 2f
      val heights = floatArrayOf(0.45f, 0.72f, 1.0f)
      var x = 0f
      for (i in heights.indices) {
        paint.color = if (i < activeBars) activeColor else Color.argb(72, 255, 255, 255)
        val bh = h * heights[i]
        canvas.drawRoundRect(RectF(x, h - bh, x + barW, h), r, r, paint)
        x += barW + gap
      }
    }
  }

  /**
   * Pixel-exact Lucide 24x24 vector icon renderer using AndroidX [PathParser] with the verbatim
   * `lucide-react-native` SVG path definitions used across the rest of the Chatter app.
   * Paths are parsed once and cached in [pathCache] for zero allocations in [onDraw].
   */
  private class ControlIconView(
    context: Context,
    private var kind: Kind,
    initialTint: Int,
  ) : View(context) {
    enum class Kind {
      MIC_ON, MIC_OFF,
      SPEAKER_ON, SPEAKER_OFF,
      VIDEO_ON, VIDEO_OFF,
      FLIP_CAMERA,
      CHAT,
      END_CALL,
      MINIMIZE,
    }

    companion object {
      private val pathCache = HashMap<String, Path>()

      private fun cachedPath(d: String): Path {
        return synchronized(pathCache) {
          pathCache.getOrPut(d) {
            try {
              PathParser.createPathFromPathData(d)
            } catch (_: Throwable) {
              Path()
            }
          }
        }
      }

      // Exact lucide-react-native SVG paths (with spaced numbers for guaranteed Android PathParser compatibility)
      private const val MIC_STEM = "M 12 19 v 3"
      private const val MIC_CRADLE = "M 19 10 v 2 a 7 7 0 0 1 -14 0 v -2"

      private const val MIC_OFF_TOP = "M 15 9.34 V 5 a 3 3 0 0 0 -5.68 -1.33"
      private const val MIC_OFF_CRADLE_L = "M 16.95 16.95 A 7 7 0 0 1 5 12 v -2"
      private const val MIC_OFF_CRADLE_R = "M 18.89 13.23 A 7 7 0 0 0 19 12 v -2"
      private const val MIC_OFF_BOTTOM = "M 9 9 v 3 a 3 3 0 0 0 5.12 2.12"
      private const val SLASH_TL_BR = "M 2 2 L 22 22"

      private const val VOL_BODY =
        "M 11 4.702 a 0.705 0.705 0 0 0 -1.203 -0.498 L 6.413 7.587 A 1.4 1.4 0 0 1 5.416 8 H 3 a 1 1 0 0 0 -1 1 v 6 a 1 1 0 0 0 1 1 h 2.416 a 1.4 1.4 0 0 1 0.997 0.413 l 3.383 3.384 A 0.705 0.705 0 0 0 11 19.298 Z"
      private const val VOL_WAVE_1 = "M 16 9 a 5 5 0 0 1 0 6"
      private const val VOL_WAVE_2 = "M 19.364 18.364 a 9 9 0 0 0 0 -12.728"

      private const val VIDEO_LENS =
        "M 16 13 l 5.223 3.482 a 0.5 0.5 0 0 0 0.777 -0.416 V 7.87 a 0.5 0.5 0 0 0 -0.752 -0.432 L 16 10.5"
      private const val VIDEO_OFF_TOP =
        "M 10.66 6 H 14 a 2 2 0 0 1 2 2 v 2.5 l 5.248 -3.062 A 0.5 0.5 0 0 1 22 7.87 v 8.196"
      private const val VIDEO_OFF_BOT = "M 16 16 a 2 2 0 0 1 -2 2 H 4 a 2 2 0 0 1 -2 -2 V 8 a 2 2 0 0 1 2 -2 h 2"

      private const val SWITCH_CAM_L = "M 11 19 H 4 a 2 2 0 0 1 -2 -2 V 7 a 2 2 0 0 1 2 -2 h 5"
      private const val SWITCH_CAM_R = "M 13 5 h 7 a 2 2 0 0 1 2 2 v 10 a 2 2 0 0 1 -2 2 h -5"
      private const val SWITCH_CAM_ARR_B = "M 18 22 l -3 -3 l 3 -3"
      private const val SWITCH_CAM_ARR_T = "M 6 2 l 3 3 l -3 3"

      private const val CHAT_BUBBLE =
        "M 22 17 a 2 2 0 0 1 -2 2 H 6.828 a 2 2 0 0 0 -1.414 0.586 l -2.202 2.202 A 0.71 0.71 0 0 1 2 21.286 V 5 a 2 2 0 0 1 2 -2 h 16 a 2 2 0 0 1 2 2 Z"

      // Exact Lucide PhoneOff (slash runs top-right (22,2) -> bottom-left (2,22)!)
      private const val PHONE_OFF_LOWER =
        "M 10.1 13.9 a 14 14 0 0 0 3.732 2.668 a 1 1 0 0 0 1.213 -0.303 l 0.355 -0.465 A 2 2 0 0 1 17 15 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -2 2 a 18 18 0 0 1 -12.728 -5.272"
      private const val PHONE_OFF_UPPER =
        "M 4.76 13.582 A 18 18 0 0 1 2 4 a 2 2 0 0 1 2 -2 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -0.8 1.6 l -0.468 0.351 a 1 1 0 0 0 -0.292 1.233 a 14 14 0 0 0 0.244 0.473"
      private const val PHONE_OFF_SLASH = "M 22 2 L 2 22"

      private const val CHEVRON_DOWN = "M 6 9 l 6 6 l 6 -6"
    }

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = initialTint
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
      strokeWidth = 2.0f
    }

    private val micRect = RectF(9f, 2f, 15f, 15f)
    private val videoRect = RectF(2f, 6f, 16f, 18f)

    fun setKind(next: Kind) {
      if (kind != next) {
        kind = next
        invalidate()
      }
    }

    fun setTint(color: Int) {
      if (strokePaint.color != color) {
        strokePaint.color = color
        invalidate()
      }
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val s = minOf(width, height).toFloat()
      if (s <= 0f) return
      val scale = s / 24f
      canvas.save()
      canvas.scale(scale, scale)

      when (kind) {
        Kind.MIC_ON -> {
          canvas.drawRoundRect(micRect, 3f, 3f, strokePaint)
          canvas.drawPath(cachedPath(MIC_CRADLE), strokePaint)
          canvas.drawPath(cachedPath(MIC_STEM), strokePaint)
        }

        Kind.MIC_OFF -> {
          canvas.drawPath(cachedPath(MIC_STEM), strokePaint)
          canvas.drawPath(cachedPath(MIC_OFF_TOP), strokePaint)
          canvas.drawPath(cachedPath(MIC_OFF_CRADLE_L), strokePaint)
          canvas.drawPath(cachedPath(MIC_OFF_CRADLE_R), strokePaint)
          canvas.drawPath(cachedPath(MIC_OFF_BOTTOM), strokePaint)
          canvas.drawPath(cachedPath(SLASH_TL_BR), strokePaint)
        }

        Kind.SPEAKER_ON -> {
          canvas.drawPath(cachedPath(VOL_BODY), strokePaint)
          canvas.drawPath(cachedPath(VOL_WAVE_1), strokePaint)
          canvas.drawPath(cachedPath(VOL_WAVE_2), strokePaint)
        }

        Kind.SPEAKER_OFF -> {
          canvas.drawPath(cachedPath(VOL_BODY), strokePaint)
          canvas.drawPath(cachedPath(VOL_WAVE_1), strokePaint)
        }

        Kind.VIDEO_ON -> {
          canvas.drawRoundRect(videoRect, 2f, 2f, strokePaint)
          canvas.drawPath(cachedPath(VIDEO_LENS), strokePaint)
        }

        Kind.VIDEO_OFF -> {
          canvas.drawPath(cachedPath(VIDEO_OFF_TOP), strokePaint)
          canvas.drawPath(cachedPath(VIDEO_OFF_BOT), strokePaint)
          canvas.drawPath(cachedPath(SLASH_TL_BR), strokePaint)
        }

        Kind.FLIP_CAMERA -> {
          canvas.drawPath(cachedPath(SWITCH_CAM_L), strokePaint)
          canvas.drawPath(cachedPath(SWITCH_CAM_R), strokePaint)
          canvas.drawCircle(12f, 12f, 3f, strokePaint)
          canvas.drawPath(cachedPath(SWITCH_CAM_ARR_B), strokePaint)
          canvas.drawPath(cachedPath(SWITCH_CAM_ARR_T), strokePaint)
        }

        Kind.CHAT -> {
          canvas.drawPath(cachedPath(CHAT_BUBBLE), strokePaint)
        }

        Kind.END_CALL -> {
          canvas.drawPath(cachedPath(PHONE_OFF_LOWER), strokePaint)
          canvas.drawPath(cachedPath(PHONE_OFF_UPPER), strokePaint)
          canvas.drawPath(cachedPath(PHONE_OFF_SLASH), strokePaint)
        }

        Kind.MINIMIZE -> {
          canvas.drawPath(cachedPath(CHEVRON_DOWN), strokePaint)
        }
      }

      canvas.restore()
    }
  }
}
