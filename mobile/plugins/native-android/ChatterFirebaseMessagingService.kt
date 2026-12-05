package com.kavindu.chatter

import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import org.json.JSONObject

class ChatterFirebaseMessagingService : ExpoFirebaseMessagingService() {

  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    val payload = extractPayloadMap(remoteMessage.data)
    val type = payload["type"].orEmpty()

    if (type == "voice_message") {
      // Always download voice note locally & clear cloud copy even when notifications are muted
      CallPushBridge.downloadVoiceInBackground(applicationContext, payload)
      return
    }

    if (CallPushBridge.isNotificationsMuted(applicationContext)) {
      return
    }

    if (type == "call_ended" || type == "call_cancelled") {
      val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"]
      CallPushBridge.dismissIncomingCall(applicationContext, callId)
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
        val token = payload["token"].orEmpty()
        val livekitUrl = payload["url"].orEmpty()
        val signalToken = payload["signalToken"].orEmpty()
        val callerPrivacyRaw = payload["callerScreenshotPrivacy"]?.lowercase()
        val callerScreenshotPrivacy = callerPrivacyRaw != "false" && callerPrivacyRaw != "0"

        if (CallPushBridge.isMainActivityInForeground()) {
          val deliveredToJs = CallPushBridge.emitIncomingCallToJs(
            NativeCallActionPayload(
              action = "ring",
              callerId = callerId,
              callerName = callerName,
              callerAvatar = callerAvatar,
              callType = if (callType == "audio" || callType == "voice") "voice" else "video",
              callId = callId,
              token = token,
              livekitUrl = livekitUrl,
              sentAtMs = sentAtMs,
              callerScreenshotPrivacy = callerScreenshotPrivacy,
              signalToken = signalToken,
            )
          )
          if (deliveredToJs) {
            return
          }
        }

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
        return
      }
      return
    }

    super.onMessageReceived(remoteMessage)
  }

  private fun extractPayloadMap(rawData: Map<String, String>): Map<String, String> {
    val out = HashMap<String, String>(rawData)
    val bodyJson = rawData["body"]
    if (!bodyJson.isNullOrBlank() && bodyJson.trimStart().startsWith("{")) {
      try {
        val obj = JSONObject(bodyJson)
        val keys = obj.keys()
        while (keys.hasNext()) {
          val key = keys.next()
          if (!obj.isNull(key)) {
            val value = obj.optString(key, "")
            if (value.isNotEmpty() && !out.containsKey(key)) {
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
