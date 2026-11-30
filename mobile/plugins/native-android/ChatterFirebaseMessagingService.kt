package com.kavindu.chatter

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import org.json.JSONObject

class ChatterFirebaseMessagingService : ExpoFirebaseMessagingService() {

  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    val payload = extractPayloadMap(remoteMessage.data)
    val type = payload["type"].orEmpty()

    if (type == "call_ended" || type == "call_cancelled") {
      val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"]
      CallPushBridge.dismissIncomingCall(applicationContext, callId)
      return
    }

    if (type == "incoming_call") {
      val callerId = payload["from"]?.ifEmpty { null } ?: payload["callerId"].orEmpty()
      if (callerId.isNotEmpty()) {
        // When Chatter is already visible in foreground, Socket.IO + JS IncomingCallModal handles it
        if (!CallPushBridge.isMainActivityInForeground()) {
          showIncomingCallNotification(payload)
          return
        }
      }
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
          val value = obj.optString(key, "")
          if (value.isNotEmpty() && !out.containsKey(key)) {
            out[key] = value
          }
        }
      } catch (_: Throwable) {
      }
    }
    return out
  }

  private fun showIncomingCallNotification(payload: Map<String, String>) {
    val callerId = payload["from"]?.ifEmpty { null } ?: payload["callerId"].orEmpty()
    val callerName = (payload["name"]?.ifEmpty { null } ?: payload["callerName"].orEmpty()).ifEmpty { "Unknown" }
    val callerAvatar = payload["avatar"]?.ifEmpty { null } ?: payload["callerAvatar"].orEmpty()
    val callType = (payload["callType"] ?: "video").ifEmpty { "video" }
    val callId = payload["roomName"]?.ifEmpty { null } ?: payload["callId"].orEmpty()

    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    ensureIncomingCallChannel(nm)

    CallPushBridge.activeIncomingCallId = callId.ifEmpty { callerId }

    val fullScreenIntent = Intent(this, IncomingCallActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_NO_USER_ACTION or
        Intent.FLAG_ACTIVITY_SINGLE_TOP
      putExtra(CallPushBridge.EXTRA_CALLER_ID, callerId)
      putExtra(CallPushBridge.EXTRA_CALLER_NAME, callerName)
      putExtra(CallPushBridge.EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(CallPushBridge.EXTRA_CALL_TYPE, callType)
      putExtra(CallPushBridge.EXTRA_CALL_ID, callId)
    }

    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val fullScreenPi = PendingIntent.getActivity(this, 9901, fullScreenIntent, piFlags)

    val acceptIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(CallPushBridge.EXTRA_CALL_ACTION, "accept")
      putExtra(CallPushBridge.EXTRA_CALLER_ID, callerId)
      putExtra(CallPushBridge.EXTRA_CALLER_NAME, callerName)
      putExtra(CallPushBridge.EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(CallPushBridge.EXTRA_CALL_TYPE, callType)
      putExtra(CallPushBridge.EXTRA_CALL_ID, callId)
    }
    val acceptPi = PendingIntent.getActivity(this, 9902, acceptIntent, piFlags)

    val declineIntent = Intent(this, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_DECLINE_CALL
      putExtra(CallPushBridge.EXTRA_CALLER_ID, callerId)
      putExtra(CallPushBridge.EXTRA_CALLER_NAME, callerName)
      putExtra(CallPushBridge.EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(CallPushBridge.EXTRA_CALL_TYPE, callType)
      putExtra(CallPushBridge.EXTRA_CALL_ID, callId)
    }
    val declinePi = PendingIntent.getBroadcast(this, 9903, declineIntent, piFlags)

    val title = callerName
    val subtitle = if (callType == "audio") "Incoming voice call…" else "Incoming video call…"

    val builder = NotificationCompat.Builder(this, CallPushBridge.CALL_CHANNEL_ID)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(title)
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

    if (CallPushBridge.isFullScreenCallsEnabled(this)) {
      builder.setFullScreenIntent(fullScreenPi, true)
    }

    val notification = builder.build().apply {
      flags = flags or Notification.FLAG_INSISTENT
    }
    nm.notify(CallPushBridge.CALL_NOTIFICATION_ID, notification)
  }

  private fun ensureIncomingCallChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val existing = nm.getNotificationChannel(CallPushBridge.CALL_CHANNEL_ID)
    if (existing != null) return

    val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()

    val channel = NotificationChannel(
      CallPushBridge.CALL_CHANNEL_ID,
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
}
