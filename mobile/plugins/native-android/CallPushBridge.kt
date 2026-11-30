package com.kavindu.chatter

import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.app.NotificationCompat
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentLinkedQueue

data class NativeCallActionPayload(
  val action: String,
  val callerId: String,
  val callerName: String,
  val callerAvatar: String,
  val callType: String,
  val callId: String,
  val token: String = "",
  val livekitUrl: String = "",
  val sentAtMs: Long = 0L,
  val callerScreenshotPrivacy: Boolean = true,
  val timestampMs: Long = System.currentTimeMillis(),
) {
  fun toWritableMap(): WritableMap {
    val map = Arguments.createMap()
    map.putString("action", action)
    map.putString("callerId", callerId)
    map.putString("callerName", callerName)
    map.putString("callerAvatar", callerAvatar)
    map.putString("callType", callType)
    map.putString("callId", callId)
    map.putString("token", token)
    map.putString("url", livekitUrl)
    map.putDouble("sentAt", sentAtMs.toDouble())
    map.putBoolean("callerScreenshotPrivacy", callerScreenshotPrivacy)
    map.putDouble("timestampMs", timestampMs.toDouble())
    return map
  }
}

@DoNotStrip
object CallPushBridge {
  const val CALL_NOTIFICATION_ID = 9901
  const val CALL_CHANNEL_ID = "incoming_calls_native"
  const val EXTRA_CALL_ACTION = "chatter_call_action"
  const val EXTRA_CALLER_ID = "chatter_caller_id"
  const val EXTRA_CALLER_NAME = "chatter_caller_name"
  const val EXTRA_CALLER_AVATAR = "chatter_caller_avatar"
  const val EXTRA_CALL_TYPE = "chatter_call_type"
  const val EXTRA_CALL_ID = "chatter_call_id"
  const val EXTRA_CALL_TOKEN = "chatter_call_token"
  const val EXTRA_CALL_URL = "chatter_call_url"
  const val EXTRA_CALL_SENT_AT = "chatter_call_sent_at"
  const val EXTRA_CALLER_SCREENSHOT_PRIVACY = "chatter_caller_screenshot_privacy"

  private val pendingActions = ConcurrentLinkedQueue<NativeCallActionPayload>()

  @Volatile
  private var reactContextRef: ReactApplicationContext? = null

  @Volatile
  private var jsListenerReady: Boolean = false

  @Volatile
  private var lifecycleRegistered: Boolean = false

  @Volatile
  private var startedMainActivities: Int = 0

  @Volatile
  var activeIncomingCallId: String? = null

  @Volatile
  private var lastShownCallId: String? = null

  @Volatile
  private var lastShownAtMs: Long = 0L

  @Volatile
  private var lastAcceptActionAtMs: Long = 0L

  @Volatile
  private var activeIncomingActivityRef: WeakReference<IncomingCallActivity>? = null

  @Volatile
  private var lastHandledSignature: String? = null

  @Volatile
  private var lastHandledAtMs: Long = 0L

  fun registerLifecycle(application: Application?) {
    if (application == null || lifecycleRegistered) return
    synchronized(this) {
      if (lifecycleRegistered) return
      lifecycleRegistered = true
      application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
        override fun onActivityStarted(activity: Activity) {
          if (activity is MainActivity) {
            startedMainActivities += 1
          }
        }
        override fun onActivityResumed(activity: Activity) {}
        override fun onActivityPaused(activity: Activity) {}
        override fun onActivityStopped(activity: Activity) {
          if (activity is MainActivity) {
            startedMainActivities = (startedMainActivities - 1).coerceAtLeast(0)
          }
        }
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
        override fun onActivityDestroyed(activity: Activity) {}
      })
    }
  }

  fun isMainActivityInForeground(): Boolean = startedMainActivities > 0

  fun isFullScreenCallsEnabled(context: Context): Boolean {
    val prefs = context.getSharedPreferences("chatter_call_prefs", Context.MODE_PRIVATE)
    return prefs.getBoolean("full_screen_calls_enabled", true)
  }

  fun setActiveIncomingActivity(activity: IncomingCallActivity?) {
    activeIncomingActivityRef = activity?.let { WeakReference(it) }
  }

  fun clearActiveIncomingActivity(activity: IncomingCallActivity) {
    if (activeIncomingActivityRef?.get() === activity) {
      activeIncomingActivityRef = null
    }
  }

  fun attachReactContext(context: ReactApplicationContext) {
    reactContextRef = context
  }

  fun setListenerReady(ready: Boolean) {
    jsListenerReady = ready
  }

  fun shouldBypassInitialBiometricLock(): Boolean {
    val now = System.currentTimeMillis()
    if (now - lastAcceptActionAtMs in 0..8000L) return true
    return pendingActions.any { it.action == "accept" && now - it.timestampMs <= 75_000L }
  }

  fun consumePendingCallActions(): WritableArray {
    jsListenerReady = true
    val arr = Arguments.createArray()
    val now = System.currentTimeMillis()
    while (true) {
      val item = pendingActions.poll() ?: break
      // Ignore stale call actions older than 75 seconds on cold restart
      if (now - item.timestampMs <= 75_000L) {
        arr.pushMap(item.toWritableMap())
      }
    }
    return arr
  }

  fun emitIncomingCallToJs(payload: NativeCallActionPayload): Boolean {
    val ctx = reactContextRef ?: return false
    if (!jsListenerReady || !ctx.hasActiveReactInstance()) return false
    ctx.runOnUiQueueThread {
      try {
        if (jsListenerReady && ctx.hasActiveReactInstance()) {
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeIncomingCall", payload.toWritableMap())
        }
      } catch (_: Throwable) {
      }
    }
    return true
  }

  fun showIncomingCall(
    context: Context,
    callerId: String,
    callerName: String,
    callerAvatar: String,
    callType: String,
    callId: String,
    token: String = "",
    livekitUrl: String = "",
    sentAtMs: Long = 0L,
    callerScreenshotPrivacy: Boolean = true,
  ) {
    if (callerId.isEmpty()) return

    val resolvedType = if (callType == "audio" || callType == "voice") "voice" else "video"
    val resolvedName = callerName.ifBlank { "Incoming Caller" }
    val resolvedCallId = callId.ifBlank { callerId }
    val now = System.currentTimeMillis()

    // Deduplicate when both Socket.IO and FCM deliver the same room invitation
    if (resolvedCallId == lastShownCallId && now - lastShownAtMs < 15_000L) {
      return
    }
    lastShownCallId = resolvedCallId
    lastShownAtMs = now
    activeIncomingCallId = resolvedCallId

    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    ensureIncomingCallChannel(nm)

    val fullScreenIntent = Intent(context, IncomingCallActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_NO_USER_ACTION or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALL_TOKEN, token)
      putExtra(EXTRA_CALL_URL, livekitUrl)
      putExtra(EXTRA_CALL_SENT_AT, sentAtMs)
      putExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
    }

    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val fullScreenPi = PendingIntent.getActivity(context, 9901, fullScreenIntent, piFlags)

    val acceptIntent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(EXTRA_CALL_ACTION, "accept")
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALL_TOKEN, token)
      putExtra(EXTRA_CALL_URL, livekitUrl)
      putExtra(EXTRA_CALL_SENT_AT, sentAtMs)
      putExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
    }
    val acceptPi = PendingIntent.getActivity(context, 9902, acceptIntent, piFlags)

    val declineIntent = Intent(context, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_DECLINE_CALL
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
    }
    val declinePi = PendingIntent.getBroadcast(context, 9903, declineIntent, piFlags)

    val subtitle = if (resolvedType == "voice") "Incoming voice call…" else "Incoming video call…"
    val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
      ?: android.R.drawable.sym_call_incoming

    val builder = NotificationCompat.Builder(context, CALL_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(resolvedName)
      .setContentText(subtitle)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setOngoing(true)
      .setAutoCancel(false)
      .setTimeoutAfter(55_000L)
      .setContentIntent(fullScreenPi)
      .addAction(0, "Decline", declinePi)
      .addAction(0, "Accept", acceptPi)

    val fullScreenEnabled = isFullScreenCallsEnabled(context)
    if (fullScreenEnabled) {
      builder.setFullScreenIntent(fullScreenPi, true)
    }

    val notification = builder.build().apply {
      flags = flags or Notification.FLAG_INSISTENT
    }
    nm.notify(CALL_NOTIFICATION_ID, notification)

    // Over unlocked third-party apps on Android 10+, OS turns fullScreenIntent into a top banner
    // unless Display Over Other Apps (SYSTEM_ALERT_WINDOW) is granted and we start the Activity directly.
    val canDirectLaunchOverApps =
      Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(context)
    if (fullScreenEnabled && canDirectLaunchOverApps) {
      try {
        context.startActivity(fullScreenIntent)
      } catch (_: Throwable) {
      }
    }
  }

  private fun ensureIncomingCallChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val existing = nm.getNotificationChannel(CALL_CHANNEL_ID)
    if (existing != null) return

    val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()

    val channel = NotificationChannel(
      CALL_CHANNEL_ID,
      "Incoming Calls (Full Screen)",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Full-screen incoming voice and video call alerts"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      enableVibration(true)
      vibrationPattern = longArrayOf(0, 600, 400, 600)
      setSound(ringtoneUri, attrs)
      setBypassDnd(true)
    }
    nm.createNotificationChannel(channel)
  }

  fun dismissIncomingCall(context: Context, callId: String? = null) {
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    activeIncomingCallId = null
    if (callId.isNullOrBlank() || callId == lastShownCallId) {
      lastShownCallId = null
    }
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.cancel(CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
    try {
      val act = activeIncomingActivityRef?.get()
      if (act != null && !act.isFinishing && !act.isDestroyed) {
        act.runOnUiThread {
          try {
            act.finishAndRemoveTaskSafely()
          } catch (_: Throwable) {
            try {
              act.finish()
            } catch (_: Throwable) {
            }
          }
        }
      }
    } catch (_: Throwable) {
    }
  }

  fun dispatchAction(payload: NativeCallActionPayload) {
    val sig = "${payload.action}:${payload.callerId}:${payload.callId}"
    val now = System.currentTimeMillis()
    if (sig == lastHandledSignature && now - lastHandledAtMs < 3500L) {
      return
    }
    lastHandledSignature = sig
    lastHandledAtMs = now
    if (payload.action == "accept") {
      lastAcceptActionAtMs = now
    }

    val ctx = reactContextRef
    if (jsListenerReady && ctx != null && ctx.hasActiveReactInstance()) {
      ctx.runOnUiQueueThread {
        try {
          if (jsListenerReady && ctx.hasActiveReactInstance()) {
            ctx
              .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
              .emit("onNativeCallAction", payload.toWritableMap())
          } else if (payload.action == "accept") {
            pendingActions.add(payload)
          }
        } catch (_: Throwable) {
          if (payload.action == "accept") {
            pendingActions.add(payload)
          }
        }
      }
    } else if (payload.action == "accept") {
      // Only queue "accept" across cold start so an old "decline" doesn't fire later
      pendingActions.add(payload)
    }
  }

  fun handleCallIntent(context: Context, intent: Intent?) {
    if (intent == null) return
    val action = intent.getStringExtra(EXTRA_CALL_ACTION)?.trim().orEmpty()
    if (action.isEmpty()) return

    val callerId = intent.getStringExtra(EXTRA_CALLER_ID)?.trim().orEmpty()
    if (callerId.isEmpty()) return

    val callerName = intent.getStringExtra(EXTRA_CALLER_NAME)?.trim().orEmpty().ifEmpty { "Unknown" }
    val callerAvatar = intent.getStringExtra(EXTRA_CALLER_AVATAR)?.trim().orEmpty()
    val callType = intent.getStringExtra(EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" }
    val callId = intent.getStringExtra(EXTRA_CALL_ID)?.trim().orEmpty()
    val token = intent.getStringExtra(EXTRA_CALL_TOKEN)?.trim().orEmpty()
    val livekitUrl = intent.getStringExtra(EXTRA_CALL_URL)?.trim().orEmpty()
    val sentAtMs = intent.getLongExtra(EXTRA_CALL_SENT_AT, 0L)
    val callerScreenshotPrivacy = intent.getBooleanExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, true)

    intent.removeExtra(EXTRA_CALL_ACTION)
    dismissIncomingCall(context, callId.ifEmpty { null })

    dispatchAction(
      NativeCallActionPayload(
        action = action,
        callerId = callerId,
        callerName = callerName,
        callerAvatar = callerAvatar,
        callType = callType,
        callId = callId,
        token = token,
        livekitUrl = livekitUrl,
        sentAtMs = sentAtMs,
        callerScreenshotPrivacy = callerScreenshotPrivacy,
      )
    )
  }
}
