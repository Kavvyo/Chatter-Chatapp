package com.kavindu.chatter

import android.content.Context
import android.os.PowerManager
import android.util.Log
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
        Log.i("ChatterCall", "FCM $type received: callId=$callId")
        val isExplicitEnd = type == "call_ended"
        CallPushBridge.dismissIncomingCall(applicationContext, callId, markCancelled = true)
        if (isExplicitEnd) {
          NativeLiveKitEngine.handleRemoteEnded(applicationContext, callId)
        } else {
          NativeLiveKitEngine.handleRemoteCancelled(applicationContext, callId)
        }
        CallPushBridge.emitIncomingCallToJs(
          NativeCallActionPayload(
            action = if (isExplicitEnd) "call_ended" else "call_cancelled",
            callerId = payload["from"].orEmpty(),
            callerName = "",
            callerAvatar = "",
            callType = "video",
            callId = callId.orEmpty(),
          )
        )
        return
      }

      if (type == "missed_call") {
        val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"]
        Log.i("ChatterCall", "FCM missed_call received: callId=$callId (clearing any active ring)")
        CallPushBridge.dismissIncomingCall(applicationContext, callId, markCancelled = true)
        NativeLiveKitEngine.handleRemoteCancelled(applicationContext, callId)
        if (!CallPushBridge.isNotificationsMuted(applicationContext)) {
          CallPushBridge.showMissedCallNotification(applicationContext, payload)
        }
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

          // If this device is already in an active call or ringing a different call, report "busy"
          // immediately instead of overwriting the active CallForegroundService or prewarm room!
          val activeRoom = NativeLiveKitEngine.getActiveRoomName()
          if (
            (NativeLiveKitEngine.isCallActive() && activeRoom != callId) ||
            CallPushBridge.isCallActiveForPip ||
            CallPushBridge.isRingingDifferentCall(callId)
          ) {
            Log.i("ChatterCall", "FCM incoming_call rejected as busy: callId=$callId activeRoom=$activeRoom")
            CallPushBridge.sendNativeCallSignal(
              context = applicationContext,
              action = "busy",
              callerId = callerId,
              callId = callId,
              signalToken = signalToken,
            )
            return
          }

          val disguiseCallAsNotes = CallPushBridge.shouldDisguiseCallsAsNotes(applicationContext)

          // Immediately confirm to caller that this device actually received the call
          // so caller transitions from "Calling..." -> "Ringing..." even when app was killed/offline.
          CallPushBridge.sendNativeCallSignal(
            context = applicationContext,
            action = "ringing",
            callerId = callerId,
            callId = callId,
            signalToken = signalToken,
          )

          // Immediately warm LiveKit DNS + TLS on cached regional edge (never compete on /settings/regions
          // during an active killed-app FCM wake when a regional edge is already persisted!)
          if (!disguiseCallAsNotes && livekitUrl.isNotEmpty()) {
            CallPushBridge.prewarmLiveKitEndpoint(
              context = applicationContext,
              livekitUrl = livekitUrl,
              token = token,
              skipRegionRefreshIfCached = true,
            )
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

          Log.i("ChatterCall", "FCM incoming_call received: callId=$callId from=$callerId type=$normalizedType disguiseNotes=$disguiseCallAsNotes")

          // Kick off async native WebRTC pre-connect on Dispatchers.IO BEFORE showing the notification
          // so Room creation + TLS/WS connect overlap in parallel with NotificationManager/FGS Binder IPC
          // (full try/catch isolation guarantees incoming call ringing is never delayed or blocked).
          if (!disguiseCallAsNotes) {
            try {
              NativeLiveKitEngine.prewarmIncoming(applicationContext, ringPayload)
            } catch (t: Throwable) {
              Log.e("ChatterCall", "FCM prewarmIncoming failed", t)
            }
          }

          var shownInForegroundJs = false
          if (CallPushBridge.isMainActivityInForeground()) {
            shownInForegroundJs = CallPushBridge.emitIncomingCallToJs(ringPayload)
          }

          if (!shownInForegroundJs) {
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
