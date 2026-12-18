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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.facebook.proguard.annotations.DoNotStrip
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

@DoNotStrip
class CallForegroundService : Service() {
  companion object {
    const val ONGOING_CALL_NOTIFICATION_ID = 9920
    const val ONGOING_CALL_CHANNEL_ID = "ongoing_calls_native"

    const val ACTION_START_OR_UPDATE = "com.kavindu.chatter.ACTION_CALL_FGS_START_OR_UPDATE"
    const val ACTION_INCOMING_CALL = "com.kavindu.chatter.ACTION_CALL_FGS_INCOMING"
    const val ACTION_STOP_INCOMING = "com.kavindu.chatter.ACTION_CALL_FGS_STOP_INCOMING"
    const val ACTION_STOP = "com.kavindu.chatter.ACTION_CALL_FGS_STOP"

    const val EXTRA_CALLER_NAME = "fgs_caller_name"
    const val EXTRA_CALL_TYPE = "fgs_call_type"
    const val EXTRA_CALL_STATUS = "fgs_call_status"
    const val EXTRA_IS_MIC_MUTED = "fgs_is_mic_muted"
    const val EXTRA_HAS_CAMERA = "fgs_has_camera"
    const val EXTRA_CONNECTED_AT_MS = "fgs_connected_at_ms"
    const val EXTRA_SILENT_INCOMING = "fgs_silent_incoming"
    private const val EXTRA_START_EPOCH = "fgs_start_epoch"

    private const val TAG = "ChatterCall"
    private const val WAKE_LOCK_TIMEOUT_MS = 4L * 60L * 60L * 1000L // 4-hour safety cap
    private const val INCOMING_RING_TIMEOUT_MS = 55_000L

    private val awaitingStartForeground = AtomicBoolean(false)
    // Monotonic epoch incremented on every stop(): prevents a queued ACTION_START_OR_UPDATE
    // from resurrecting an orphaned ongoing call notification after the call already ended.
    private val fgsStopEpoch = AtomicLong(0L)

    @Volatile
    var isRunning: Boolean = false
      private set

    @Volatile
    var isIncomingMode: Boolean = false
      private set

    @Volatile
    var isOngoingForegroundActive: Boolean = false
      private set

    @Volatile
    var hasMicrophoneFgsCapability: Boolean = false
      private set

    @Volatile
    var hasCameraFgsCapability: Boolean = false
      private set

    private val readyHandler = Handler(Looper.getMainLooper())
    private val ongoingReadyWaiters = CopyOnWriteArrayList<() -> Unit>()

    private fun notifyOngoingForegroundReady(hasMic: Boolean, hasCam: Boolean) {
      isOngoingForegroundActive = true
      hasMicrophoneFgsCapability = hasMic
      hasCameraFgsCapability = hasCam
      val snapshot = ArrayList(ongoingReadyWaiters)
      for (cb in snapshot) {
        try {
          cb()
        } catch (_: Throwable) {
        }
      }
    }

    /**
     * Invokes [onReady] the instant CallForegroundService has completed startForeground()
     * with FOREGROUND_SERVICE_TYPE_MICROPHONE (and FOREGROUND_SERVICE_TYPE_CAMERA when
     * [requireCamera] is true), preventing Android 14/15/16 silent mic or failed Camera2 opens.
     */
    fun whenOngoingForegroundReady(
      timeoutMs: Long,
      requireCamera: Boolean = false,
      onReady: (Boolean) -> Unit,
    ) {
      val isReadyNow = {
        isOngoingForegroundActive &&
          hasMicrophoneFgsCapability &&
          (!requireCamera || hasCameraFgsCapability)
      }
      if (isReadyNow()) {
        onReady(true)
        return
      }
      val settled = AtomicBoolean(false)
      lateinit var waiter: () -> Unit
      val timeoutRunnable = Runnable {
        if (settled.compareAndSet(false, true)) {
          ongoingReadyWaiters.remove(waiter)
          onReady(isReadyNow())
        }
      }
      waiter = {
        if (isReadyNow() && settled.compareAndSet(false, true)) {
          readyHandler.removeCallbacks(timeoutRunnable)
          ongoingReadyWaiters.remove(waiter)
          onReady(true)
        }
      }
      ongoingReadyWaiters.add(waiter)
      if (isReadyNow()) {
        ongoingReadyWaiters.remove(waiter)
        if (settled.compareAndSet(false, true)) {
          onReady(true)
        }
        return
      }
      readyHandler.postDelayed(timeoutRunnable, timeoutMs.coerceIn(50L, 1500L))
    }

    fun startIncomingCall(
      context: Context,
      callerId: String,
      callerName: String,
      callerAvatar: String,
      callType: String,
      callId: String,
      token: String,
      livekitUrl: String,
      sentAtMs: Long,
      callerScreenshotPrivacy: Boolean,
      signalToken: String,
      silentIncoming: Boolean = false,
    ): Boolean {
      if (CallPushBridge.isCallCancelled(callId)) {
        return true
      }
      val appCtx = context.applicationContext
      // Mark incoming mode synchronously BEFORE startForegroundService so a fast
      // caller hangup (<200ms while intent is still queued) cancels cleanly.
      isIncomingMode = true
      val intent = Intent(appCtx, CallForegroundService::class.java).apply {
        action = ACTION_INCOMING_CALL
        putExtra(CallPushBridge.EXTRA_CALLER_ID, callerId)
        putExtra(CallPushBridge.EXTRA_CALLER_NAME, callerName)
        putExtra(CallPushBridge.EXTRA_CALLER_AVATAR, callerAvatar)
        putExtra(CallPushBridge.EXTRA_CALL_TYPE, callType)
        putExtra(CallPushBridge.EXTRA_CALL_ID, callId)
        putExtra(CallPushBridge.EXTRA_CALL_TOKEN, token)
        putExtra(CallPushBridge.EXTRA_CALL_URL, livekitUrl)
        putExtra(CallPushBridge.EXTRA_CALL_SENT_AT, sentAtMs)
        putExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
        putExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN, signalToken)
        putExtra(EXTRA_SILENT_INCOMING, silentIncoming)
      }
      return try {
        awaitingStartForeground.set(true)
        ContextCompat.startForegroundService(appCtx, intent)
        true
      } catch (t: Throwable) {
        awaitingStartForeground.set(false)
        Log.w(TAG, "startIncomingCall startForegroundService failed, trying startService: ${t.message}")
        try {
          appCtx.startService(intent)
          true
        } catch (t2: Throwable) {
          Log.e(TAG, "startIncomingCall startService also failed", t2)
          isIncomingMode = false
          false
        }
      }
    }

    fun stopIncomingIfRinging(context: Context) {
      val appCtx = context.applicationContext
      val wasIncoming = isIncomingMode
      isIncomingMode = false
      try {
        val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
      } catch (_: Throwable) {
      }
      // Never kill an active ongoing call FGS; only stop when ringing or idle/starting-incoming
      if (isOngoingForegroundActive || NativeLiveKitEngine.isCallActive()) return
      if (!wasIncoming && !isRunning && !awaitingStartForeground.get()) return
      Log.i(TAG, "stopIncomingIfRinging: dismissing incoming FGS (wasIncoming=$wasIncoming isRunning=$isRunning)")
      try {
        val intent = Intent(appCtx, CallForegroundService::class.java).apply {
          action = ACTION_STOP_INCOMING
        }
        appCtx.startService(intent)
      } catch (t: Throwable) {
        Log.w(TAG, "stopIncomingIfRinging startService failed: ${t.message}")
        if (!awaitingStartForeground.get()) {
          try {
            appCtx.stopService(Intent(appCtx, CallForegroundService::class.java))
          } catch (_: Throwable) {
          }
        }
      }
    }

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
      val currentEpoch = fgsStopEpoch.get()
      val intent = Intent(appCtx, CallForegroundService::class.java).apply {
        action = ACTION_START_OR_UPDATE
        putExtra(EXTRA_CALLER_NAME, callerName)
        putExtra(EXTRA_CALL_TYPE, callType)
        putExtra(EXTRA_CALL_STATUS, callStatus)
        putExtra(EXTRA_IS_MIC_MUTED, isMicMuted)
        putExtra(EXTRA_HAS_CAMERA, hasCamera)
        putExtra(EXTRA_CONNECTED_AT_MS, connectedAtMs)
        putExtra(EXTRA_START_EPOCH, currentEpoch)
      }
      try {
        if (isRunning) {
          appCtx.startService(intent)
        } else {
          awaitingStartForeground.set(true)
          ContextCompat.startForegroundService(appCtx, intent)
        }
      } catch (t: Throwable) {
        Log.w(TAG, "startOrUpdate failed (${t.javaClass.simpleName}: ${t.message}), retrying via startForegroundService")
        try {
          awaitingStartForeground.set(true)
          ContextCompat.startForegroundService(appCtx, intent)
        } catch (t2: Throwable) {
          awaitingStartForeground.set(false)
          try {
            appCtx.startService(intent)
          } catch (_: Throwable) {
          }
        }
      }
    }

    fun stop(context: Context) {
      val appCtx = context.applicationContext
      fgsStopEpoch.incrementAndGet()
      val needsContractFulfillment = awaitingStartForeground.get() && !isRunning
      isRunning = false
      isIncomingMode = false
      isOngoingForegroundActive = false
      hasMicrophoneFgsCapability = false
      hasCameraFgsCapability = false
      // Unblock any coroutines awaiting ongoing FGS readiness immediately on stop
      val waiters = ArrayList(ongoingReadyWaiters)
      ongoingReadyWaiters.clear()
      for (cb in waiters) {
        try { cb() } catch (_: Throwable) {}
      }
      try {
        if (needsContractFulfillment) {
          // A queued startForegroundService() has not yet called startForeground(); deliver
          // ACTION_STOP via startService() if allowed or let the queued intent observe fgsStopEpoch!
          val stopIntent = Intent(appCtx, CallForegroundService::class.java).apply {
            action = ACTION_STOP
          }
          try {
            appCtx.startService(stopIntent)
          } catch (_: Throwable) {
            // Do NOT issue a second startForegroundService() from background (can throw
            // ForegroundServiceStartNotAllowedException on Android 12+); the queued start intent
            // already checks fgsStopEpoch / isIncomingMode and stops itself cleanly!
          }
        } else {
          appCtx.stopService(Intent(appCtx, CallForegroundService::class.java))
        }
      } catch (_: Throwable) {
        try {
          appCtx.stopService(Intent(appCtx, CallForegroundService::class.java))
        } catch (_: Throwable) {
        }
      }
      try {
        val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
        nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
      } catch (_: Throwable) {
      }
    }
  }

  private var cpuWakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private val serviceHandler = Handler(Looper.getMainLooper())
  @Volatile
  private var latestStartId: Int = -1
  @Volatile
  private var activeIncomingCallId: String = ""
  private val incomingTimeoutRunnable = Runnable {
    if (isIncomingMode && !isOngoingForegroundActive) {
      val timedOutId = activeIncomingCallId
      if (timedOutId.isNotEmpty()) {
        CallPushBridge.dismissIncomingCall(applicationContext, timedOutId, markCancelled = false)
      }
      stopSelfSafely()
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    latestStartId = startId
    if (intent == null || intent.action == ACTION_STOP) {
      if (awaitingStartForeground.getAndSet(false)) {
        promoteMinimalSilentForeground()
      }
      stopSelfSafely(startId)
      return START_NOT_STICKY
    }

    if (intent.action == ACTION_STOP_INCOMING) {
      // Never kill a newly promoted ongoing call FGS if ACTION_STOP_INCOMING arrives late!
      try {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
      } catch (_: Throwable) {
      }
      if (!isOngoingForegroundActive && !NativeLiveKitEngine.isCallActive()) {
        if (awaitingStartForeground.getAndSet(false)) {
          promoteMinimalSilentForeground()
        }
        stopSelfSafely(startId)
      }
      return START_NOT_STICKY
    }

    if (intent.action == ACTION_INCOMING_CALL) {
      val callerId = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_ID)?.trim().orEmpty()
      val callerName = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_NAME)?.trim().orEmpty()
        .ifEmpty { "Incoming Caller" }
      val callerAvatar = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_AVATAR)?.trim().orEmpty()
      val rawType = intent.getStringExtra(CallPushBridge.EXTRA_CALL_TYPE)?.trim().orEmpty()
      val callType = if (rawType == "voice" || rawType == "audio") "voice" else "video"
      val callId = intent.getStringExtra(CallPushBridge.EXTRA_CALL_ID)?.trim().orEmpty()
      val token = intent.getStringExtra(CallPushBridge.EXTRA_CALL_TOKEN)?.trim().orEmpty()
      val livekitUrl = intent.getStringExtra(CallPushBridge.EXTRA_CALL_URL)?.trim().orEmpty()
      val sentAtMs = intent.getLongExtra(CallPushBridge.EXTRA_CALL_SENT_AT, 0L)
      val callerScreenshotPrivacy = intent.getBooleanExtra(CallPushBridge.EXTRA_CALLER_SCREENSHOT_PRIVACY, true)
      val signalToken = intent.getStringExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN)?.trim().orEmpty()
      val silentIncoming = intent.getBooleanExtra(EXTRA_SILENT_INCOMING, false)

      // If caller already hung up while startForegroundService() was queued, satisfy Android's
      // mandatory startForeground() contract on the silent ongoing channel (zero ring/heads-up flash!)
      // and immediately stop the service.
      if (!isIncomingMode || CallPushBridge.isCallCancelled(callId)) {
        promoteMinimalSilentForeground()
        stopSelfSafely(startId)
        return START_NOT_STICKY
      }
      activeIncomingCallId = callId

      acquireLocks()
      val notification = CallPushBridge.buildIncomingCallNotification(
        context = this,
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
        useCallStyle = true,
        silent = silentIncoming,
      )
      val fallbackNotification = CallPushBridge.buildIncomingCallNotification(
        context = this,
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
        useCallStyle = false,
        silent = silentIncoming,
      )

      val promoted = promoteIncomingToForeground(notification, fallbackNotification)
      isRunning = promoted
      isIncomingMode = promoted
      serviceHandler.removeCallbacks(incomingTimeoutRunnable)
      if (promoted) {
        serviceHandler.postDelayed(incomingTimeoutRunnable, INCOMING_RING_TIMEOUT_MS)
      }
      return START_NOT_STICKY
    }

    // Reject stale ACTION_START_OR_UPDATE enqueued before stop() so ended calls never resurrect
    // an orphaned ongoing-call notification.
    val intentEpoch = intent.getLongExtra(EXTRA_START_EPOCH, -1L)
    if (intentEpoch in 0L until fgsStopEpoch.get()) {
      if (awaitingStartForeground.getAndSet(false)) {
        promoteMinimalSilentForeground()
      }
      stopSelfSafely(startId)
      return START_NOT_STICKY
    }

    serviceHandler.removeCallbacks(incomingTimeoutRunnable)
    if (isIncomingMode) {
      isIncomingMode = false
      try {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
      } catch (_: Throwable) {
      }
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

    // Only claim FOREGROUND_SERVICE_TYPE_CAMERA when the camera is actually enabled
    val appliedMask = promoteToForeground(notification, wantCamera = hasCamera)
    if (appliedMask >= 0) {
      isRunning = true
      val hasMic = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        (appliedMask and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) != 0
      } else {
        true
      }
      val hasCam = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        (appliedMask and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA) != 0
      } else {
        hasCamera || callType == "video"
      }
      Log.i(TAG, "CallForegroundService ongoing promoted mask=$appliedMask hasMic=$hasMic hasCam=$hasCam")
      notifyOngoingForegroundReady(hasMic = hasMic, hasCam = hasCam)
    } else {
      isRunning = false
      isOngoingForegroundActive = false
      hasMicrophoneFgsCapability = false
      hasCameraFgsCapability = false
      Log.w(TAG, "CallForegroundService ongoing promoteToForeground FAILED completely")
    }

    return START_NOT_STICKY
  }

  private fun promoteMinimalSilentForeground() {
    ensureOngoingChannel()
    val smallIcon = applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_sys_phone_call
    val notif = NotificationCompat.Builder(this, ONGOING_CALL_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle("Chatter")
      .setContentText("Ending call...")
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setSilent(true)
      .setOngoing(true)
      .build()
    val hasRecordAudio = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val masks = mutableListOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
      if (hasRecordAudio) masks.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        masks.add(0)
      }
      for (mask in masks.distinct()) {
        try {
          ServiceCompat.startForeground(this, ONGOING_CALL_NOTIFICATION_ID, notif, mask)
          awaitingStartForeground.set(false)
          return
        } catch (_: Throwable) {
        }
      }
    }
    try {
      startForeground(ONGOING_CALL_NOTIFICATION_ID, notif)
      awaitingStartForeground.set(false)
    } catch (_: Throwable) {
    }
  }

  private fun promoteIncomingToForeground(primary: Notification, fallback: Notification): Boolean {
    val notifCandidates = listOf(primary, fallback)
    val hasRecordAudio = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val masks = mutableListOf<Int>()
      // Prefer PHONE_CALL first (valid from background FCM without whileInUse mic restriction),
      // then fall back cleanly.
      masks.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
      if (hasRecordAudio) {
        masks.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      }
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        masks.add(0)
      }
      for (notif in notifCandidates) {
        for (mask in masks.distinct()) {
          try {
            ServiceCompat.startForeground(this, CallPushBridge.CALL_NOTIFICATION_ID, notif, mask)
            awaitingStartForeground.set(false)
            return true
          } catch (t: Throwable) {
            Log.w(TAG, "promoteIncomingToForeground mask=$mask failed: ${t.javaClass.simpleName}: ${t.message}")
          }
        }
      }
    }
    for (notif in notifCandidates) {
      try {
        startForeground(CallPushBridge.CALL_NOTIFICATION_ID, notif)
        awaitingStartForeground.set(false)
        return true
      } catch (t: Throwable) {
        Log.w(TAG, "promoteIncomingToForeground legacy startForeground failed: ${t.message}")
      }
    }
    awaitingStartForeground.set(false)
    // Last-resort direct notify if OEM blocked foreground promotion
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.notify(CallPushBridge.CALL_NOTIFICATION_ID, fallback)
    } catch (_: Throwable) {
    }
    return false
  }

  /**
   * Returns the applied foreground service type mask (>= 0), or -1 if every startForeground attempt threw.
   */
  private fun promoteToForeground(notification: Notification, wantCamera: Boolean): Int {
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

        if (hasRecordAudio) {
          // If CAMERA failed due to background/lockscreen whileInUse, still keep PHONE_CALL|MICROPHONE!
          candidates.add(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
              ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
          )
        }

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
          candidates.add(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
              ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
          )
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
          awaitingStartForeground.set(false)
          return mask
        } catch (t: Throwable) {
          Log.w(TAG, "promoteToForeground mask=$mask failed: ${t.javaClass.simpleName}: ${t.message}")
          // Try next narrower valid foreground service type mask
        }
      }
    }

    return try {
      startForeground(ONGOING_CALL_NOTIFICATION_ID, notification)
      awaitingStartForeground.set(false)
      0
    } catch (t: Throwable) {
      awaitingStartForeground.set(false)
      Log.e(TAG, "promoteToForeground legacy startForeground failed", t)
      -1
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

    val targetActivity = if (NativeLiveKitEngine.isCallActive()) {
      ActiveCallActivity::class.java
    } else {
      MainActivity::class.java
    }
    val openIntent = Intent(this, targetActivity).apply {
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
      callStatus == "ringing" -> "Ringing..."
      callStatus == "calling" -> "Calling..."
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

  private fun stopSelfSafely(startId: Int = latestStartId) {
    serviceHandler.removeCallbacks(incomingTimeoutRunnable)
    isRunning = false
    isIncomingMode = false
    isOngoingForegroundActive = false
    hasMicrophoneFgsCapability = false
    hasCameraFgsCapability = false
    activeIncomingCallId = ""
    releaseLocks()
    try {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
    }
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
      nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
    if (startId >= 0) {
      stopSelf(startId)
    } else {
      stopSelf()
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Keep incoming ringing alerts AND active Pure Native Kotlin calls alive when the user
    // swipes the chat list from Recents (matching WhatsApp/Signal behavior; user hangs up via
    // ActiveCallActivity or the Ongoing Call notification). Only tear down JS-hosted WebRTC calls
    // whose React Native context dies with the task.
    if (!isIncomingMode && !NativeLiveKitEngine.isCallActive()) {
      CallPushBridge.emitCallControlEvent("end_call")
      stopSelfSafely()
    }
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    serviceHandler.removeCallbacks(incomingTimeoutRunnable)
    isRunning = false
    isIncomingMode = false
    isOngoingForegroundActive = false
    hasMicrophoneFgsCapability = false
    hasCameraFgsCapability = false
    releaseLocks()
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(ONGOING_CALL_NOTIFICATION_ID)
      nm?.cancel(CallPushBridge.CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
    super.onDestroy()
  }
}
