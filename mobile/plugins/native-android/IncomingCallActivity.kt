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
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class IncomingCallActivity : Activity() {
  private var callerId: String = ""
  private var callerName: String = "Unknown"
  private var callerAvatar: String = ""
  private var callType: String = "video"
  private var callId: String = ""
  private var callToken: String = ""
  private var livekitUrl: String = ""
  private var sentAtMs: Long = 0L
  private var callerScreenshotPrivacy: Boolean = true

  private val mainHandler = Handler(Looper.getMainLooper())
  private val autoDismissRunnable = Runnable {
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null })
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    extractExtras(intent)
    applyLockScreenFlags()
    CallPushBridge.setActiveIncomingActivity(this)
    buildUi()

    // Failsafe timeout after 55s if caller disconnects silently
    mainHandler.removeCallbacks(autoDismissRunnable)
    mainHandler.postDelayed(autoDismissRunnable, 55_000L)
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    if (intent != null) {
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
      finishAndRemoveTask()
    } else {
      finish()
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
    window.statusBarColor = Color.parseColor("#0B141A")
    window.navigationBarColor = Color.parseColor("#0B141A")
    if (callerScreenshotPrivacy) {
      window.setFlags(
        WindowManager.LayoutParams.FLAG_SECURE,
        WindowManager.LayoutParams.FLAG_SECURE
      )
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
  }

  private fun extractExtras(src: Intent?) {
    if (src == null) return
    callerId = src.getStringExtra(CallPushBridge.EXTRA_CALLER_ID)?.trim().orEmpty()
    callerName = src.getStringExtra(CallPushBridge.EXTRA_CALLER_NAME)?.trim().orEmpty().ifEmpty { "Unknown" }
    callerAvatar = src.getStringExtra(CallPushBridge.EXTRA_CALLER_AVATAR)?.trim().orEmpty()
    callType = src.getStringExtra(CallPushBridge.EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" }
    callId = src.getStringExtra(CallPushBridge.EXTRA_CALL_ID)?.trim().orEmpty()
    callToken = src.getStringExtra(CallPushBridge.EXTRA_CALL_TOKEN)?.trim().orEmpty()
    livekitUrl = src.getStringExtra(CallPushBridge.EXTRA_CALL_URL)?.trim().orEmpty()
    sentAtMs = src.getLongExtra(CallPushBridge.EXTRA_CALL_SENT_AT, 0L)
    callerScreenshotPrivacy = src.getBooleanExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, true)
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).toInt()

  private fun buildUi() {
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setBackgroundColor(Color.parseColor("#0B141A"))
      setPadding(dp(28), dp(72), dp(28), dp(56))
    }

    val isVoiceCall = callType == "audio" || callType == "voice"
    val badge = TextView(this).apply {
      text = if (isVoiceCall) "CHATTER VOICE CALL" else "CHATTER VIDEO CALL"
      setTextColor(Color.parseColor("#34D399"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      letterSpacing = 0.14f
      setPadding(dp(14), dp(7), dp(14), dp(7))
      background = GradientDrawable().apply {
        setColor(Color.parseColor("#132A24"))
        cornerRadius = dp(99).toFloat()
        setStroke(dp(1), Color.parseColor("#1F4D3F"))
      }
    }
    root.addView(badge, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))

    val avatarSize = dp(128)
    val avatarFrame = FrameLayout(this).apply {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor("#182530"))
        setStroke(dp(3), Color.parseColor("#10B981"))
      }
    }
    val initialsView = TextView(this).apply {
      text = callerName.trim().take(1).uppercase().ifEmpty { "?" }
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 44f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
    }
    val avatarImage = ImageView(this).apply {
      scaleType = ImageView.ScaleType.CENTER_CROP
    }
    avatarFrame.addView(initialsView, FrameLayout.LayoutParams(avatarSize, avatarSize))
    avatarFrame.addView(avatarImage, FrameLayout.LayoutParams(avatarSize, avatarSize))

    root.addView(avatarFrame, LinearLayout.LayoutParams(avatarSize, avatarSize).apply {
      topMargin = dp(40)
    })

    if (callerAvatar.startsWith("http://") || callerAvatar.startsWith("https://")) {
      loadCircularAvatar(callerAvatar, avatarImage, initialsView)
    }

    val nameView = TextView(this).apply {
      text = callerName
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      maxLines = 2
    }
    root.addView(nameView, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(24)
    })

    val isVoiceSubtitle = callType == "audio" || callType == "voice"
    val subtitleView = TextView(this).apply {
      text = if (isVoiceSubtitle) "Incoming voice call…" else "Incoming video call…"
      setTextColor(Color.parseColor("#9CA3AF"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      gravity = Gravity.CENTER
    }
    root.addView(subtitleView, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(8)
    })

    // Flexible spacer pushing buttons toward bottom thumb zone
    root.addView(LinearLayout(this), LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      0,
      1f
    ))

    val buttonsRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }

    val declineCol = createCallActionButton(
      symbol = "✕",
      label = "Decline",
      bgHex = "#EF4444"
    ) {
      onDeclineClicked()
    }

    val acceptCol = createCallActionButton(
      symbol = "✓",
      label = "Accept",
      bgHex = "#10B981"
    ) {
      onAcceptClicked()
    }

    buttonsRow.addView(declineCol, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      marginEnd = dp(56)
    })
    buttonsRow.addView(acceptCol, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))

    root.addView(buttonsRow, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ))

    setContentView(root)
  }

  private fun createCallActionButton(
    symbol: String,
    label: String,
    bgHex: String,
    onClick: () -> Unit,
  ): LinearLayout {
    val col = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setOnClickListener { onClick() }
    }
    val btnSize = dp(74)
    val circle = TextView(this).apply {
      text = symbol
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor(bgHex))
      }
      isClickable = false
    }
    val caption = TextView(this).apply {
      text = label
      setTextColor(Color.parseColor("#E5E7EB"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      gravity = Gravity.CENTER
    }
    col.addView(circle, LinearLayout.LayoutParams(btnSize, btnSize))
    col.addView(caption, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply {
      topMargin = dp(10)
    })
    return col
  }

  private fun onDeclineClicked() {
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null })
    if (callerId.isNotEmpty()) {
      CallPushBridge.dispatchAction(
        NativeCallActionPayload(
          action = "decline",
          callerId = callerId,
          callerName = callerName,
          callerAvatar = callerAvatar,
          callType = callType,
          callId = callId,
        )
      )
    }
    finishAndRemoveTaskSafely()
  }

  private fun onAcceptClicked() {
    CallPushBridge.dismissIncomingCall(this, callId.ifEmpty { null })

    val launchMain = {
      val launchIntent = Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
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
      }
      startActivity(launchIntent)
      finishAndRemoveTaskSafely()
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
      if (km.isKeyguardLocked) {
        km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
          override fun onDismissSucceeded() {
            launchMain()
          }
          override fun onDismissCancelled() {
            launchMain()
          }
          override fun onDismissError() {
            launchMain()
          }
        })
        return
      }
    }
    launchMain()
  }

  private fun loadCircularAvatar(urlStr: String, target: ImageView, initialsFallback: TextView) {
    val executor = Executors.newSingleThreadExecutor()
    executor.execute {
      try {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
          connectTimeout = 4000
          readTimeout = 4000
          doInput = true
        }
        conn.connect()
        conn.inputStream.use { stream ->
          val raw = BitmapFactory.decodeStream(stream) ?: return@execute
          val circular = toCircularBitmap(raw)
          runOnUiThread {
            if (!isFinishing && !isDestroyed) {
              target.setImageBitmap(circular)
              initialsFallback.visibility = android.view.View.GONE
            }
          }
        }
      } catch (_: Throwable) {
      } finally {
        executor.shutdown()
      }
    }
  }

  private fun toCircularBitmap(bitmap: Bitmap): Bitmap {
    val size = minOf(bitmap.width, bitmap.height)
    val x = (bitmap.width - size) / 2
    val y = (bitmap.height - size) / 2
    val squared = Bitmap.createBitmap(bitmap, x, y, size, size)
    val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(output)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    val rect = Rect(0, 0, size, size)
    canvas.drawARGB(0, 0, 0, 0)
    canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
    paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
    canvas.drawBitmap(squared, rect, rect, paint)
    return output
  }
}
