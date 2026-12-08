package com.kavindu.chatter

import android.content.Context
import android.os.PowerManager
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import org.json.JSONObject

class ChatterFirebaseMessagingService : ExpoFirebaseMessagingService() {

  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    val wakeLock = acquireShortWakeLock()
    try {
      val payload = extractPayloadMap(remoteMessage.data)
      val type = payload["type"].orEmpty()

      if (type == "voice_message") {
        // Always download voice note locally & clear cloud copy even when notifications are muted
        CallPushBridge.downloadVoiceInBackground(applicationContext, payload)
        return
      }

      if (type == "new_message") {
        // Always persist incoming messages to device storage & ACK double-ticks in background,
        // even when notifications are muted (banner itself respects mute + Notes disguise).
        CallPushBridge.handleBackgroundMessage(applicationContext, payload)
        return
      }

      if (type == "call_ended" || type == "call_cancelled") {
        val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"]
        CallPushBridge.dismissIncomingCall(applicationContext, callId, markCancelled = true)
        CallPushBridge.emitIncomingCallToJs(
          NativeCallActionPayload(
            action = "call_cancelled",
            callerId = payload["from"].orEmpty(),
            callerName = "",
            callerAvatar = "",
            callType = "video",
            callId = callId.orEmpty(),
          )
        )
        return
      }

      if (CallPushBridge.isNotificationsMuted(applicationContext)) {
        return
      }

      if (type == "incoming_call") {
        val callerId = payload["from"]?.ifEmpty { null } ?: payload["callerId"].orEmpty()
        val sentAtMs = payload["sentAt"]?.toLongOrNull() ?: 0L
        val isStale = sentAtMs > 0L && System.currentTimeMillis() - sentAtMs > 90_000L
        if (callerId.isNotEmpty() && !isStale) {
          val callerName = (payload["name"]?.ifEmpty { null } ?: payload["callerName"].orEmpty())
            .ifEmpty { "Incoming Caller" }
          val callerAvatar = payload["avatar"]?.ifEmpty { null } ?: payload["callerAvatar"].orEmpty()
          val callType = (payload["callType"] ?: "video").ifEmpty { "video" }
          val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"].orEmpty()
          if (CallPushBridge.isCallCancelled(callId)) {
            return
          }
          val token = payload["token"].orEmpty()
          val livekitUrl = payload["url"].orEmpty()
          val signalToken = payload["signalToken"].orEmpty()
          val callerPrivacyRaw = payload["callerScreenshotPrivacy"]?.lowercase()
          val callerScreenshotPrivacy = callerPrivacyRaw != "false" && callerPrivacyRaw != "0"

          // Immediately confirm to caller that this device actually received the call
          // so caller transitions from "Calling..." -> "Ringing..." even when app was killed/offline.
          CallPushBridge.sendNativeCallSignal(
            context = applicationContext,
            action = "ringing",
            callerId = callerId,
            callId = callId,
            signalToken = signalToken,
          )

          // Immediately warm LiveKit DNS + TLS + Cloud regional edge while ringing (even if app is killed)
          if (livekitUrl.isNotEmpty()) {
            CallPushBridge.prewarmLiveKitEndpoint(livekitUrl, token)
          }

          val normalizedType = if (callType == "audio" || callType == "voice") "voice" else "video"
          val ringPayload = NativeCallActionPayload(
            action = "ring",
            callerId = callerId,
            callerName = callerName,
            callerAvatar = callerAvatar,
            callType = normalizedType,
            callId = callId,
            token = token,
            livekitUrl = livekitUrl,
            sentAtMs = sentAtMs,
            callerScreenshotPrivacy = callerScreenshotPrivacy,
            signalToken = signalToken,
          )

          if (CallPushBridge.isMainActivityInForeground()) {
            val deliveredToJs = CallPushBridge.emitIncomingCallToJs(ringPayload)
            if (deliveredToJs) {
              return
            }
          }

          // Background / locked / killed: show native Android CallStyle notification immediately,
          // AND silently pre-connect LiveKit ICE+DTLS while ringing!
          // If the app process was killed (no ReactInstance yet), stage the prewarm payload and
          // warm up ReactHost in the background right now so Hermes + JS + LiveKit finish booting
          // during the 2-6 seconds of ringing BEFORE the user even taps Accept!
          CallPushBridge.showIncomingCall(
            context = applicationContext,
            callerId = callerId,
            callerName = callerName,
            callerAvatar = callerAvatar,
            callType = callType,
            callId = callId,
            token = token,
            livekitUrl = livekitUrl,
            sentAtMs = sentAtMs,
            callerScreenshotPrivacy = callerScreenshotPrivacy,
            signalToken = signalToken,
          )
          val prewarmPayload = ringPayload.copy(action = "prewarm")
          val deliveredPrewarm = CallPushBridge.emitIncomingCallToJs(prewarmPayload)
          if (!deliveredPrewarm) {
            CallPushBridge.stagePrewarmCall(prewarmPayload)
            CallPushBridge.warmUpReactHostForIncomingCall(applicationContext)
          }
          return
        }
        return
      }

      super.onMessageReceived(remoteMessage)
    } finally {
      try {
        if (wakeLock?.isHeld == true) {
          wakeLock.release()
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun acquireShortWakeLock(): PowerManager.WakeLock? {
    return try {
      val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return null
      pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "chatter:fcm_wake").apply {
        setReferenceCounted(false)
        acquire(6_000L)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun extractPayloadMap(rawData: Map<String, String>): Map<String, String> {
    val out = HashMap<String, String>(rawData)
    val candidates = listOf(rawData["body"], rawData["data"])
    for (jsonRaw in candidates) {
      if (jsonRaw.isNullOrBlank() || !jsonRaw.trimStart().startsWith("{")) continue
      try {
        val obj = JSONObject(jsonRaw)
        val keys = obj.keys()
        while (keys.hasNext()) {
          val key = keys.next()
          if (!obj.isNull(key)) {
            val value = obj.optString(key, "")
            if (value.isNotEmpty() && out[key].isNullOrEmpty()) {
              out[key] = value
            }
          }
        }
      } catch (_: Throwable) {
      }
    }
    return out
  }
}
