package com.kavindu.chatter

import android.util.Log
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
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
  fun consumePendingPrewarmCall(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingPrewarmCall())
    } catch (_: Throwable) {
      promise.resolve(null)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun getCachedRegionalUrl(rawUrl: String?, promise: Promise) {
    try {
      promise.resolve(CallPushBridge.getCachedRegionalUrl(rawUrl))
    } catch (_: Throwable) {
      promise.resolve("")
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
  fun syncSessionConfig(data: ReadableMap) {
    try {
      val apiUrl = if (data.hasKey("apiUrl") && !data.isNull("apiUrl")) data.getString("apiUrl") else null
      val authCookie = if (data.hasKey("authCookie") && !data.isNull("authCookie")) data.getString("authCookie") else null
      val autoClearOnClose = if (data.hasKey("autoClearOnClose") && !data.isNull("autoClearOnClose")) data.getBoolean("autoClearOnClose") else null
      val muteAllNotifications = if (data.hasKey("muteAllNotifications") && !data.isNull("muteAllNotifications")) data.getBoolean("muteAllNotifications") else null
      val appPreset = if (data.hasKey("appPreset") && !data.isNull("appPreset")) data.getString("appPreset") else null
      val disguiseNotificationsAsNotes =
        if (data.hasKey("disguiseNotificationsAsNotes") && !data.isNull("disguiseNotificationsAsNotes")) {
          data.getBoolean("disguiseNotificationsAsNotes")
        } else {
          null
        }
      val disguiseCallsAsNotes =
        if (data.hasKey("disguiseCallsAsNotes") && !data.isNull("disguiseCallsAsNotes")) {
          data.getBoolean("disguiseCallsAsNotes")
        } else {
          null
        }
      CallPushBridge.syncSessionConfig(
        context = reactContext,
        apiUrl = apiUrl,
        authCookie = authCookie,
        autoClearOnClose = autoClearOnClose,
        muteAllNotifications = muteAllNotifications,
        appPreset = appPreset,
        disguiseNotificationsAsNotes = disguiseNotificationsAsNotes,
        disguiseCallsAsNotes = disguiseCallsAsNotes,
      )
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun consumePendingAutoClearBefore(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingAutoClearBeforeIso(reactContext))
    } catch (_: Throwable) {
      promise.resolve("")
    }
  }

  @ReactMethod
  @DoNotStrip
  fun consumePendingBackgroundVoices(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingBackgroundVoices(reactContext))
    } catch (_: Throwable) {
      promise.resolve(com.facebook.react.bridge.Arguments.createArray())
    }
  }

  @ReactMethod
  @DoNotStrip
  fun consumePendingBackgroundMessages(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingBackgroundMessages(reactContext))
    } catch (_: Throwable) {
      promise.resolve(com.facebook.react.bridge.Arguments.createArray())
    }
  }

  @ReactMethod
  @DoNotStrip
  fun consumePendingOpenChatPeerId(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.consumePendingOpenChatPeerId())
    } catch (_: Throwable) {
      promise.resolve("")
    }
  }

  @ReactMethod
  @DoNotStrip
  fun clearChatNotifications(peerId: String?) {
    try {
      CallPushBridge.clearChatNotifications(reactContext, peerId)
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun markExternalActivityOpen(durationMs: Double) {
    try {
      val safeMs = if (durationMs > 0) durationMs.toLong() else 120_000L
      CallPushBridge.markIgnoringExternalActivityTemporarily(reactContext, safeMs)
    } catch (_: Throwable) {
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
      val signalToken = if (data.hasKey("signalToken") && !data.isNull("signalToken")) data.getString("signalToken").orEmpty() else ""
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
        signalToken = signalToken,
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
  fun startCallForegroundService(data: ReadableMap) {
    try {
      val callerName = if (data.hasKey("callerName") && !data.isNull("callerName")) {
        data.getString("callerName").orEmpty()
      } else {
        "Chatter Call"
      }
      val callType = if (data.hasKey("callType") && !data.isNull("callType")) {
        data.getString("callType").orEmpty()
      } else {
        "voice"
      }
      val callStatus = if (data.hasKey("callStatus") && !data.isNull("callStatus")) {
        data.getString("callStatus").orEmpty()
      } else {
        "connecting"
      }
      val isMicMuted = data.hasKey("isMicMuted") && !data.isNull("isMicMuted") && data.getBoolean("isMicMuted")
      val hasCamera = data.hasKey("hasCamera") && !data.isNull("hasCamera") && data.getBoolean("hasCamera")
      val connectedAtMs = if (data.hasKey("connectedAtMs") && !data.isNull("connectedAtMs")) {
        data.getDouble("connectedAtMs").toLong()
      } else {
        0L
      }
      CallPushBridge.startCallForegroundService(
        context = reactContext,
        callerName = callerName,
        callType = callType,
        callStatus = callStatus,
        isMicMuted = isMicMuted,
        hasCamera = hasCamera,
        connectedAtMs = connectedAtMs,
      )
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun stopCallForegroundService() {
    try {
      CallPushBridge.stopCallForegroundService(reactContext)
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun waitForCallForegroundServiceReady(timeoutMs: Double, promise: Promise) {
    try {
      val safeMs = if (timeoutMs > 0) timeoutMs.toLong() else 350L
      CallPushBridge.waitForOngoingCallFgsReady(safeMs) { ready ->
        promise.resolve(ready)
      }
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun getCurrentNetworkTransport(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.getCurrentNetworkTransport(reactContext))
    } catch (_: Throwable) {
      promise.resolve("unknown")
    }
  }

  @ReactMethod
  @DoNotStrip
  fun updateCallPipState(data: ReadableMap) {
    try {
      val active = data.hasKey("active") && !data.isNull("active") && data.getBoolean("active")
      val callType = if (data.hasKey("callType") && !data.isNull("callType")) data.getString("callType").orEmpty() else "video"
      val isMicMuted = data.hasKey("isMicMuted") && !data.isNull("isMicMuted") && data.getBoolean("isMicMuted")
      val isCameraOff = data.hasKey("isCameraOff") && !data.isNull("isCameraOff") && data.getBoolean("isCameraOff")
      CallPushBridge.updateCallPipState(
        active = active,
        callType = callType,
        isMicMuted = isMicMuted,
        isCameraOff = isCameraOff,
      )
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun enterSystemPip(promise: Promise) {
    try {
      promise.resolve(CallPushBridge.enterSystemPipFromJs())
    } catch (_: Throwable) {
      promise.resolve(false)
    }
  }

  // ---- Pure Native Android LiveKit Engine (Tier 3 Option A1) ----

  @ReactMethod
  @DoNotStrip
  fun prewarmNativeIncomingCall(data: ReadableMap) {
    try {
      val callerId = if (data.hasKey("callerId") && !data.isNull("callerId")) data.getString("callerId").orEmpty() else ""
      val callId = if (data.hasKey("callId") && !data.isNull("callId")) data.getString("callId").orEmpty() else ""
      if (callerId.isBlank() || callId.isBlank()) return
      val payload = NativeCallActionPayload(
        action = "prewarm",
        callerId = callerId,
        callerName = if (data.hasKey("callerName") && !data.isNull("callerName")) data.getString("callerName").orEmpty() else "Incoming Caller",
        callerAvatar = if (data.hasKey("callerAvatar") && !data.isNull("callerAvatar")) data.getString("callerAvatar").orEmpty() else "",
        callType = if (data.hasKey("callType") && !data.isNull("callType")) data.getString("callType").orEmpty() else "video",
        callId = callId,
        token = if (data.hasKey("token") && !data.isNull("token")) data.getString("token").orEmpty() else "",
        livekitUrl = if (data.hasKey("url") && !data.isNull("url")) data.getString("url").orEmpty() else "",
        sentAtMs = if (data.hasKey("sentAt") && !data.isNull("sentAt")) data.getDouble("sentAt").toLong() else System.currentTimeMillis(),
        callerScreenshotPrivacy = !data.hasKey("callerScreenshotPrivacy") || data.isNull("callerScreenshotPrivacy") || data.getBoolean("callerScreenshotPrivacy"),
        signalToken = if (data.hasKey("signalToken") && !data.isNull("signalToken")) data.getString("signalToken").orEmpty() else "",
      )
      NativeLiveKitEngine.prewarmIncoming(reactContext, payload)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "prewarmNativeIncomingCall error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun acceptNativeIncomingCall(data: ReadableMap) {
    try {
      val callerId = if (data.hasKey("callerId") && !data.isNull("callerId")) data.getString("callerId").orEmpty() else ""
      val callId = if (data.hasKey("callId") && !data.isNull("callId")) data.getString("callId").orEmpty() else ""
      if (callerId.isBlank() || callId.isBlank()) return
      val payload = NativeCallActionPayload(
        action = "accept",
        callerId = callerId,
        callerName = if (data.hasKey("callerName") && !data.isNull("callerName")) data.getString("callerName").orEmpty() else "Incoming Caller",
        callerAvatar = if (data.hasKey("callerAvatar") && !data.isNull("callerAvatar")) data.getString("callerAvatar").orEmpty() else "",
        callType = if (data.hasKey("callType") && !data.isNull("callType")) data.getString("callType").orEmpty() else "video",
        callId = callId,
        token = if (data.hasKey("token") && !data.isNull("token")) data.getString("token").orEmpty() else "",
        livekitUrl = if (data.hasKey("url") && !data.isNull("url")) data.getString("url").orEmpty() else "",
        sentAtMs = if (data.hasKey("sentAt") && !data.isNull("sentAt")) data.getDouble("sentAt").toLong() else System.currentTimeMillis(),
        callerScreenshotPrivacy = !data.hasKey("callerScreenshotPrivacy") || data.isNull("callerScreenshotPrivacy") || data.getBoolean("callerScreenshotPrivacy"),
        signalToken = if (data.hasKey("signalToken") && !data.isNull("signalToken")) data.getString("signalToken").orEmpty() else "",
      )
      NativeLiveKitEngine.acceptIncomingCall(reactContext, payload)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "acceptNativeIncomingCall error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun startNativeOutgoingCall(data: ReadableMap) {
    try {
      val roomName = if (data.hasKey("roomName") && !data.isNull("roomName")) data.getString("roomName").orEmpty() else ""
      val peerId = if (data.hasKey("peerId") && !data.isNull("peerId")) data.getString("peerId").orEmpty() else ""
      if (roomName.isBlank() || peerId.isBlank()) return
      val peerName = if (data.hasKey("peerName") && !data.isNull("peerName")) data.getString("peerName").orEmpty() else "Chatter Call"
      val peerAvatar = if (data.hasKey("peerAvatar") && !data.isNull("peerAvatar")) data.getString("peerAvatar").orEmpty() else ""
      val callType = if (data.hasKey("callType") && !data.isNull("callType")) data.getString("callType").orEmpty() else "voice"
      val privacy = !data.hasKey("callerScreenshotPrivacy") || data.isNull("callerScreenshotPrivacy") || data.getBoolean("callerScreenshotPrivacy")
      NativeLiveKitEngine.startOutgoingCall(
        context = reactContext,
        roomName = roomName,
        peerId = peerId,
        peerName = peerName,
        peerAvatar = peerAvatar,
        callType = callType,
        callerScreenshotPrivacy = privacy,
      )
    } catch (t: Throwable) {
      Log.e("ChatterCall", "startNativeOutgoingCall error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun setNativeCallCredentials(roomName: String?, url: String?, token: String?) {
    try {
      if (roomName.isNullOrBlank() || url.isNullOrBlank() || token.isNullOrBlank()) return
      NativeLiveKitEngine.setOutgoingCredentials(reactContext, roomName, url, token)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "setNativeCallCredentials error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun setNativeCallStatus(roomName: String?, status: String?) {
    try {
      when (status) {
        "ringing" -> NativeLiveKitEngine.setRemoteRinging(roomName)
        "accepted" -> NativeLiveKitEngine.setRemoteAccepted(roomName)
      }
    } catch (t: Throwable) {
      Log.e("ChatterCall", "setNativeCallStatus error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun endNativeCall(notifyRemote: Boolean, reason: String?) {
    try {
      NativeLiveKitEngine.endCall(reactContext, notifyRemote = notifyRemote, reason = reason ?: "ended")
    } catch (t: Throwable) {
      Log.e("ChatterCall", "endNativeCall error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun handleNativeRemoteCancelled(roomName: String?) {
    try {
      NativeLiveKitEngine.handleRemoteCancelled(reactContext, roomName)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "handleNativeRemoteCancelled error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun handleNativeRemoteEnded(roomName: String?) {
    try {
      NativeLiveKitEngine.handleRemoteEnded(reactContext, roomName)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "handleNativeRemoteEnded error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun setNativeRemoteCallHold(roomName: String?, onHold: Boolean) {
    try {
      NativeLiveKitEngine.setRemoteCallHold(roomName, onHold)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "setNativeRemoteCallHold error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun toggleNativeCallMic() {
    try {
      NativeLiveKitEngine.toggleMic()
    } catch (t: Throwable) {
      Log.e("ChatterCall", "toggleNativeCallMic error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun reopenNativeCallUi() {
    try {
      NativeLiveKitEngine.reopenActiveCallUi(reactContext)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "reopenNativeCallUi error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun handleNativeCallHandledElsewhere(roomName: String?) {
    try {
      NativeLiveKitEngine.handleCallHandledElsewhere(reactContext, roomName)
    } catch (t: Throwable) {
      Log.e("ChatterCall", "handleNativeCallHandledElsewhere error", t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun prewarmNativeLiveKitRegion(url: String?, token: String?) {
    try {
      if (!url.isNullOrBlank()) {
        CallPushBridge.prewarmLiveKitEndpoint(reactContext, url, token.orEmpty())
      }
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun prewarmCallPalettes(entries: ReadableArray?) {
    if (entries == null || entries.size() == 0) return
    try {
      val list = ArrayList<Pair<String, String>>(entries.size())
      for (i in 0 until entries.size()) {
        val item = entries.getMap(i) ?: continue
        val peerId = item.getString("peerId")?.trim().orEmpty()
        val avatarUrl = item.getString("avatarUrl")?.trim().orEmpty()
        if (peerId.isNotEmpty() && avatarUrl.isNotEmpty()) {
          list.add(peerId to avatarUrl)
        }
      }
      if (list.isNotEmpty()) {
        CallPaletteCache.prewarmPalettes(reactContext, list)
      }
    } catch (_: Throwable) {
    }
  }

  @ReactMethod
  @DoNotStrip
  fun getCachedCallPalette(peerId: String?, peerName: String?, avatarUrl: String?, promise: Promise) {
    try {
      val pId = peerId?.trim().orEmpty()
      val pName = peerName?.trim().orEmpty()
      val url = avatarUrl?.trim().orEmpty()
      val lookup = CallPaletteCache.getCachedPalette(reactContext, pId, pName, url)
      if (lookup.exactMatch) {
        val arr = Arguments.createArray()
        for (hex in CallPaletteCache.colorsToHexList(lookup.colors)) {
          arr.pushString(hex)
        }
        promise.resolve(arr)
        return
      }
      // First-time or changed profile image: wait for Palette extraction to finish and return real colors
      CallPaletteCache.resolvePaletteAsync(reactContext, pId, pName, url) { resolvedColors ->
        try {
          val arr = Arguments.createArray()
          for (hex in CallPaletteCache.colorsToHexList(resolvedColors)) {
            arr.pushString(hex)
          }
          promise.resolve(arr)
        } catch (t: Throwable) {
          promise.reject("PALETTE_ERR", t.message, t)
        }
      }
    } catch (t: Throwable) {
      promise.reject("PALETTE_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun getNativeCallState(promise: Promise) {
    try {
      promise.resolve(NativeLiveKitEngine.getSnapshotMap())
    } catch (t: Throwable) {
      promise.reject("CALL_STATE_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun getCallDiagnostics(promise: Promise) {
    try {
      val arr = Arguments.createArray()
      for (line in CallDiagnosticsLog.snapshot()) {
        arr.pushString(line)
      }
      promise.resolve(arr)
    } catch (_: Throwable) {
      promise.resolve(Arguments.createArray())
    }
  }

  @ReactMethod
  @DoNotStrip
  fun recordDiagnostic(tag: String?, message: String?, level: String?) {
    try {
      val cleanTag = tag?.trim().takeIf { !it.isNullOrEmpty() } ?: "JS"
      val cleanMsg = message?.trim().orEmpty()
      if (cleanMsg.isEmpty()) return
      val logLevel = when (level?.lowercase()) {
        "error" -> Log.ERROR
        "warn" -> Log.WARN
        else -> Log.INFO
      }
      CallDiagnosticsLog.record(cleanTag, cleanMsg, logLevel)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @ReactMethod
  @DoNotStrip
  fun triggerDiagnosticUpload(trigger: String?, reason: String?) {
    try {
      val cleanTrigger = trigger?.trim().takeIf { !it.isNullOrEmpty() } ?: "js_error"
      val cleanReason = reason?.trim().orEmpty()
      ClientLogUploadWorker.triggerFailureUpload(reactContext, cleanTrigger, cleanReason)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @ReactMethod
  @DoNotStrip
  fun addListener(eventName: String) {
    CallPushBridge.onJsListenerAdded(eventName)
  }

  @ReactMethod
  @DoNotStrip
  fun removeListeners(count: Int) {
    if (count > 0) {
      CallPushBridge.onJsListenerRemoved(count)
    }
  }

  override fun invalidate() {
    CallPushBridge.detachReactContext(reactContext)
    super.invalidate()
  }
}

@DoNotStrip
class CallPushPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(CallPushModule(reactContext), AppUpdaterModule(reactContext))

  override fun createViewManagers(
    reactContext: ReactApplicationContext,
  ): List<ViewManager<*, *>> = emptyList()
}
