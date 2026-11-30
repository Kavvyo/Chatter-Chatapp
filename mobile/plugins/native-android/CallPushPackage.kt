package com.kavindu.chatter

import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.uimanager.ViewManager

@DoNotStrip
class CallPushModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  init {
    CallPushBridge.attachReactContext(reactContext)
  }

  override fun getName(): String = "CallPushModule"

  @ReactMethod
  @DoNotStrip
  fun consumePendingCallActions(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingCallActions())
    } catch (t: Throwable) {
      promise.reject("CALL_PUSH_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun shouldBypassInitialBiometricLock(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.shouldBypassInitialBiometricLock())
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun showIncomingCallUi(data: ReadableMap) {
    try {
      val callerId = if (data.hasKey("callerId") && !data.isNull("callerId")) data.getString("callerId").orEmpty() else ""
      if (callerId.isBlank()) return
      val callerName = if (data.hasKey("callerName") && !data.isNull("callerName")) data.getString("callerName").orEmpty() else "Incoming Caller"
      val callerAvatar = if (data.hasKey("callerAvatar") && !data.isNull("callerAvatar")) data.getString("callerAvatar").orEmpty() else ""
      val callType = if (data.hasKey("callType") && !data.isNull("callType")) data.getString("callType").orEmpty() else "video"
      val callId = if (data.hasKey("callId") && !data.isNull("callId")) data.getString("callId").orEmpty() else ""
      val token = if (data.hasKey("token") && !data.isNull("token")) data.getString("token").orEmpty() else ""
      val livekitUrl = if (data.hasKey("url") && !data.isNull("url")) data.getString("url").orEmpty() else ""
      val sentAtMs = if (data.hasKey("sentAt") && !data.isNull("sentAt")) data.getDouble("sentAt").toLong() else System.currentTimeMillis()
      val callerPrivacy = if (data.hasKey("callerScreenshotPrivacy") && !data.isNull("callerScreenshotPrivacy")) {
        data.getBoolean("callerScreenshotPrivacy")
      } else {
        true
      }

      CallPushBridge.showIncomingCall(
        context = reactContext,
        callerId = callerId,
        callerName = callerName,
        callerAvatar = callerAvatar,
        callType = callType,
        callId = callId,
        token = token,
        livekitUrl = livekitUrl,
        sentAtMs = sentAtMs,
        callerScreenshotPrivacy = callerPrivacy,
      )
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun dismissIncomingCallUi(callId: String?) {
    CallPushBridge.dismissIncomingCall(reactContext, callId)
  }

  @ReactMethod
  @DoNotStrip
  fun addListener(eventName: String) {
    if (eventName == "onNativeCallAction" || eventName == "onNativeIncomingCall") {
      CallPushBridge.setListenerReady(true)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun removeListeners(count: Int) {
    if (count > 0) {
      CallPushBridge.setListenerReady(false)
    }
  }
}

@DoNotStrip
class CallPushPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(CallPushModule(reactContext), AppUpdaterModule(reactContext))

  override fun createViewManagers(
    reactContext: ReactApplicationContext,
  ): List<ViewManager<in Nothing, in Nothing>> = emptyList()
}
