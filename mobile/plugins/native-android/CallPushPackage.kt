package com.kavindu.chatter

import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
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
  fun dismissIncomingCallUi(callId: String?) {
    CallPushBridge.dismissIncomingCall(reactContext, callId)
  }

  @ReactMethod
  @DoNotStrip
  fun addListener(eventName: String) {
    if (eventName == "onNativeCallAction") {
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
