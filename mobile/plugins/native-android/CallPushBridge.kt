package com.kavindu.chatter

import android.app.Activity
import android.app.Application
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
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

  fun dismissIncomingCall(context: Context, callId: String? = null) {
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    activeIncomingCallId = null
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
      )
    )
  }
}
