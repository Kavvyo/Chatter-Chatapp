package com.kavindu.chatter

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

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

  private val mainHandler = Handler(Looper.getMainLooper())
  private val autoDismissRunnable = Runnable {
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null })
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    @Suppress("DEPRECATION")
    overridePendingTransition(0, 0)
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
    }
  }

  override fun onDestroy() {
    mainHandler.removeCallbacks(autoDismissRunnable)
    CallPushBridge.clearActiveIncomingActivity(this)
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
    // Always protect incoming call screens from screenshots, screen recording, and screen sharing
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

  /**
   * Mirrors `IncomingCallModal.tsx` + `CallFullScreenBackdrop.tsx`:
   * full-bleed darkened caller portrait backdrop, centered top header ("Chatter Audio/Video..." + Name),
   * and bottom left/right circular Decline (#ff3b30) & Accept (#34c759) controls.
   */
  private fun buildUi() {
    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.parseColor("#111827"))
    }

    // Subtle portrait silhouette/initial placeholder while remote avatar loads (or if user has no avatar)
    val fallbackContainer = FrameLayout(this).apply {
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(
          Color.parseColor("#1F2937"),
          Color.parseColor("#111827"),
          Color.parseColor("#0B1120")
        )
      )
    }
    val fallbackAvatarCircle = TextView(this).apply {
      text = callerName.trim().take(1).uppercase().ifEmpty { "?" }
      setTextColor(Color.argb(185, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 64f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor("#334155"))
      }
    }
    val emblemSize = dp(156)
    fallbackContainer.addView(
      fallbackAvatarCircle,
      FrameLayout.LayoutParams(emblemSize, emblemSize, Gravity.CENTER)
    )
    root.addView(
      fallbackContainer,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
    )

    // Full-screen cover portrait matching CallFullScreenBackdrop
    val backdropImage = ImageView(this).apply {
      scaleType = ImageView.ScaleType.CENTER_CROP
      alpha = 0f
    }
    root.addView(
      backdropImage,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
    )

    if (callerAvatar.startsWith("http://") || callerAvatar.startsWith("https://")) {
      loadFullScreenAvatar(callerAvatar, backdropImage)
    }

    // Uniform 50% black dim overlay matching styles.overallDim
    val overallDim = View(this).apply {
      setBackgroundColor(Color.argb(128, 0, 0, 0))
    }
    root.addView(
      overallDim,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
    )

    val isVoiceCall = callType == "audio" || callType == "voice"

    // Centered top header matching CallFullScreenBackdrop.topHeader (top: 66dp, horizontal: 28dp)
    val topHeader = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }

    val subtitleRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }
    val signalView = SignalBarsIconView(this)
    val subtitleText = TextView(this).apply {
      text = if (isVoiceCall) "Chatter Audio..." else "Chatter Video..."
      setTextColor(Color.argb(209, 255, 255, 255))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      letterSpacing = 0.01f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(4f), 0f, dpF(1f), Color.argb(115, 0, 0, 0))
    }
    subtitleRow.addView(signalView, LinearLayout.LayoutParams(dp(15), dp(12)).apply {
      marginEnd = dp(8)
    })
    subtitleRow.addView(subtitleText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))
    topHeader.addView(subtitleRow, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))

    val nameText = TextView(this).apply {
      text = callerName
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 32f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setShadowLayer(dpF(8f), 0f, dpF(2f), Color.argb(128, 0, 0, 0))
    }
    topHeader.addView(nameText, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(6)
    })

    val topHeaderLp = FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.TOP
    ).apply {
      leftMargin = dp(28)
      rightMargin = dp(28)
      topMargin = dp(66)
    }
    root.addView(topHeader, topHeaderLp)

    // Bottom action area matching IncomingCallModal.bottomArea (horizontal: 46dp, bottom: 56dp)
    val bottomArea = FrameLayout(this).apply {
      setPadding(dp(46), 0, dp(46), dp(56))
    }

    val primaryRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }

    val declineCol = createCallActionButton(
      iconMode = CallButtonIconView.Mode.DECLINE,
      label = "Decline",
      bgHex = "#FF3B30"
    ) {
      onDeclineClicked()
    }

    val acceptCol = createCallActionButton(
      iconMode = if (isVoiceCall) CallButtonIconView.Mode.ACCEPT_AUDIO else CallButtonIconView.Mode.ACCEPT_VIDEO,
      label = "Accept",
      bgHex = "#34C759"
    ) {
      onAcceptClicked()
    }

    val colWidth = dp(78)
    primaryRow.addView(declineCol, LinearLayout.LayoutParams(colWidth, LinearLayout.LayoutParams.WRAP_CONTENT))
    primaryRow.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
    primaryRow.addView(acceptCol, LinearLayout.LayoutParams(colWidth, LinearLayout.LayoutParams.WRAP_CONTENT))

    bottomArea.addView(primaryRow, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.BOTTOM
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
      topHeaderLp.topMargin = dp(48) + topInset
      topHeader.layoutParams = topHeaderLp
      bottomArea.setPadding(dp(46), 0, dp(46), dp(56) + bottomInset)
      insets
    }

    setContentView(root)
  }

  private fun createCallActionButton(
    iconMode: CallButtonIconView.Mode,
    label: String,
    bgHex: String,
    onClick: () -> Unit,
  ): LinearLayout {
    val col = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      isClickable = true
      isFocusable = true
      setOnClickListener { onClick() }
    }
    val btnSize = dp(70)
    val circleFrame = FrameLayout(this).apply {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor(bgHex))
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
        elevation = dpF(10f)
      }
      isClickable = false
    }
    val iconSize = dp(28)
    val iconView = CallButtonIconView(this, iconMode)
    circleFrame.addView(iconView, FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER))

    val caption = TextView(this).apply {
      text = label
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      gravity = Gravity.CENTER
      setShadowLayer(dpF(3f), 0f, dpF(1f), Color.argb(115, 0, 0, 0))
    }

    col.addView(circleFrame, LinearLayout.LayoutParams(btnSize, btnSize))
    col.addView(caption, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(10)
    })
    return col
  }

  private fun onDeclineClicked() {
    if (actionHandled) return
    actionHandled = true

    CallPushBridge.cancelNotificationOnly(this, callId.ifEmpty { null })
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

    CallPushBridge.markAcceptInitiated(callId)
    CallPushBridge.promoteIncomingToActiveFgs(
      context = applicationContext,
      callerName = callerName,
      callType = callType,
      callId = callId.ifEmpty { null },
    )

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
    if (callerId.isNotEmpty()) {
      // Immediately signal accept over native HTTP at tap-time (0ms) so caller transitions to Connecting right away
      CallPushBridge.sendNativeCallSignal(
        context = applicationContext,
        action = "accept",
        callerId = callerId,
        callId = callId,
        signalToken = signalToken,
      )
      CallPushBridge.stageAcceptedCall(acceptPayload)
    }

    // Launch MainActivity IMMEDIATELY over the lock screen (just like WhatsApp/Signal) —
    // MainActivity enables setShowWhenLocked(true) during the active call and clears it when the call ends!
    val launchIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(CallPushBridge.EXTRA_CALL_ACTION, "accept")
      putExtra(CallPushBridge.EXTRA_CALLER_ID, callerId)
      putExtra(CallPushBridge.EXTRA_CALLER_NAME, callerName)
      putExtra(CallPushBridge.EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(CallPushBridge.EXTRA_CALL_TYPE, callType)
      putExtra(CallPushBridge.EXTRA_CALL_ID, callId)
      putExtra(CallPushBridge.EXTRA_CALL_TOKEN, callToken)
      putExtra(CallPushBridge.EXTRA_CALL_URL, livekitUrl)
      putExtra(CallPushBridge.EXTRA_CALL_SENT_AT, sentAtMs)
      putExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
      putExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN, signalToken)
    }
    try {
      startActivity(launchIntent)
    } catch (_: Throwable) {
    }
    finishAndRemoveTaskSafely()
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

  private fun loadFullScreenAvatar(urlStr: String, target: ImageView) {
    val cacheFile = avatarCacheFile(urlStr)
    var renderedCached = false
    if (cacheFile.exists() && cacheFile.length() > 0L) {
      try {
        val cachedBmp = BitmapFactory.decodeFile(cacheFile.absolutePath)
        if (cachedBmp != null) {
          target.setImageBitmap(cachedBmp)
          target.alpha = 1f
          renderedCached = true
          // Fresh cache (<24h) -> 0ms instant portrait, zero network needed!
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
        val raw: Bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return@execute
        runOnUiThread {
          if (!isFinishing && !isDestroyed) {
            target.setImageBitmap(raw)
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

      paint.color = Color.argb(230, 52, 211, 153)
      val heights = floatArrayOf(0.45f, 0.72f, 1.0f)
      var x = 0f
      for (ratio in heights) {
        val bh = h * ratio
        canvas.drawRoundRect(RectF(x, h - bh, x + barW, h), r, r, paint)
        x += barW + gap
      }
    }
  }

  private class CallButtonIconView(context: Context, private val mode: Mode) : View(context) {
    enum class Mode {
      DECLINE,
      ACCEPT_AUDIO,
      ACCEPT_VIDEO,
    }

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val s = minOf(width, height).toFloat()
      val scale = s / 24f
      strokePaint.strokeWidth = 2.0f

      canvas.save()
      canvas.scale(scale, scale)

      val drawPhonePath = {
        val phone = Path().apply {
          moveTo(22f, 16.92f)
          lineTo(22f, 19.92f)
          quadTo(22f, 21.92f, 19.8f, 21.92f)
          cubicTo(11.3f, 21.1f, 3.9f, 13.7f, 2.08f, 4.2f)
          quadTo(2.08f, 2f, 4.08f, 2f)
          lineTo(7.08f, 2f)
          quadTo(8.95f, 2f, 9.25f, 3.72f)
          cubicTo(9.45f, 4.9f, 9.8f, 6.02f, 10.22f, 7.05f)
          quadTo(10.65f, 8.15f, 9.8f, 9.0f)
          lineTo(8.5f, 10.3f)
          cubicTo(9.95f, 12.85f, 12.15f, 15.05f, 14.7f, 16.5f)
          lineTo(16f, 15.2f)
          quadTo(16.85f, 14.35f, 17.95f, 14.78f)
          cubicTo(18.98f, 15.2f, 20.1f, 15.55f, 21.28f, 15.75f)
          quadTo(22.15f, 15.9f, 22f, 16.92f)
          close()
        }
        canvas.drawPath(phone, strokePaint)
      }

      when (mode) {
        Mode.ACCEPT_AUDIO -> {
          drawPhonePath()
        }

        Mode.ACCEPT_VIDEO -> {
          val body = RectF(2f, 6f, 16f, 18f)
          canvas.drawRoundRect(body, 2f, 2f, strokePaint)
          val lens = Path().apply {
            moveTo(16f, 10.1f)
            lineTo(21.3f, 6.8f)
            quadTo(22f, 6.4f, 22f, 7.2f)
            lineTo(22f, 16.8f)
            quadTo(22f, 17.6f, 21.3f, 17.2f)
            lineTo(16f, 13.9f)
          }
          canvas.drawPath(lens, strokePaint)
        }

        Mode.DECLINE -> {
          drawPhonePath()
          val gapPaint = Paint(strokePaint).apply {
            color = Color.parseColor("#FF3B30")
            strokeWidth = 4.4f
          }
          canvas.drawLine(2f, 2f, 22f, 22f, gapPaint)
          canvas.drawLine(2f, 2f, 22f, 22f, strokePaint)
        }
      }

      canvas.restore()
    }
  }
}
