package com.kavindu.chatter

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.facebook.proguard.annotations.DoNotStrip

@DoNotStrip
class CallForegroundService : Service() {
  companion object {
    const val ONGOING_CALL_NOTIFICATION_ID = 9920
    const val ONGOING_CALL_CHANNEL_ID = "ongoing_calls_native"

    const val ACTION_START_OR_UPDATE = "com.kavindu.chatter.ACTION_CALL_FGS_START_OR_UPDATE"
    const val ACTION_STOP = "com.kavindu.chatter.ACTION_CALL_FGS_STOP"

    const val EXTRA_CALLER_NAME = "fgs_caller_name"
    const val EXTRA_CALL_TYPE = "fgs_call_type"
    const val EXTRA_CALL_STATUS = "fgs_call_status"
    const val EXTRA_IS_MIC_MUTED = "fgs_is_mic_muted"
    const val EXTRA_HAS_CAMERA = "fgs_has_camera"
    const val EXTRA_CONNECTED_AT_MS = "fgs_connected_at_ms"

    private const val WAKE_LOCK_TIMEOUT_MS = 4L * 60L * 60L * 1000L // 4-hour safety cap

    @Volatile
    var isRunning: Boolean = false
      private set

    fun startOrUpdate(
      context: Context,
      callerName: String,
      callType: String,
      callStatus: String,
      isMicMuted: Boolean,
      hasCamera: Boolean,
      connectedAtMs: Long,
    ) {
      val appCtx = context.applicationContext
      val intent = Intent(appCtx, CallForegroundService::class.java).apply {
        action = ACTION_START_OR_UPDATE
        putExtra(EXTRA_CALLER_NAME, callerName)
        putExtra(EXTRA_CALL_TYPE, callType)
        putExtra(EXTRA_CALL_STATUS, callStatus)
        putExtra(EXTRA_IS_MIC_MUTED, isMicMuted)
        putExtra(EXTRA_HAS_CAMERA, hasCamera)
        putExtra(EXTRA_CONNECTED_AT_MS, connectedAtMs)
      }
      try {
        if (isRunning) {
          appCtx.startService(intent)
        } else {
          ContextCompat.startForegroundService(appCtx, intent)
        }
      } catch (_: Throwable) {
        try {
          appCtx.startService(intent)
        } catch (_: Throwable) {
        }
      }
    }

    fun stop(context: Context) {
      val appCtx = context.applicationContext
      isRunning = false
      try {
        appCtx.stopService(Intent(appCtx, CallForegroundService::class.java))
      } catch (_: Throwable) {
      }
      try {
        val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
      } catch (_: Throwable) {
      }
    }
  }

  private var cpuWakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null || intent.action == ACTION_STOP) {
      stopSelfSafely()
      return START_NOT_STICKY
    }

    val callerName = intent.getStringExtra(EXTRA_CALLER_NAME)?.trim().orEmpty().ifEmpty { "Chatter Call" }
    val rawType = intent.getStringExtra(EXTRA_CALL_TYPE)?.trim().orEmpty()
    val callType = if (rawType == "voice" || rawType == "audio") "voice" else "video"
    val callStatus = intent.getStringExtra(EXTRA_CALL_STATUS)?.trim().orEmpty().ifEmpty { "connecting" }
    val isMicMuted = intent.getBooleanExtra(EXTRA_IS_MIC_MUTED, false)
    val hasCamera = intent.getBooleanExtra(EXTRA_HAS_CAMERA, callType == "video")
    val connectedAtMs = intent.getLongExtra(EXTRA_CONNECTED_AT_MS, 0L)

    acquireLocks()
    ensureOngoingChannel()

    val notification = buildOngoingNotification(
      callerName = callerName,
      callType = callType,
      callStatus = callStatus,
      isMicMuted = isMicMuted,
      connectedAtMs = connectedAtMs,
    )

    promoteToForeground(notification, wantCamera = hasCamera || callType == "video")
    isRunning = true

    return START_NOT_STICKY
  }

  private fun promoteToForeground(notification: Notification, wantCamera: Boolean) {
    val hasRecordAudio = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED
    val hasCameraPerm = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.CAMERA,
    ) == PackageManager.PERMISSION_GRANTED
    val includeCamera = wantCamera && hasCameraPerm

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val candidates = mutableListOf<Int>()

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        var fullMask = ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
        if (hasRecordAudio) {
          fullMask = fullMask or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        if (includeCamera) {
          fullMask = fullMask or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        candidates.add(fullMask)

        var mediaOnlyMask = 0
        if (hasRecordAudio) {
          mediaOnlyMask = mediaOnlyMask or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        if (includeCamera) {
          mediaOnlyMask = mediaOnlyMask or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        if (mediaOnlyMask != 0) {
          candidates.add(mediaOnlyMask)
        }
        if (hasRecordAudio) {
          candidates.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        }
        candidates.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        var mask = ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
        if (hasRecordAudio) {
          mask = mask or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        if (includeCamera) {
          mask = mask or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        candidates.add(mask)
        if (hasRecordAudio) {
          candidates.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        }
        candidates.add(0)
      } else {
        candidates.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
        candidates.add(0)
      }

      for (mask in candidates.distinct()) {
        try {
          ServiceCompat.startForeground(this, ONGOING_CALL_NOTIFICATION_ID, notification, mask)
          return
        } catch (_: Throwable) {
          // Try next narrower valid foreground service type mask
        }
      }
    }

    try {
      startForeground(ONGOING_CALL_NOTIFICATION_ID, notification)
    } catch (_: Throwable) {
    }
  }

  private fun ensureOngoingChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    if (nm.getNotificationChannel(ONGOING_CALL_CHANNEL_ID) != null) return

    val channel = NotificationChannel(
      ONGOING_CALL_CHANNEL_ID,
      "Ongoing Calls",
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      description = "Keeps active voice and video calls connected when the screen is off or minimized"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      setSound(null, null)
      enableVibration(false)
      setShowBadge(false)
    }
    nm.createNotificationChannel(channel)
  }

  private fun buildOngoingNotification(
    callerName: String,
    callType: String,
    callStatus: String,
    isMicMuted: Boolean,
    connectedAtMs: Long,
  ): Notification {
    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
    }
    val openPi = PendingIntent.getActivity(this, 9921, openIntent, piFlags)

    val hangupIntent = Intent(this, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_END_CALL
    }
    val hangupPi = PendingIntent.getBroadcast(this, 9922, hangupIntent, piFlags)

    val muteIntent = Intent(this, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_TOGGLE_MIC
    }
    val mutePi = PendingIntent.getBroadcast(this, 9923, muteIntent, piFlags)

    val isConnected = callStatus == "connected"
    val callKindLabel = if (callType == "voice") "Voice call" else "Video call"
    val statusText = when {
      isConnected && isMicMuted -> "$callKindLabel • Muted"
      isConnected -> "Ongoing $callKindLabel"
      callStatus == "ringing" || callStatus == "calling" -> "Calling..."
      else -> "Connecting $callKindLabel..."
    }
    val muteActionLabel = if (isMicMuted) "Unmute" else "Mute"
    val smallIcon = applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_sys_phone_call

    val builder = NotificationCompat.Builder(this, ONGOING_CALL_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(callerName)
      .setContentText(statusText)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setOngoing(true)
      .setAutoCancel(false)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(openPi)
      .addAction(0, muteActionLabel, mutePi)

    if (isConnected && connectedAtMs > 0L) {
      builder
        .setUsesChronometer(true)
        .setWhen(connectedAtMs)
        .setShowWhen(true)
    } else {
      builder
        .setUsesChronometer(false)
        .setShowWhen(false)
    }

    try {
      val callerPerson = Person.Builder()
        .setName(callerName)
        .setImportant(true)
        .build()
      val callStyle = NotificationCompat.CallStyle.forOngoingCall(callerPerson, hangupPi)
        .setIsVideo(callType == "video")
      builder.setStyle(callStyle)
    } catch (_: Throwable) {
      builder.addAction(0, "Hang up", hangupPi)
    }

    return builder.build()
  }

  private fun acquireLocks() {
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (pm != null) {
        if (cpuWakeLock == null) {
          cpuWakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "Chatter:ActiveCallCpuWakeLock",
          ).apply {
            setReferenceCounted(false)
          }
        }
        cpuWakeLock?.let { lock ->
          if (!lock.isHeld) {
            lock.acquire(WAKE_LOCK_TIMEOUT_MS)
          }
        }
      }
    } catch (_: Throwable) {
    }

    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      if (wm != null) {
        if (wifiLock == null) {
          val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
          } else {
            @Suppress("DEPRECATION")
            WifiManager.WIFI_MODE_FULL_HIGH_PERF
          }
          wifiLock = wm.createWifiLock(mode, "Chatter:ActiveCallWifiLock").apply {
            setReferenceCounted(false)
          }
        }
        wifiLock?.let { lock ->
          if (!lock.isHeld) {
            lock.acquire()
          }
        }
      }
    } catch (_: Throwable) {
    }
  }

  private fun releaseLocks() {
    try {
      cpuWakeLock?.let { lock ->
        if (lock.isHeld) lock.release()
      }
    } catch (_: Throwable) {
    }
    cpuWakeLock = null

    try {
      wifiLock?.let { lock ->
        if (lock.isHeld) lock.release()
      }
    } catch (_: Throwable) {
    }
    wifiLock = null
  }

  private fun stopSelfSafely() {
    isRunning = false
    releaseLocks()
    try {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
    }
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
    stopSelf()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Keep active calls running if user swiped away recents only if call is still alive?
    // When task is killed by user swipe, JS/WebRTC process is torn down, so clean up cleanly.
    stopSelfSafely()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    isRunning = false
    releaseLocks()
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
    super.onDestroy()
  }
}
