package com.kavindu.chatter

import android.Manifest
import android.app.Activity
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
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.text.TextUtils
import android.util.Rational
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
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
 * Opens in ~50ms directly from IncomingCallActivity or CallStyle Notification with ZERO React Native /
 * Hermes cold-start overhead. Renders full-screen LiveKit video via [TextureViewRenderer], a draggable
 * 4-corner rounded self-view PiP tile (tap to swap), full-bleed portrait backdrop for voice calls,
 * lock-screen & FLAG_SECURE protection, and native Android System Picture-in-Picture with mic/end controls.
 */
@DoNotStrip
class ActiveCallActivity : Activity(), NativeLiveKitEngine.Listener {

  companion object {
    private const val REQ_CALL_PERMISSIONS = 4401
    private const val REQ_CAMERA_PERMISSION = 4402
  }

  private val uiHandler = Handler(Looper.getMainLooper())
  private var snapshot: NativeCallSnapshot = NativeLiveKitEngine.getSnapshot()
  private var localVideoTrack: VideoTrack? = null
  private var remoteVideoTrack: VideoTrack? = null

  private var isSwapped: Boolean = false
  private var controlsVisible: Boolean = true
  private var isInPipMode: Boolean = false
  private var currentAvatarUrl: String = ""
  private var proximityWakeLock: PowerManager.WakeLock? = null

  // Root & backdrop views
  private lateinit var rootLayout: FrameLayout
  private lateinit var fallbackInitialText: TextView
  private lateinit var backdropImage: ImageView
  private lateinit var dimOverlay: View

  // LiveKit native TextureView video renderers
  private lateinit var primaryRenderer: TextureViewRenderer
  private lateinit var pipContainer: FrameLayout
  private lateinit var pipRenderer: TextureViewRenderer
  private var primaryRendererInited = false
  private var pipRendererInited = false
  private var boundPrimaryTrack: VideoTrack? = null
  private var boundPipTrack: VideoTrack? = null

  // Header & status views
  private lateinit var topOverlay: FrameLayout
  private lateinit var minimizeBtn: FrameLayout
  private lateinit var signalBarsView: SignalQualityBarsView
  private lateinit var statusText: TextView
  private lateinit var nameText: TextView
  private lateinit var remoteMutedPill: TextView
  private lateinit var pipCompactOverlay: LinearLayout
  private lateinit var pipCompactName: TextView
  private lateinit var pipCompactTimer: TextView

  // Bottom control bar & buttons
  private lateinit var bottomBarWrapper: FrameLayout
  private lateinit var flipBtn: FrameLayout
  private lateinit var flipIcon: ControlIconView
  private lateinit var videoBtn: FrameLayout
  private lateinit var videoIcon: ControlIconView
  private lateinit var speakerBtn: FrameLayout
  private lateinit var speakerIcon: ControlIconView
  private lateinit var micBtn: FrameLayout
  private lateinit var micIcon: ControlIconView
  private lateinit var endBtn: FrameLayout

  private var topInsetPx = 0
  private var bottomInsetPx = 0
  private var pipInitializedPos = false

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
    @Suppress("DEPRECATION")
    overridePendingTransition(0, 0)

    handleDirectAcceptIntent(intent)
    snapshot = NativeLiveKitEngine.getSnapshot()
    if (!snapshot.active) {
      finishAndRemoveTaskSafely()
      return
    }

    applyWindowFlags()
    buildUi()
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
    } else {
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
    CallPushBridge.dismissIncomingActivityOnly()
    NativeLiveKitEngine.acceptIncomingCall(applicationContext, payload)
  }

  override fun onStart() {
    super.onStart()
    NativeLiveKitEngine.setCameraAutoPaused(false)
  }

  override fun onResume() {
    super.onResume()
    NativeLiveKitEngine.attachActivity(this)
    if (!NativeLiveKitEngine.isCallActive()) {
      finishAndRemoveTaskSafely()
      return
    }
    refreshPipParams()
    updateStatusAndTimerText()
    syncProximityWakeLock()
  }

  override fun onPause() {
    releaseProximityWakeLock()
    super.onPause()
  }

  override fun onStop() {
    if (!isInPipMode && !isChangingConfigurations && snapshot.active) {
      NativeLiveKitEngine.setCameraAutoPaused(true)
    }
    super.onStop()
  }

  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (snapshot.active && !isFinishing && !isDestroyed) {
      enterNativePip()
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    if (snapshot.active) {
      enterNativePip()
    } else {
      finishAndRemoveTaskSafely()
    }
  }

  override fun onPictureInPictureModeChanged(
    isInPictureInPictureMode: Boolean,
    newConfig: Configuration,
  ) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    isInPipMode = isInPictureInPictureMode
    renderState()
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
    uiHandler.removeCallbacks(durationTicker)
    uiHandler.removeCallbacks(autoHideControlsRunnable)
    NativeLiveKitEngine.removeListener(this)
    NativeLiveKitEngine.clearActivity(this)
    detachAllRenderers()
    try {
      if (primaryRendererInited) primaryRenderer.release()
    } catch (_: Throwable) {
    }
    try {
      if (pipRendererInited) pipRenderer.release()
    } catch (_: Throwable) {
    }
    super.onDestroy()
  }

  fun finishAndRemoveTaskSafely() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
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
    renderState()
    refreshPipParams()
  }

  override fun onTracksChanged(localVideo: VideoTrack?, remoteVideo: VideoTrack?) {
    this.localVideoTrack = localVideo
    this.remoteVideoTrack = remoteVideo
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
      WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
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

  private fun buildUi() {
    rootLayout = FrameLayout(this).apply {
      setBackgroundColor(Color.parseColor("#0B1120"))
    }

    // 1. Portrait backdrop fallback (voice call / camera off)
    val fallbackContainer = FrameLayout(this).apply {
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(
          Color.parseColor("#1F2937"),
          Color.parseColor("#111827"),
          Color.parseColor("#0B1120"),
        )
      )
    }
    fallbackInitialText = TextView(this).apply {
      text = snapshot.peerName.trim().take(1).uppercase().ifEmpty { "?" }
      setTextColor(Color.argb(190, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 64f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor("#334155"))
      }
    }
    fallbackContainer.addView(
      fallbackInitialText,
      FrameLayout.LayoutParams(dp(156), dp(156), Gravity.CENTER)
    )
    rootLayout.addView(
      fallbackContainer,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    backdropImage = ImageView(this).apply {
      scaleType = ImageView.ScaleType.CENTER_CROP
      alpha = 0f
    }
    rootLayout.addView(
      backdropImage,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    dimOverlay = View(this).apply {
      setBackgroundColor(Color.argb(122, 0, 0, 0))
    }
    rootLayout.addView(
      dimOverlay,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    // 2. Full-screen primary video renderer
    primaryRenderer = TextureViewRenderer(this).apply {
      visibility = View.GONE
      setOnClickListener {
        if (shouldAllowAutoHideControls()) {
          setControlsVisible(!controlsVisible)
        }
      }
    }
    rootLayout.addView(
      primaryRenderer,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )

    // 3. Draggable rounded corner PiP self-preview / swapped peer tile
    pipContainer = FrameLayout(this).apply {
      visibility = View.GONE
      background = GradientDrawable().apply {
        setColor(Color.parseColor("#111827"))
        cornerRadius = dpF(16f)
        setStroke(dp(1), Color.argb(90, 255, 255, 255))
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(12f)
        outlineProvider = object : ViewOutlineProvider() {
          override fun getOutline(view: View, outline: Outline) {
            outline.setRoundRect(0, 0, view.width, view.height, dpF(16f))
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
    rootLayout.addView(pipContainer, FrameLayout.LayoutParams(dp(112), dp(160)))

    // 4. Top header overlay (Minimize/PiP button + Signal bars + Status/Timer + Name)
    topOverlay = FrameLayout(this)

    minimizeBtn = FrameLayout(this).apply {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.argb(95, 15, 23, 42))
      }
      isClickable = true
      isFocusable = true
      setOnClickListener { enterNativePip() }
    }
    val minIcon = ControlIconView(this, ControlIconView.Kind.MINIMIZE, Color.WHITE)
    minimizeBtn.addView(minIcon, FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER))
    topOverlay.addView(
      minimizeBtn,
      FrameLayout.LayoutParams(dp(42), dp(42), Gravity.TOP or Gravity.START).apply {
        leftMargin = dp(18)
        topMargin = dp(14)
      }
    )

    val centerHeader = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }

    val statusRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }
    signalBarsView = SignalQualityBarsView(this)
    statusText = TextView(this).apply {
      text = "Connecting..."
      setTextColor(Color.argb(225, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      setShadowLayer(dpF(4f), 0f, dpF(1f), Color.argb(128, 0, 0, 0))
    }
    statusRow.addView(signalBarsView, LinearLayout.LayoutParams(dp(15), dp(12)).apply {
      marginEnd = dp(8)
    })
    statusRow.addView(statusText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT,
    ))
    centerHeader.addView(statusRow)

    nameText = TextView(this).apply {
      text = snapshot.peerName
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(8f), 0f, dpF(2f), Color.argb(140, 0, 0, 0))
    }
    centerHeader.addView(nameText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT,
    ).apply {
      topMargin = dp(4)
    })

    remoteMutedPill = TextView(this).apply {
      text = "Muted"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      setPadding(dp(12), dp(4), dp(12), dp(4))
      background = GradientDrawable().apply {
        setColor(Color.argb(135, 15, 23, 42))
        cornerRadius = dpF(20f)
      }
      visibility = View.GONE
    }
    centerHeader.addView(remoteMutedPill, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT,
    ).apply {
      topMargin = dp(8)
    })

    topOverlay.addView(
      centerHeader,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.CENTER_HORIZONTAL,
      ).apply {
        leftMargin = dp(66)
        rightMargin = dp(66)
        topMargin = dp(16)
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

    // 6. Bottom frosted dark pill control dock
    bottomBarWrapper = FrameLayout(this).apply {
      setPadding(dp(20), 0, dp(20), dp(34))
    }
    val pillDock = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(dp(14), dp(12), dp(14), dp(12))
      background = GradientDrawable().apply {
        setColor(Color.argb(210, 17, 24, 39))
        cornerRadius = dpF(40f)
        setStroke(dp(1), Color.argb(40, 255, 255, 255))
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(10f)
      }
    }

    val (flipWrap, flipIc) = makeControlButton(ControlIconView.Kind.FLIP_CAMERA) {
      NativeLiveKitEngine.switchCamera()
      resetAutoHideTimer()
    }
    flipBtn = flipWrap
    flipIcon = flipIc

    val (videoWrap, videoIc) = makeControlButton(ControlIconView.Kind.VIDEO_ON) {
      if (snapshot.isCameraOff && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
      ) {
        requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA_PERMISSION)
      } else {
        NativeLiveKitEngine.toggleCamera()
      }
      resetAutoHideTimer()
    }
    videoBtn = videoWrap
    videoIcon = videoIc

    val (speakerWrap, speakerIc) = makeControlButton(ControlIconView.Kind.SPEAKER_ON) {
      NativeLiveKitEngine.toggleSpeaker()
      resetAutoHideTimer()
    }
    speakerBtn = speakerWrap
    speakerIcon = speakerIc

    val (micWrap, micIc) = makeControlButton(ControlIconView.Kind.MIC_ON) {
      NativeLiveKitEngine.toggleMic()
      resetAutoHideTimer()
    }
    micBtn = micWrap
    micIcon = micIc

    val (endWrap, _) = makeControlButton(ControlIconView.Kind.END_CALL, bgColor = Color.parseColor("#FF3B30")) {
      NativeLiveKitEngine.endCall(this, notifyRemote = true, reason = "ended")
    }
    endBtn = endWrap

    val btnLp = LinearLayout.LayoutParams(dp(54), dp(54)).apply {
      marginStart = dp(6)
      marginEnd = dp(6)
    }
    pillDock.addView(flipBtn, btnLp)
    pillDock.addView(videoBtn, LinearLayout.LayoutParams(btnLp))
    pillDock.addView(speakerBtn, LinearLayout.LayoutParams(btnLp))
    pillDock.addView(micBtn, LinearLayout.LayoutParams(btnLp))
    pillDock.addView(endBtn, LinearLayout.LayoutParams(btnLp))

    bottomBarWrapper.addView(
      pillDock,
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
      topOverlay.setPadding(0, topInsetPx + dp(12), 0, 0)
      bottomBarWrapper.setPadding(dp(20), 0, dp(20), bottomInsetPx + dp(28))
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

  private fun makeControlButton(
    kind: ControlIconView.Kind,
    bgColor: Int = Color.argb(60, 255, 255, 255),
    onClick: () -> Unit,
  ): Pair<FrameLayout, ControlIconView> {
    val icon = ControlIconView(this, kind, Color.WHITE)
    val btn = FrameLayout(this).apply {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(bgColor)
      }
      isClickable = true
      isFocusable = true
      setOnClickListener { onClick() }
    }
    btn.addView(icon, FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER))
    return Pair(btn, icon)
  }

  private fun styleToggleButton(btn: FrameLayout, icon: ControlIconView, activeHighlight: Boolean) {
    val bg = btn.background as? GradientDrawable
    if (activeHighlight) {
      bg?.setColor(Color.WHITE)
      icon.setTint(Color.parseColor("#0F172A"))
    } else {
      bg?.setColor(Color.argb(54, 255, 255, 255))
      icon.setTint(Color.WHITE)
    }
  }

  private fun renderState() {
    val s = snapshot
    nameText.text = s.peerName
    pipCompactName.text = s.peerName
    fallbackInitialText.text = s.peerName.trim().take(1).uppercase().ifEmpty { "?" }

    if (s.peerAvatar != currentAvatarUrl && (s.peerAvatar.startsWith("http://") || s.peerAvatar.startsWith("https://"))) {
      currentAvatarUrl = s.peerAvatar
      loadCachedAvatar(s.peerAvatar, backdropImage)
    }

    signalBarsView.setQuality(s.connectionQuality, s.status)
    remoteMutedPill.visibility = if (s.remoteAudioMuted && !isInPipMode) View.VISIBLE else View.GONE

    // Update control icons & active states
    flipBtn.visibility = if (!s.isCameraOff) View.VISIBLE else View.GONE
    videoIcon.setKind(if (s.isCameraOff) ControlIconView.Kind.VIDEO_OFF else ControlIconView.Kind.VIDEO_ON)
    styleToggleButton(videoBtn, videoIcon, activeHighlight = s.isCameraOff && s.callType == "video")

    speakerIcon.setKind(if (s.isSpeakerOn) ControlIconView.Kind.SPEAKER_ON else ControlIconView.Kind.SPEAKER_OFF)
    styleToggleButton(speakerBtn, speakerIcon, activeHighlight = s.isSpeakerOn)

    micIcon.setKind(if (s.isMicMuted) ControlIconView.Kind.MIC_OFF else ControlIconView.Kind.MIC_ON)
    styleToggleButton(micBtn, micIcon, activeHighlight = s.isMicMuted)

    // System PiP vs full-screen visibility
    val hasAnyVideo = primaryRenderer.visibility == View.VISIBLE
    if (isInPipMode) {
      topOverlay.visibility = View.GONE
      bottomBarWrapper.visibility = View.GONE
      pipContainer.visibility = View.GONE
      pipCompactOverlay.visibility = if (hasAnyVideo) View.GONE else View.VISIBLE
    } else {
      pipCompactOverlay.visibility = View.GONE
      val showBars = controlsVisible || !shouldAllowAutoHideControls()
      topOverlay.visibility = if (showBars) View.VISIBLE else View.GONE
      bottomBarWrapper.visibility = if (showBars) View.VISIBLE else View.GONE
      pipContainer.visibility = if (boundPipTrack != null) View.VISIBLE else View.GONE
    }

    dimOverlay.visibility = if (hasAnyVideo) View.GONE else View.VISIBLE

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
    syncProximityWakeLock()
  }

  private fun syncProximityWakeLock() {
    val shouldUseProximity = snapshot.active &&
      snapshot.callType == "voice" &&
      !snapshot.isSpeakerOn &&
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

    // Bind primary renderer
    if (boundPrimaryTrack !== desiredPrimary) {
      try {
        boundPrimaryTrack?.removeRenderer(primaryRenderer)
      } catch (_: Throwable) {
      }
      boundPrimaryTrack = desiredPrimary
      if (desiredPrimary != null) {
        if (!primaryRendererInited) {
          primaryRendererInited = NativeLiveKitEngine.initVideoRenderer(primaryRenderer)
          if (primaryRendererInited) {
            primaryRenderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
          }
        }
        if (primaryRendererInited) {
          try {
            desiredPrimary.addRenderer(primaryRenderer)
          } catch (_: Throwable) {
          }
        }
      }
    }
    if (primaryRendererInited) {
      primaryRenderer.setMirror(primaryMirror)
    }
    primaryRenderer.visibility = if (desiredPrimary != null) View.VISIBLE else View.GONE

    // Bind corner PiP renderer
    if (boundPipTrack !== desiredPip) {
      try {
        boundPipTrack?.removeRenderer(pipRenderer)
      } catch (_: Throwable) {
      }
      boundPipTrack = desiredPip
      if (desiredPip != null) {
        if (!pipRendererInited) {
          pipRendererInited = NativeLiveKitEngine.initVideoRenderer(pipRenderer)
          if (pipRendererInited) {
            pipRenderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
          }
        }
        if (pipRendererInited) {
          try {
            desiredPip.addRenderer(pipRenderer)
          } catch (_: Throwable) {
          }
        }
      }
    }
    if (pipRendererInited) {
      pipRenderer.setMirror(pipMirror)
    }
    pipContainer.visibility = if (desiredPip != null && !isInPipMode) View.VISIBLE else View.GONE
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
    boundPrimaryTrack = null
    boundPipTrack = null
  }

  private fun positionPipDefault() {
    val parentW = rootLayout.width
    val parentH = rootLayout.height
    if (parentW <= 0 || parentH <= 0) return
    pipInitializedPos = true
    val margin = dp(16)
    val pipW = dp(112)
    val pipH = dp(160)
    pipContainer.x = (parentW - pipW - margin).toFloat()
    pipContainer.y = (parentH - pipH - bottomInsetPx - dp(126)).coerceAtLeast(topInsetPx + dp(96)).toFloat()
  }

  private fun attachPipDragAndSwap(target: View) {
    var downRawX = 0f
    var downRawY = 0f
    var startX = 0f
    var startY = 0f
    var moved = false

    target.setOnTouchListener { v, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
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
          val maxX = (rootLayout.width - v.width - dp(12)).coerceAtLeast(dp(12)).toFloat()
          val maxY = (rootLayout.height - v.height - bottomInsetPx - dp(112)).coerceAtLeast(topInsetPx + dp(72)).toFloat()
          v.x = (startX + dx).coerceIn(dp(12).toFloat(), maxX)
          v.y = (startY + dy).coerceIn((topInsetPx + dp(72)).toFloat(), maxY)
          true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          if (!moved) {
            // Tap to swap local and remote video
            isSwapped = !isSwapped
            bindVideoRenderers()
          } else {
            // Snap smoothly to nearest corner
            val margin = dp(16).toFloat()
            val maxX = (rootLayout.width - v.width - margin).coerceAtLeast(margin)
            val minY = (topInsetPx + dp(88)).toFloat()
            val maxY = (rootLayout.height - v.height - bottomInsetPx - dp(122)).toFloat().coerceAtLeast(minY)
            val snapX = if (v.x + v.width / 2f < rootLayout.width / 2f) margin else maxX
            val snapY = if (v.y + v.height / 2f < rootLayout.height / 2f) minY else maxY
            v.animate().x(snapX).y(snapY).setDuration(180L).start()
          }
          true
        }
        else -> false
      }
    }
  }

  private fun buildPipParams(): PictureInPictureParams? {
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
      builder.setAutoEnterEnabled(true)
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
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

  private fun avatarCacheFile(urlStr: String): File {
    val dir = File(cacheDir, "call_avatars")
    if (!dir.exists()) dir.mkdirs()
    val digest = try {
      MessageDigest.getInstance("SHA-256")
        .digest(urlStr.toByteArray(Charsets.UTF_8))
        .take(12)
        .joinToString("") { "%02x".format(it) }
    } catch (_: Throwable) {
      urlStr.hashCode().toString()
    }
    return File(dir, "$digest.jpg")
  }

  private fun loadCachedAvatar(urlStr: String, target: ImageView) {
    val cacheFile = avatarCacheFile(urlStr)
    var renderedCached = false
    if (cacheFile.exists() && cacheFile.length() > 0L) {
      try {
        val cachedBmp = BitmapFactory.decodeFile(cacheFile.absolutePath)
        if (cachedBmp != null) {
          target.setImageBitmap(cachedBmp)
          target.alpha = 1f
          renderedCached = true
          if (System.currentTimeMillis() - cacheFile.lastModified() < 24L * 60L * 60L * 1000L) {
            return
          }
        }
      } catch (_: Throwable) {
      }
    }
    val executor = Executors.newSingleThreadExecutor()
    executor.execute {
      try {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
          connectTimeout = 4500
          readTimeout = 4500
          doInput = true
        }
        conn.connect()
        val bytes = conn.inputStream.use { it.readBytes() }
        if (bytes.isEmpty()) return@execute
        try {
          FileOutputStream(cacheFile).use { it.write(bytes) }
        } catch (_: Throwable) {
        }
        val bmp: Bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return@execute
        runOnUiThread {
          if (!isFinishing && !isDestroyed) {
            target.setImageBitmap(bmp)
            if (!renderedCached) {
              target.animate().alpha(1f).setDuration(180L).start()
            }
          }
        }
      } catch (_: Throwable) {
      } finally {
        executor.shutdown()
      }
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
        paint.color = if (i < activeBars) activeColor else Color.argb(75, 255, 255, 255)
        val bh = h * heights[i]
        canvas.drawRoundRect(RectF(x, h - bh, x + barW, h), r, r, paint)
        x += barW + gap
      }
    }
  }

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
      END_CALL,
      MINIMIZE,
    }

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = initialTint
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
      strokeWidth = 2.0f
    }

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
        Kind.MIC_ON, Kind.MIC_OFF -> {
          canvas.drawRoundRect(RectF(9f, 2f, 15f, 13f), 3f, 3f, strokePaint)
          canvas.drawArc(RectF(5f, 6f, 19f, 18f), 0f, 180f, false, strokePaint)
          canvas.drawLine(12f, 18f, 12f, 22f, strokePaint)
          canvas.drawLine(8f, 22f, 16f, 22f, strokePaint)
          if (kind == Kind.MIC_OFF) {
            canvas.drawLine(3f, 3f, 21f, 21f, strokePaint)
          }
        }

        Kind.SPEAKER_ON, Kind.SPEAKER_OFF -> {
          val p = Path().apply {
            moveTo(11f, 5f)
            lineTo(6f, 9f)
            lineTo(2f, 9f)
            lineTo(2f, 15f)
            lineTo(6f, 15f)
            lineTo(11f, 19f)
            close()
          }
          canvas.drawPath(p, strokePaint)
          if (kind == Kind.SPEAKER_ON) {
            canvas.drawArc(RectF(12f, 8.5f, 16.5f, 15.5f), -50f, 100f, false, strokePaint)
            canvas.drawArc(RectF(14.5f, 5.5f, 21f, 18.5f), -50f, 100f, false, strokePaint)
          } else {
            canvas.drawArc(RectF(12f, 9f, 16f, 15f), -45f, 90f, false, strokePaint)
          }
        }

        Kind.VIDEO_ON, Kind.VIDEO_OFF -> {
          canvas.drawRoundRect(RectF(2f, 6f, 15.5f, 18f), 2.5f, 2.5f, strokePaint)
          val lens = Path().apply {
            moveTo(15.5f, 10f)
            lineTo(21.5f, 6.8f)
            lineTo(21.5f, 17.2f)
            lineTo(15.5f, 14f)
          }
          canvas.drawPath(lens, strokePaint)
          if (kind == Kind.VIDEO_OFF) {
            canvas.drawLine(3f, 3f, 21f, 21f, strokePaint)
          }
        }

        Kind.FLIP_CAMERA -> {
          canvas.drawArc(RectF(4f, 4f, 20f, 20f), 20f, 140f, false, strokePaint)
          canvas.drawArc(RectF(4f, 4f, 20f, 20f), 200f, 140f, false, strokePaint)
          // Arrow heads
          canvas.drawLine(19f, 10f, 21.5f, 13.5f, strokePaint)
          canvas.drawLine(19f, 10f, 15.8f, 12.2f, strokePaint)
          canvas.drawLine(5f, 14f, 2.5f, 10.5f, strokePaint)
          canvas.drawLine(5f, 14f, 8.2f, 11.8f, strokePaint)
        }

        Kind.END_CALL -> {
          // Horizontal hang-up handset
          val p = Path().apply {
            moveTo(3f, 14.2f)
            quadTo(12f, 7.5f, 21f, 14.2f)
            lineTo(19.2f, 16.5f)
            quadTo(16.8f, 14.6f, 15.2f, 14.3f)
            lineTo(14.5f, 12.3f)
            quadTo(12f, 11.7f, 9.5f, 12.3f)
            lineTo(8.8f, 14.3f)
            quadTo(7.2f, 14.6f, 4.8f, 16.5f)
            close()
          }
          canvas.drawPath(p, strokePaint)
        }

        Kind.MINIMIZE -> {
          val p = Path().apply {
            moveTo(6f, 9f)
            lineTo(12f, 15f)
            lineTo(18f, 9f)
          }
          canvas.drawPath(p, strokePaint)
        }
      }

      canvas.restore()
    }
  }
}
