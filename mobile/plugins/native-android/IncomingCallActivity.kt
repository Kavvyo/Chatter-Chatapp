package com.kavindu.chatter

import android.animation.AnimatorSet
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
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
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.telecom.DisconnectCause
import android.text.TextUtils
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
import androidx.core.graphics.PathParser
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Pure Native Android Incoming Call Screen (Lockscreen / Full-Screen Intent).
 *
 * Matches Chatter's Obsidian Liquid Glass design system (`IncomingCallModal.tsx` + `CallFullScreenBackdrop.tsx`):
 * - Deep neutral obsidian canvas (#0B0D12) with full-bleed darkened caller portrait backdrop
 * - Frosted Liquid Glass status capsule ("Incoming Audio Call" / "Incoming Video Call") + bold name
 * - Frosted Obsidian Liquid Glass bottom dock with Decline (#FF3B30) & pulsing Accept (#22C55E) controls
 * - Crisp Lucide-matched vector glyphs with razor-thin glass hairlines & spring press feedback
 */
class IncomingCallActivity : Activity() {
  private var callerId: String = ""
  private var callerName: String = "Incoming Caller"
  private var callerAvatar: String = ""
  private var callType: String = "video"
  private var callId: String = ""
  private var callToken: String = ""
  private var livekitUrl: String = ""
  private var signalToken: String = ""
  private var sentAtMs: Long = 0L
  private var callerScreenshotPrivacy: Boolean = true
  private var actionHandled: Boolean = false

  private var acceptPulseAnimator: AnimatorSet? = null
  private var ambientBackdrop: AmbientCallBackdropView? = null

  private val mainHandler = Handler(Looper.getMainLooper())
  private val autoDismissRunnable = Runnable {
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null })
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
    actionHandled = false
    extractExtras(intent)
    applyLockScreenFlags()
    CallPushBridge.setActiveIncomingActivity(this)
    buildUi()

    mainHandler.removeCallbacks(autoDismissRunnable)
    mainHandler.postDelayed(autoDismissRunnable, 55_000L)
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    if (intent != null) {
      actionHandled = false
      setIntent(intent)
      extractExtras(intent)
      applyLockScreenFlags()
      buildUi()
      mainHandler.removeCallbacks(autoDismissRunnable)
      mainHandler.postDelayed(autoDismissRunnable, 55_000L)
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    // Do not dismiss the incoming call UI silently while ringing; silence ringtone instead
    CallPushBridge.silenceIncomingRinging(applicationContext)
  }

  override fun onResume() {
    super.onResume()
    ambientBackdrop?.setAnimationPaused(false)
  }

  override fun onPause() {
    ambientBackdrop?.setAnimationPaused(true)
    super.onPause()
  }

  override fun onDestroy() {
    stopAcceptPulse()
    ambientBackdrop?.setAnimationPaused(true)
    mainHandler.removeCallbacks(autoDismissRunnable)
    CallPushBridge.clearActiveIncomingActivity(this)
    super.onDestroy()
  }

  private fun stopAcceptPulse() {
    try {
      acceptPulseAnimator?.cancel()
    } catch (_: Throwable) {
    }
    acceptPulseAnimator = null
  }

  fun finishAndRemoveTaskSafely() {
    stopAcceptPulse()
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        finishAndRemoveTask()
      } else {
        finish()
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
      } else {
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
      }
    } catch (_: Throwable) {
      try {
        finish()
      } catch (_: Throwable) {
      }
    }
  }

  private fun applyLockScreenFlags() {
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
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
    window.setFlags(
      WindowManager.LayoutParams.FLAG_SECURE,
      WindowManager.LayoutParams.FLAG_SECURE
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      setRecentsScreenshotEnabled(false)
    }
  }

  private fun extractExtras(src: Intent?) {
    if (src == null) return
    callerId = src.getStringExtra(CallPushBridge.EXTRA_CALLER_ID)?.trim().orEmpty()
    callerName = src.getStringExtra(CallPushBridge.EXTRA_CALLER_NAME)?.trim().orEmpty()
      .ifEmpty { "Incoming Caller" }
    callerAvatar = src.getStringExtra(CallPushBridge.EXTRA_CALLER_AVATAR)?.trim().orEmpty()
    callType = src.getStringExtra(CallPushBridge.EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" }
    callId = src.getStringExtra(CallPushBridge.EXTRA_CALL_ID)?.trim().orEmpty()
    callToken = src.getStringExtra(CallPushBridge.EXTRA_CALL_TOKEN)?.trim().orEmpty()
    livekitUrl = src.getStringExtra(CallPushBridge.EXTRA_CALL_URL)?.trim().orEmpty()
    signalToken = src.getStringExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN)?.trim().orEmpty()
    sentAtMs = src.getLongExtra(CallPushBridge.EXTRA_CALL_SENT_AT, 0L)
    callerScreenshotPrivacy = src.getBooleanExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, true)
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).toInt()

  private fun dpF(value: Float): Float =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value,
      resources.displayMetrics
    )

  private fun hairlinePx(): Int = maxOf(1, dpF(0.75f).toInt())

  private fun makeGlassDrawable(
    fillColor: Int,
    cornerRadiusDp: Float = 999f,
    strokeColor: Int = Color.argb(38, 255, 255, 255),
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
  private fun attachSpringPress(view: View) {
    view.setOnTouchListener { v, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          v.animate().cancel()
          v.animate().scaleX(0.90f).scaleY(0.90f).setDuration(90L).start()
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          v.animate().cancel()
          v.animate().scaleX(1f).scaleY(1f).setDuration(140L).start()
        }
      }
      false
    }
  }

  private fun buildUi() {
    stopAcceptPulse()
    val screenWidthPx = resources.displayMetrics.widthPixels

    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.parseColor("#0B0D12"))
    }

    // 1. Living profile-derived ambient mesh gradient backdrop (Style A — pure typographic luxury)
    val backdrop = AmbientCallBackdropView(this)
    ambientBackdrop = backdrop
    val initialLookup = CallPaletteCache.getCachedPalette(this, callerId, callerName, callerAvatar)
    backdrop.setPalette(initialLookup.colors, animate = false)
    if (!initialLookup.exactMatch) {
      CallPaletteCache.resolvePaletteAsync(this, callerId, callerName, callerAvatar) { colors ->
        if (!isFinishing && !isDestroyed && ambientBackdrop === backdrop) {
          backdrop.setPalette(colors, animate = true)
        }
      }
    }
    root.addView(
      backdrop,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
    )

    val isVoiceCall = callType == "audio" || callType == "voice"

    // 3. Top Header: Frosted Liquid Glass Status Capsule + Bold Participant Name
    val topHeader = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }

    val statusGlassPill = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(dp(13), dp(6), dp(13), dp(6))
      background = makeGlassDrawable(
        fillColor = Color.argb(150, 16, 19, 25),
        cornerRadiusDp = 999f,
        strokeColor = Color.argb(42, 255, 255, 255),
      )
    }
    val signalView = SignalBarsIconView(this)
    val subtitleText = TextView(this).apply {
      text = if (isVoiceCall) "Incoming Audio Call" else "Incoming Video Call"
      setTextColor(Color.argb(236, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      letterSpacing = 0.01f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    statusGlassPill.addView(signalView, LinearLayout.LayoutParams(dp(14), dp(11)).apply {
      marginEnd = dp(8)
    })
    statusGlassPill.addView(subtitleText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))
    topHeader.addView(statusGlassPill, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))

    val nameText = TextView(this).apply {
      text = callerName
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 32f)
      typeface = Typeface.create("sans-serif", Typeface.BOLD)
      letterSpacing = -0.02f
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(8f), 0f, dpF(2f), Color.argb(120, 0, 0, 0))
    }
    topHeader.addView(nameText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(12)
    })

    // Small circular caller avatar — clean borderless circle
    val avatarSizePx = dp(84)
    val avatarRing = FrameLayout(this).apply {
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
    val avatarInitial = TextView(this).apply {
      text = callerName.trim().take(1).uppercase().ifEmpty { "?" }
      setTextColor(Color.argb(230, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.CENTER
    }
    val avatarPhoto = ImageView(this).apply {
      scaleType = ImageView.ScaleType.CENTER_CROP
      alpha = 0f
    }
    avatarRing.addView(
      avatarInitial,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )
    avatarRing.addView(
      avatarPhoto,
      FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    )
    topHeader.addView(
      avatarRing,
      LinearLayout.LayoutParams(avatarSizePx, avatarSizePx).apply {
        topMargin = dp(22)
      }
    )
    if (callerAvatar.startsWith("http://") || callerAvatar.startsWith("https://")) {
      val expectedUrl = callerAvatar
      CallPaletteCache.loadSmallAvatarBitmapAsync(this, expectedUrl, avatarSizePx) { bmp ->
        if (!isFinishing && !isDestroyed && callerAvatar == expectedUrl) {
          avatarPhoto.setImageBitmap(bmp)
          avatarPhoto.animate().alpha(1f).setDuration(180L).start()
        }
      }
    }

    val topHeaderLp = FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.TOP
    ).apply {
      leftMargin = dp(24)
      rightMargin = dp(24)
      topMargin = dp(74)
    }
    root.addView(topHeader, topHeaderLp)

    // 4. Bottom Frosted Obsidian Liquid Glass Console Dock (exact match to IncomingCallModal.tsx)
    val bottomArea = FrameLayout(this).apply {
      setPadding(dp(22), 0, dp(22), dp(36))
      clipChildren = false
      clipToPadding = false
    }

    val consoleWidthPx = minOf(screenWidthPx - dp(44), dp(340))
    val glassConsole = FrameLayout(this).apply {
      setPadding(dp(30), dp(22), dp(30), dp(22))
      background = makeGlassDrawable(
        fillColor = Color.argb(190, 16, 19, 25),
        cornerRadiusDp = 34f,
        strokeColor = Color.argb(38, 255, 255, 255),
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(8f)
      }
      clipChildren = false
      clipToPadding = false
    }

    val primaryRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      clipChildren = false
      clipToPadding = false
    }

    val declineCol = createCallActionButton(
      iconMode = CallButtonIconView.Mode.DECLINE,
      label = "Decline",
      bgHex = "#FF3B30",
      withPulseRing = false,
    ) {
      onDeclineClicked()
    }

    val acceptCol = createCallActionButton(
      iconMode = if (isVoiceCall) CallButtonIconView.Mode.ACCEPT_AUDIO else CallButtonIconView.Mode.ACCEPT_VIDEO,
      label = "Accept",
      bgHex = "#22C55E",
      withPulseRing = true,
    ) {
      onAcceptClicked()
    }

    val colWidth = dp(86)
    primaryRow.addView(declineCol, LinearLayout.LayoutParams(colWidth, LinearLayout.LayoutParams.WRAP_CONTENT))
    primaryRow.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
    primaryRow.addView(acceptCol, LinearLayout.LayoutParams(colWidth, LinearLayout.LayoutParams.WRAP_CONTENT))

    glassConsole.addView(primaryRow, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.CENTER
    ))

    bottomArea.addView(glassConsole, FrameLayout.LayoutParams(
      consoleWidthPx,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
    ))

    root.addView(bottomArea, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.BOTTOM
    ))

    // Respect system status bar & gesture navigation insets cleanly
    root.setOnApplyWindowInsetsListener { _, insets ->
      @Suppress("DEPRECATION")
      val topInset = insets.systemWindowInsetTop
      @Suppress("DEPRECATION")
      val bottomInset = insets.systemWindowInsetBottom
      topHeaderLp.topMargin = maxOf(topInset + dp(56), dp(74))
      topHeader.layoutParams = topHeaderLp
      bottomArea.setPadding(dp(22), 0, dp(22), maxOf(bottomInset, dp(18)) + dp(22))
      insets
    }

    setContentView(root)
  }

  private fun createCallActionButton(
    iconMode: CallButtonIconView.Mode,
    label: String,
    bgHex: String,
    withPulseRing: Boolean,
    onClick: () -> Unit,
  ): LinearLayout {
    val col = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      clipChildren = false
      clipToPadding = false
    }

    val btnSize = dp(68)
    val wrapSize = dp(74)
    val btnWrap = FrameLayout(this).apply {
      clipChildren = false
      clipToPadding = false
    }

    if (withPulseRing) {
      val pulseRing = View(this).apply {
        background = GradientDrawable().apply {
          shape = GradientDrawable.OVAL
          setColor(Color.parseColor("#22C55E"))
        }
        alpha = 0f
      }
      btnWrap.addView(pulseRing, FrameLayout.LayoutParams(btnSize, btnSize, Gravity.CENTER))
      startAcceptPulse(pulseRing)
    }

    val circleFrame = FrameLayout(this).apply {
      background = makeGlassDrawable(
        fillColor = Color.parseColor(bgHex),
        strokeColor = Color.argb(56, 255, 255, 255),
        oval = true,
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(6f)
      }
      isClickable = true
      isFocusable = true
      setOnClickListener {
        it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        onClick()
      }
    }
    attachSpringPress(circleFrame)

    val iconSize = dp(27)
    val iconView = CallButtonIconView(this, iconMode)
    circleFrame.addView(iconView, FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER))

    btnWrap.addView(circleFrame, FrameLayout.LayoutParams(btnSize, btnSize, Gravity.CENTER))
    col.addView(btnWrap, LinearLayout.LayoutParams(wrapSize, wrapSize))

    val caption = TextView(this).apply {
      text = label
      setTextColor(Color.argb(240, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      letterSpacing = 0.01f
      gravity = Gravity.CENTER
    }
    col.addView(caption, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(8)
    })
    return col
  }

  private fun startAcceptPulse(ringView: View) {
    val scaleX = ObjectAnimator.ofFloat(ringView, View.SCALE_X, 1f, 1.38f).apply {
      duration = 1250L
      repeatCount = ValueAnimator.INFINITE
      interpolator = DecelerateInterpolator(1.6f)
    }
    val scaleY = ObjectAnimator.ofFloat(ringView, View.SCALE_Y, 1f, 1.38f).apply {
      duration = 1250L
      repeatCount = ValueAnimator.INFINITE
      interpolator = DecelerateInterpolator(1.6f)
    }
    val fade = ObjectAnimator.ofFloat(ringView, View.ALPHA, 0.42f, 0f).apply {
      duration = 1250L
      repeatCount = ValueAnimator.INFINITE
      interpolator = DecelerateInterpolator(1.2f)
    }
    acceptPulseAnimator = AnimatorSet().apply {
      playTogether(scaleX, scaleY, fade)
      start()
    }
  }

  private fun onDeclineClicked() {
    if (actionHandled) return
    actionHandled = true

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.endCall(callId.ifEmpty { null }, DisconnectCause.REJECTED)
    }
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null }, markCancelled = true)
    NativeLiveKitEngine.handleRemoteCancelled(applicationContext, callId.ifEmpty { null })
    if (callerId.isNotEmpty()) {
      CallPushBridge.sendNativeCallSignal(
        context = applicationContext,
        action = "decline",
        callerId = callerId,
        callId = callId,
        signalToken = signalToken,
      )
      CallPushBridge.dispatchAction(
        NativeCallActionPayload(
          action = "decline",
          callerId = callerId,
          callerName = callerName,
          callerAvatar = callerAvatar,
          callType = callType,
          callId = callId,
          signalToken = signalToken,
        )
      )
    }
    finishAndRemoveTaskSafely()
  }

  private fun onAcceptClicked() {
    if (actionHandled) return
    actionHandled = true

    val acceptPayload = NativeCallActionPayload(
      action = "accept",
      callerId = callerId,
      callerName = callerName,
      callerAvatar = callerAvatar,
      callType = callType,
      callId = callId,
      token = callToken,
      livekitUrl = livekitUrl,
      sentAtMs = sentAtMs,
      callerScreenshotPrivacy = callerScreenshotPrivacy,
      signalToken = signalToken,
    )
    if (callerId.isNotEmpty() && callId.isNotEmpty()) {
      NativeLiveKitEngine.acceptIncomingCall(this, acceptPayload)
      // ActiveCallActivity dismisses us once its first frame is posted; 350ms fallback ensures cleanup.
      window?.decorView?.postDelayed({
        finishAndRemoveTaskSafely()
      }, 350L)
    } else {
      finishAndRemoveTaskSafely()
    }
  }

  private class SignalBarsIconView(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.FILL
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val w = width.toFloat()
      val h = height.toFloat()
      val barW = w / 5f
      val gap = barW * 0.65f
      val r = barW / 2f

      paint.color = Color.argb(235, 52, 211, 153)
      val heights = floatArrayOf(0.45f, 0.72f, 1.0f)
      var x = 0f
      for (ratio in heights) {
        val bh = h * ratio
        canvas.drawRoundRect(RectF(x, h - bh, x + barW, h), r, r, paint)
        x += barW + gap
      }
    }
  }

  /**
   * Pixel-exact Lucide 24x24 icons (Phone, PhoneOff, Video) via AndroidX [PathParser], matching
   * `IncomingCallModal.tsx`'s `lucide-react-native` icons verbatim (including PhoneOff's
   * top-right -> bottom-left `M 22 2 L 2 22` slash).
   */
  private class CallButtonIconView(context: Context, private val mode: Mode) : View(context) {
    enum class Mode {
      DECLINE,
      ACCEPT_AUDIO,
      ACCEPT_VIDEO,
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

      private const val PHONE =
        "M 13.832 16.568 a 1 1 0 0 0 1.213 -0.303 l 0.355 -0.465 A 2 2 0 0 1 17 15 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -2 2 A 18 18 0 0 1 2 4 a 2 2 0 0 1 2 -2 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -0.8 1.6 l -0.468 0.351 a 1 1 0 0 0 -0.292 1.233 a 14 14 0 0 0 6.392 6.384"

      private const val PHONE_OFF_LOWER =
        "M 10.1 13.9 a 14 14 0 0 0 3.732 2.668 a 1 1 0 0 0 1.213 -0.303 l 0.355 -0.465 A 2 2 0 0 1 17 15 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -2 2 a 18 18 0 0 1 -12.728 -5.272"
      private const val PHONE_OFF_UPPER =
        "M 4.76 13.582 A 18 18 0 0 1 2 4 a 2 2 0 0 1 2 -2 h 3 a 2 2 0 0 1 2 2 v 3 a 2 2 0 0 1 -0.8 1.6 l -0.468 0.351 a 1 1 0 0 0 -0.292 1.233 a 14 14 0 0 0 0.244 0.473"
      private const val PHONE_OFF_SLASH = "M 22 2 L 2 22"

      private const val VIDEO_LENS =
        "M 16 13 l 5.223 3.482 a 0.5 0.5 0 0 0 0.777 -0.416 V 7.87 a 0.5 0.5 0 0 0 -0.752 -0.432 L 16 10.5"
    }

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
      strokeWidth = 2.0f
    }

    private val videoRect = RectF(2f, 6f, 16f, 18f)

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val s = minOf(width, height).toFloat()
      if (s <= 0f) return
      val scale = s / 24f

      canvas.save()
      canvas.scale(scale, scale)

      when (mode) {
        Mode.ACCEPT_AUDIO -> {
          canvas.drawPath(cachedPath(PHONE), strokePaint)
        }

        Mode.ACCEPT_VIDEO -> {
          canvas.drawRoundRect(videoRect, 2f, 2f, strokePaint)
          canvas.drawPath(cachedPath(VIDEO_LENS), strokePaint)
        }

        Mode.DECLINE -> {
          canvas.drawPath(cachedPath(PHONE_OFF_LOWER), strokePaint)
          canvas.drawPath(cachedPath(PHONE_OFF_UPPER), strokePaint)
          canvas.drawPath(cachedPath(PHONE_OFF_SLASH), strokePaint)
        }
      }

      canvas.restore()
    }
  }
}
