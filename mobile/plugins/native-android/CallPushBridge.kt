package com.kavindu.chatter

import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.util.Rational
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

data class NativeCallActionPayload(
  val action: String,
  val callerId: String,
  val callerName: String,
  val callerAvatar: String,
  val callType: String,
  val callId: String,
  val token: String = "",
  val livekitUrl: String = "",
  val sentAtMs: Long = 0L,
  val callerScreenshotPrivacy: Boolean = true,
  val signalToken: String = "",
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
    map.putString("token", token)
    map.putString("url", livekitUrl)
    map.putDouble("sentAt", sentAtMs.toDouble())
    map.putBoolean("callerScreenshotPrivacy", callerScreenshotPrivacy)
    map.putString("signalToken", signalToken)
    map.putDouble("timestampMs", timestampMs.toDouble())
    return map
  }
}

@DoNotStrip
object CallPushBridge {
  const val CALL_NOTIFICATION_ID = 9901
  const val CALL_CHANNEL_ID = "incoming_calls_native"
  const val PREFS_NAME = "chatter_call_prefs"
  const val DEFAULT_API_URL = "https://chatter-chatapp-production.up.railway.app/api"

  const val KEY_FULL_SCREEN_CALLS = "full_screen_calls_enabled"
  const val KEY_MUTE_ALL_NOTIFICATIONS = "mute_all_notifications"
  const val KEY_AUTO_CLEAR_ON_CLOSE = "auto_clear_on_close"
  const val KEY_SERVER_API_URL = "server_api_url"
  const val KEY_AUTH_COOKIE = "auth_cookie"
  const val KEY_PENDING_CLEAR_BEFORE_ISO = "pending_clear_before_iso"
  const val KEY_LAST_BACKGROUNDED_AT_MS = "last_backgrounded_at_ms"
  const val KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS = "ignore_external_activity_until_ms"
  const val KEY_PENDING_BG_VOICES = "pending_bg_voices_json"
  const val VOICE_CHANNEL_ID = "chat_messages"

  const val EXTRA_CALL_ACTION = "chatter_call_action"
  const val EXTRA_CALLER_ID = "chatter_caller_id"
  const val EXTRA_CALLER_NAME = "chatter_caller_name"
  const val EXTRA_CALLER_AVATAR = "chatter_caller_avatar"
  const val EXTRA_CALL_TYPE = "chatter_call_type"
  const val EXTRA_CALL_ID = "chatter_call_id"
  const val EXTRA_CALL_TOKEN = "chatter_call_token"
  const val EXTRA_CALL_URL = "chatter_call_url"
  const val EXTRA_CALL_SENT_AT = "chatter_call_sent_at"
  const val EXTRA_CALLER_SCREENSHOT_PRIVACY = "chatter_caller_screenshot_privacy"
  const val EXTRA_CALL_SIGNAL_TOKEN = "chatter_call_signal_token"

  private val pendingActions = ConcurrentLinkedQueue<NativeCallActionPayload>()
  private val activeListeners = AtomicInteger(0)
  private val networkExecutor = Executors.newCachedThreadPool()

  @Volatile
  private var reactContextRef: ReactApplicationContext? = null

  @Volatile
  private var mainActivityRef: WeakReference<MainActivity>? = null

  @Volatile
  private var isCallActiveForPip: Boolean = false

  @Volatile
  private var activeCallType: String = "video"

  @Volatile
  private var activeCallIsMicMuted: Boolean = false

  @Volatile
  private var activeCallIsCameraOff: Boolean = false

  @Volatile
  private var isSystemPipActive: Boolean = false

  @Volatile
  private var incomingRingtone: Ringtone? = null

  @Volatile
  private var incomingVibrator: Vibrator? = null

  private val ringHandler = Handler(Looper.getMainLooper())
  private val stopAlertsRunnable = Runnable {
    stopIncomingAlerts()
  }

  @Volatile
  private var lifecycleRegistered: Boolean = false

  @Volatile
  private var startedMainActivities: Int = 0

  @Volatile
  private var uiProcessInitialized: Boolean = false

  @Volatile
  var activeIncomingCallId: String? = null

  @Volatile
  private var lastShownCallId: String? = null

  @Volatile
  private var lastShownAtMs: Long = 0L

  @Volatile
  private var lastAcceptActionAtMs: Long = 0L

  @Volatile
  private var activeIncomingActivityRef: WeakReference<IncomingCallActivity>? = null

  @Volatile
  private var lastHandledSignature: String? = null

  @Volatile
  private var lastHandledAtMs: Long = 0L

  @Volatile
  private var lastSignalSignature: String? = null

  @Volatile
  private var lastSignalAtMs: Long = 0L

  @Volatile
  private var autoCloseHandledAtMs: Long = 0L

  private fun prefs(context: Context) =
    context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  private fun toIsoUtc(ms: Long): String {
    val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
    sdf.timeZone = TimeZone.getTimeZone("UTC")
    return sdf.format(Date(ms))
  }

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
            onMainActivityEnteredForeground(activity.applicationContext)
          }
        }
        override fun onActivityResumed(activity: Activity) {
          if (activity is MainActivity) {
            onMainActivityEnteredForeground(activity.applicationContext)
          }
        }
        override fun onActivityPaused(activity: Activity) {}
        override fun onActivityStopped(activity: Activity) {
          if (activity is MainActivity) {
            startedMainActivities = (startedMainActivities - 1).coerceAtLeast(0)
            if (startedMainActivities == 0) {
              onMainActivityEnteredBackground(activity.applicationContext)
            }
          }
        }
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
        override fun onActivityDestroyed(activity: Activity) {}
      })
    }
  }

  fun markUiProcessCreated(context: Context) {
    if (!uiProcessInitialized) {
      uiProcessInitialized = true
      val p = prefs(context)
      if (p.getBoolean(KEY_AUTO_CLEAR_ON_CLOSE, false)) {
        val lastBgMs = p.getLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
        val ignoreUntilMs = p.getLong(KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS, 0L)
        if (lastBgMs > 0L && lastBgMs > ignoreUntilMs) {
          val existing = p.getString(KEY_PENDING_CLEAR_BEFORE_ISO, "").orEmpty()
          if (existing.isEmpty()) {
            p.edit().putString(KEY_PENDING_CLEAR_BEFORE_ISO, toIsoUtc(lastBgMs)).apply()
          }
          wipeLocalAsyncStorageChats(context)
        }
      }
      p.edit()
        .putLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
        .putLong(KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS, 0L)
        .apply()
    }
    ensureCloseServiceRunningIfEnabled(context)
  }

  private fun onMainActivityEnteredForeground(context: Context) {
    prefs(context).edit()
      .putLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
      .putLong(KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS, 0L)
      .apply()
    ensureCloseServiceRunningIfEnabled(context)
  }

  private fun onMainActivityEnteredBackground(context: Context) {
    val p = prefs(context)
    if (p.getBoolean(KEY_AUTO_CLEAR_ON_CLOSE, false)) {
      p.edit().putLong(KEY_LAST_BACKGROUNDED_AT_MS, System.currentTimeMillis()).apply()
    }
  }

  fun markIgnoringExternalActivityTemporarily(context: Context, durationMs: Long = 120_000L) {
    prefs(context).edit()
      .putLong(KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS, System.currentTimeMillis() + durationMs)
      .apply()
  }

  fun syncSessionConfig(
    context: Context,
    apiUrl: String?,
    authCookie: String?,
    autoClearOnClose: Boolean?,
    muteAllNotifications: Boolean?,
  ) {
    val p = prefs(context)
    val edit = p.edit()
    if (!apiUrl.isNullOrBlank()) {
      edit.putString(KEY_SERVER_API_URL, apiUrl.trim().trimEnd('/'))
    }
    if (authCookie != null) {
      edit.putString(KEY_AUTH_COOKIE, authCookie)
    }
    if (autoClearOnClose != null) {
      edit.putBoolean(KEY_AUTO_CLEAR_ON_CLOSE, autoClearOnClose)
      if (!autoClearOnClose) {
        edit.putString(KEY_PENDING_CLEAR_BEFORE_ISO, "")
        edit.putLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
      }
    }
    if (muteAllNotifications != null) {
      edit.putBoolean(KEY_MUTE_ALL_NOTIFICATIONS, muteAllNotifications)
    }
    edit.apply()

    if (muteAllNotifications == true) {
      try {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.cancelAll()
      } catch (_: Throwable) {
      }
      dismissIncomingCall(context, null)
    }

    if (autoClearOnClose == true && !authCookie.isNullOrBlank()) {
      ensureCloseServiceRunningIfEnabled(context)
    } else if (autoClearOnClose == false) {
      try {
        context.stopService(Intent(context, AppCloseCleanupService::class.java))
      } catch (_: Throwable) {
      }
    }
  }

  fun ensureCloseServiceRunningIfEnabled(context: Context) {
    val p = prefs(context)
    val enabled = p.getBoolean(KEY_AUTO_CLEAR_ON_CLOSE, false)
    val hasAuth = !p.getString(KEY_AUTH_COOKIE, "").isNullOrBlank()
    if (enabled && hasAuth) {
      try {
        context.startService(Intent(context, AppCloseCleanupService::class.java))
      } catch (_: Throwable) {
      }
    }
  }

  fun handleAppCloseCleanup(context: Context) {
    val p = prefs(context)
    if (!p.getBoolean(KEY_AUTO_CLEAR_ON_CLOSE, false)) return

    val now = System.currentTimeMillis()
    if (now - autoCloseHandledAtMs < 1500L) return
    autoCloseHandledAtMs = now

    val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
      ?: DEFAULT_API_URL
    val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
    val cutoffIso = toIsoUtc(now)

    p.edit()
      .putString(KEY_PENDING_CLEAR_BEFORE_ISO, cutoffIso)
      .putLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
      .apply()

    wipeLocalAsyncStorageChats(context)

    // If JS is still alive (e.g. exiting via hardware Back button instead of swiping from Recents),
    // immediately clear in-memory Zustand chat state too so reopening never flashes cleared chats.
    val ctx = reactContextRef
    if (ctx != null && ctx.hasActiveReactInstance()) {
      try {
        val map = Arguments.createMap()
        map.putString("beforeIso", cutoffIso)
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("onAutoClearTriggered", map)
      } catch (_: Throwable) {
      }
    }

    if (authCookie.isBlank()) return

    networkExecutor.execute {
      try {
        val endpoint = "$apiUrl/messages/clear-all"
        val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 6000
          readTimeout = 6000
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
          setRequestProperty("Cookie", authCookie)
        }
        val body = JSONObject().put("before", cutoffIso).toString()
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
          writer.write(body)
        }
        val code = conn.responseCode
        conn.disconnect()
        if (code in 200..299) {
          // Keep pending_clear_before_iso so JS also wipes any in-memory/file state cleanly if alive,
          // JS will clear pending_clear_before_iso once consumed
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun wipeLocalAsyncStorageChats(context: Context) {
    try {
      val dbFile = context.applicationContext.getDatabasePath("RKStorage")
      if (!dbFile.exists()) return
      val db = SQLiteDatabase.openDatabase(
        dbFile.absolutePath,
        null,
        SQLiteDatabase.OPEN_READWRITE
      )
      db.use {
        it.execSQL(
          "DELETE FROM catalystLocalStorage WHERE key LIKE 'chatter_cache_%_chat_%' OR key LIKE 'chatter_cache_%_unread' OR key LIKE 'chatter_cache_%_sticker_outbox' OR key LIKE 'chatter_cache_%_voice_outbox'"
        )
      }
    } catch (_: Throwable) {
    }
    try {
      prefs(context).edit().remove(KEY_PENDING_BG_VOICES).apply()
      val voiceDir = File(context.applicationContext.filesDir, "chatter_voice")
      voiceDir.listFiles()?.forEach { child ->
        try {
          child.delete()
        } catch (_: Throwable) {
        }
      }
    } catch (_: Throwable) {
    }
  }

  fun consumePendingAutoClearBeforeIso(context: Context): String {
    val p = prefs(context)
    val value = p.getString(KEY_PENDING_CLEAR_BEFORE_ISO, "").orEmpty()
    if (value.isNotEmpty()) {
      p.edit().putString(KEY_PENDING_CLEAR_BEFORE_ISO, "").apply()
    }
    return value
  }

  fun isNotificationsMuted(context: Context): Boolean =
    prefs(context).getBoolean(KEY_MUTE_ALL_NOTIFICATIONS, false)

  fun isMainActivityInForeground(): Boolean = startedMainActivities > 0

  fun isFullScreenCallsEnabled(context: Context): Boolean =
    prefs(context).getBoolean(KEY_FULL_SCREEN_CALLS, true)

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

  fun attachMainActivity(activity: MainActivity?) {
    mainActivityRef = activity?.let { WeakReference(it) }
  }

  fun startCallForegroundService(
    context: Context,
    callerName: String,
    callType: String,
    callStatus: String,
    isMicMuted: Boolean,
    hasCamera: Boolean,
    connectedAtMs: Long,
  ) {
    CallForegroundService.startOrUpdate(
      context = context.applicationContext,
      callerName = callerName,
      callType = callType,
      callStatus = callStatus,
      isMicMuted = isMicMuted,
      hasCamera = hasCamera,
      connectedAtMs = connectedAtMs,
    )
  }

  fun stopCallForegroundService(context: Context) {
    CallForegroundService.stop(context.applicationContext)
  }

  fun isReactContextActive(): Boolean {
    val ctx = reactContextRef ?: return false
    return ctx.hasActiveReactInstance()
  }

  fun updateCallPipState(
    active: Boolean,
    callType: String,
    isMicMuted: Boolean,
    isCameraOff: Boolean,
  ) {
    val normalizedType = if (callType == "voice" || callType == "audio") "voice" else "video"
    isCallActiveForPip = active
    activeCallType = normalizedType
    activeCallIsMicMuted = isMicMuted
    activeCallIsCameraOff = isCameraOff

    val activity = mainActivityRef?.get() ?: return
    if (activity.isFinishing || activity.isDestroyed) return

    activity.runOnUiThread {
      refreshMainActivityPipParamsInternal(activity)
      if (!active && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInPictureInPictureMode) {
        try {
          activity.moveTaskToBack(false)
        } catch (_: Throwable) {
        }
      }
    }
  }

  fun refreshMainActivityPipParams(activity: Activity?) {
    if (activity == null || activity.isFinishing || activity.isDestroyed) return
    activity.runOnUiThread {
      refreshMainActivityPipParamsInternal(activity)
    }
  }

  private fun refreshMainActivityPipParamsInternal(activity: Activity) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return
    try {
      val params = buildPictureInPictureParams(
        context = activity,
        isVoice = activeCallType == "voice",
        isMicMuted = activeCallIsMicMuted,
        autoEnter = isCallActiveForPip,
      )
      activity.setPictureInPictureParams(params)
    } catch (_: Throwable) {
    }
  }

  fun onMainActivityUserLeaveHint(activity: Activity) {
    if (!isCallActiveForPip) return
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (activity.isFinishing || activity.isDestroyed) return
    if (activity.isInPictureInPictureMode) return
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return

    try {
      val params = buildPictureInPictureParams(
        context = activity,
        isVoice = activeCallType == "voice",
        isMicMuted = activeCallIsMicMuted,
        autoEnter = true,
      )
      activity.enterPictureInPictureMode(params)
    } catch (_: Throwable) {
    }
  }

  fun enterSystemPipFromJs(): Boolean {
    val activity = mainActivityRef?.get() ?: return false
    if (!isCallActiveForPip || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    if (activity.isFinishing || activity.isDestroyed) return false
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
    activity.runOnUiThread {
      try {
        if (!activity.isInPictureInPictureMode) {
          val params = buildPictureInPictureParams(
            context = activity,
            isVoice = activeCallType == "voice",
            isMicMuted = activeCallIsMicMuted,
            autoEnter = true,
          )
          activity.enterPictureInPictureMode(params)
        }
      } catch (_: Throwable) {
      }
    }
    return true
  }

  fun onPictureInPictureModeChanged(activity: Activity, isInPip: Boolean) {
    isSystemPipActive = isInPip
    emitPipModeChangedToJs(isInPip)
    if (!isInPip) {
      refreshMainActivityPipParams(activity)
    }
  }

  fun emitCallControlEvent(control: String) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putString("control", control)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeCallControl", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun emitPipModeChangedToJs(isInPip: Boolean) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putBoolean("isInPictureInPicture", isInPip)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onPictureInPictureChanged", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.O)
  private fun createPipActionIcon(kind: String): Icon {
    val size = 64
    val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.STROKE
      strokeWidth = 5f
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }
    val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.FILL
    }

    when (kind) {
      "mic_on", "mic_off" -> {
        canvas.drawRoundRect(RectF(25f, 12f, 39f, 34f), 7f, 7f, fillPaint)
        canvas.drawArc(RectF(18f, 22f, 46f, 43f), 0f, 180f, false, strokePaint)
        canvas.drawLine(32f, 43f, 32f, 52f, strokePaint)
        canvas.drawLine(24f, 52f, 40f, 52f, strokePaint)
        if (kind == "mic_off") {
          canvas.drawLine(14f, 50f, 50f, 14f, strokePaint)
        }
      }
      "end_call" -> {
        val redPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
          color = Color.parseColor("#FF3B30")
          style = Paint.Style.FILL
        }
        canvas.drawCircle(32f, 32f, 28f, redPaint)
        val handsetPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
          color = Color.WHITE
          style = Paint.Style.STROKE
          strokeWidth = 6f
          strokeCap = Paint.Cap.ROUND
        }
        canvas.drawArc(RectF(16f, 27f, 48f, 49f), 205f, 130f, false, handsetPaint)
      }
    }
    return Icon.createWithBitmap(bmp)
  }

  @RequiresApi(Build.VERSION_CODES.O)
  private fun buildPictureInPictureParams(
    context: Context,
    isVoice: Boolean,
    isMicMuted: Boolean,
    autoEnter: Boolean,
  ): PictureInPictureParams {
    val aspect = if (isVoice) Rational(235, 100) else Rational(9, 16)
    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    val muteIntent = Intent(context, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_TOGGLE_MIC
    }
    val mutePi = PendingIntent.getBroadcast(context, 9911, muteIntent, piFlags)
    val muteLabel = if (isMicMuted) "Unmute" else "Mute"
    val muteAction = RemoteAction(
      createPipActionIcon(if (isMicMuted) "mic_off" else "mic_on"),
      muteLabel,
      muteLabel,
      mutePi,
    )

    val endIntent = Intent(context, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_PIP_END_CALL
    }
    val endPi = PendingIntent.getBroadcast(context, 9912, endIntent, piFlags)
    val endAction = RemoteAction(
      createPipActionIcon("end_call"),
      "End Call",
      "End Call",
      endPi,
    )

    val builder = PictureInPictureParams.Builder()
      .setAspectRatio(aspect)
      .setActions(listOf(muteAction, endAction))

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setAutoEnterEnabled(autoEnter)
      builder.setSeamlessResizeEnabled(true)
    }

    return builder.build()
  }

  fun onJsListenerAdded() {
    activeListeners.incrementAndGet()
  }

  fun onJsListenerRemoved(count: Int) {
    activeListeners.updateAndGet { cur -> (cur - count).coerceAtLeast(0) }
  }

  private fun isJsListenerReady(): Boolean = activeListeners.get() > 0

  fun markAcceptInitiated() {
    lastAcceptActionAtMs = System.currentTimeMillis()
  }

  fun shouldBypassInitialBiometricLock(): Boolean {
    val now = System.currentTimeMillis()
    if (now - lastAcceptActionAtMs in 0..12_000L) return true
    return pendingActions.any { it.action == "accept" && now - it.timestampMs <= 75_000L }
  }

  fun stageAcceptedCall(payload: NativeCallActionPayload) {
    lastAcceptActionAtMs = System.currentTimeMillis()
    val sig = "${payload.action}:${payload.callerId}:${payload.callId}"
    pendingActions.removeAll { "${it.action}:${it.callerId}:${it.callId}" == sig }
    pendingActions.add(payload)
  }

  fun consumePendingCallActions(): WritableArray {
    if (activeListeners.get() <= 0) {
      activeListeners.set(1)
    }
    val arr = Arguments.createArray()
    val now = System.currentTimeMillis()
    while (true) {
      val item = pendingActions.poll() ?: break
      val sig = "${item.action}:${item.callerId}:${item.callId}"
      val alreadyDispatched = sig == lastHandledSignature && now - lastHandledAtMs < 5000L
      if (!alreadyDispatched && now - item.timestampMs <= 75_000L) {
        lastHandledSignature = sig
        lastHandledAtMs = now
        arr.pushMap(item.toWritableMap())
      }
    }
    return arr
  }

  fun sendNativeCallSignal(
    context: Context,
    action: String,
    callerId: String,
    callId: String,
    signalToken: String = "",
  ) {
    if (callerId.isBlank()) return
    val sig = "$action:$callerId:$callId"
    val now = System.currentTimeMillis()
    if (sig == lastSignalSignature && now - lastSignalAtMs < 4000L) {
      return
    }
    lastSignalSignature = sig
    lastSignalAtMs = now
    val p = prefs(context)
    val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
      ?: DEFAULT_API_URL
    val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
    if (signalToken.isBlank() && authCookie.isBlank()) return

    networkExecutor.execute {
      try {
        val conn = (URL("$apiUrl/livekit/signal").openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 5000
          readTimeout = 5000
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
          if (authCookie.isNotBlank()) {
            setRequestProperty("Cookie", authCookie)
          }
        }
        val body = JSONObject().apply {
          put("action", action)
          put("callerId", callerId)
          put("roomName", callId)
          if (signalToken.isNotBlank()) put("signalToken", signalToken)
        }.toString()
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
          writer.write(body)
        }
        conn.responseCode
        conn.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  fun emitIncomingCallToJs(payload: NativeCallActionPayload): Boolean {
    val ctx = reactContextRef ?: return false
    if (!isJsListenerReady() || !ctx.hasActiveReactInstance()) return false
    ctx.runOnUiQueueThread {
      try {
        if (isJsListenerReady() && ctx.hasActiveReactInstance()) {
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeIncomingCall", payload.toWritableMap())
        }
      } catch (_: Throwable) {
      }
    }
    return true
  }

  fun showIncomingCall(
    context: Context,
    callerId: String,
    callerName: String,
    callerAvatar: String,
    callType: String,
    callId: String,
    token: String = "",
    livekitUrl: String = "",
    sentAtMs: Long = 0L,
    callerScreenshotPrivacy: Boolean = true,
    signalToken: String = "",
  ) {
    if (callerId.isEmpty() || isNotificationsMuted(context)) return

    val resolvedType = if (callType == "audio" || callType == "voice") "voice" else "video"
    val resolvedName = callerName.ifBlank { "Incoming Caller" }
    val resolvedCallId = callId.ifBlank { callerId }
    val now = System.currentTimeMillis()

    if (resolvedCallId == lastShownCallId && now - lastShownAtMs < 15_000L) {
      return
    }
    lastShownCallId = resolvedCallId
    lastShownAtMs = now
    activeIncomingCallId = resolvedCallId

    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    ensureIncomingCallChannel(nm)

    val fullScreenIntent = Intent(context, IncomingCallActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_NO_USER_ACTION or
        Intent.FLAG_ACTIVITY_NO_ANIMATION or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALL_TOKEN, token)
      putExtra(EXTRA_CALL_URL, livekitUrl)
      putExtra(EXTRA_CALL_SENT_AT, sentAtMs)
      putExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
      putExtra(EXTRA_CALL_SIGNAL_TOKEN, signalToken)
    }

    val fullScreenEnabled = isFullScreenCallsEnabled(context)
    val canDirectLaunchOverApps =
      Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(context)

    var launchedDirectly = false
    if (fullScreenEnabled && canDirectLaunchOverApps) {
      wakeScreenBrieflyIfNeeded(context)
      try {
        context.startActivity(fullScreenIntent)
        launchedDirectly = true
      } catch (_: Throwable) {
      }
      if (launchedDirectly) {
        startIncomingAlerts(context)
      }
    }

    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val fullScreenPi = PendingIntent.getActivity(context, 9901, fullScreenIntent, piFlags)

    val acceptIntent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(EXTRA_CALL_ACTION, "accept")
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALL_TOKEN, token)
      putExtra(EXTRA_CALL_URL, livekitUrl)
      putExtra(EXTRA_CALL_SENT_AT, sentAtMs)
      putExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, callerScreenshotPrivacy)
      putExtra(EXTRA_CALL_SIGNAL_TOKEN, signalToken)
    }
    val acceptPi = PendingIntent.getActivity(context, 9902, acceptIntent, piFlags)

    val declineIntent = Intent(context, CallActionReceiver::class.java).apply {
      action = CallActionReceiver.ACTION_DECLINE_CALL
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, resolvedName)
      putExtra(EXTRA_CALLER_AVATAR, callerAvatar)
      putExtra(EXTRA_CALL_TYPE, resolvedType)
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALL_SIGNAL_TOKEN, signalToken)
    }
    val declinePi = PendingIntent.getBroadcast(context, 9903, declineIntent, piFlags)

    val subtitle = if (resolvedType == "voice") "Chatter Audio..." else "Chatter Video..."
    val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
      ?: android.R.drawable.sym_call_incoming

    val builder = NotificationCompat.Builder(context, CALL_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(resolvedName)
      .setContentText(subtitle)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setOngoing(true)
      .setAutoCancel(false)
      .setTimeoutAfter(55_000L)
      .setContentIntent(fullScreenPi)

    // Keep notification silent when IncomingCallActivity already owns ringtone/vibration so it never double-rings,
    // while preserving the WhatsApp-style CallStyle Answer/Decline fallback in the shade & heads-up.
    if (launchedDirectly) {
      builder.setSilent(true).setOnlyAlertOnce(true)
    }

    try {
      val callerPerson = Person.Builder()
        .setName(resolvedName)
        .setImportant(true)
        .build()
      val callStyle = NotificationCompat.CallStyle.forIncomingCall(
        callerPerson,
        declinePi,
        acceptPi,
      ).setIsVideo(resolvedType == "video")
      builder.setStyle(callStyle)
    } catch (_: Throwable) {
      builder
        .addAction(0, "Decline", declinePi)
        .addAction(0, "Accept", acceptPi)
    }

    if (fullScreenEnabled && !launchedDirectly) {
      builder.setFullScreenIntent(fullScreenPi, true)
    }

    val notification = builder.build().apply {
      if (!launchedDirectly) {
        flags = flags or Notification.FLAG_INSISTENT
      }
    }
    nm.notify(CALL_NOTIFICATION_ID, notification)
  }

  private fun wakeScreenBrieflyIfNeeded(context: Context) {
    try {
      val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      if (pm.isInteractive) return
      @Suppress("DEPRECATION")
      val wl = pm.newWakeLock(
        PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
          PowerManager.ACQUIRE_CAUSES_WAKEUP or
          PowerManager.ON_AFTER_RELEASE,
        "chatter:incoming_call_wake"
      )
      wl.setReferenceCounted(false)
      wl.acquire(3500L)
    } catch (_: Throwable) {
    }
  }

  private fun startIncomingAlerts(context: Context) {
    stopIncomingAlerts()
    val appCtx = context.applicationContext
    try {
      val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val ringerMode = am?.ringerMode ?: AudioManager.RINGER_MODE_NORMAL

      if (ringerMode == AudioManager.RINGER_MODE_NORMAL) {
        val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
          ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val ringtone = RingtoneManager.getRingtone(appCtx, uri)
        if (ringtone != null) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            ringtone.audioAttributes = AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
              .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
              .build()
          }
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ringtone.isLooping = true
          }
          ringtone.play()
          incomingRingtone = ringtone
        }
      }

      if (ringerMode != AudioManager.RINGER_MODE_SILENT) {
        val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          (appCtx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
          @Suppress("DEPRECATION")
          appCtx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        if (vibrator?.hasVibrator() == true) {
          val pattern = longArrayOf(0, 600, 450, 600)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0))
          } else {
            @Suppress("DEPRECATION")
            vibrator.vibrate(pattern, 0)
          }
          incomingVibrator = vibrator
        }
      }
    } catch (_: Throwable) {
    }
    ringHandler.removeCallbacks(stopAlertsRunnable)
    ringHandler.postDelayed(stopAlertsRunnable, 55_000L)
  }

  private fun stopIncomingAlerts() {
    ringHandler.removeCallbacks(stopAlertsRunnable)
    try {
      incomingRingtone?.stop()
    } catch (_: Throwable) {
    }
    incomingRingtone = null
    try {
      incomingVibrator?.cancel()
    } catch (_: Throwable) {
    }
    incomingVibrator = null
  }

  private fun ensureIncomingCallChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val existing = nm.getNotificationChannel(CALL_CHANNEL_ID)
    if (existing != null) return

    val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()

    val channel = NotificationChannel(
      CALL_CHANNEL_ID,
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

  fun cancelNotificationOnly(context: Context, callId: String? = null) {
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    activeIncomingCallId = null
    if (callId.isNullOrBlank() || callId == lastShownCallId) {
      lastShownCallId = null
    }
    stopIncomingAlerts()
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.cancel(CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
  }

  fun dismissIncomingCall(context: Context, callId: String? = null) {
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    cancelNotificationOnly(context, callId)
    try {
      val act = activeIncomingActivityRef?.get()
      if (act != null && !act.isFinishing && !act.isDestroyed) {
        act.runOnUiThread {
          act.finishAndRemoveTaskSafely()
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
    if (payload.action == "accept") {
      lastAcceptActionAtMs = now
    }

    val ctx = reactContextRef
    if (isJsListenerReady() && ctx != null && ctx.hasActiveReactInstance()) {
      lastHandledSignature = sig
      lastHandledAtMs = now
      pendingActions.removeAll { "${it.action}:${it.callerId}:${it.callId}" == sig }
      ctx.runOnUiQueueThread {
        try {
          if (isJsListenerReady() && ctx.hasActiveReactInstance()) {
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
      stageAcceptedCall(payload)
    }
  }

  fun handleCallIntent(context: Context, intent: Intent?) {
    if (intent == null) return
    val action = intent.getStringExtra(EXTRA_CALL_ACTION)?.trim().orEmpty()
    if (action.isEmpty()) return

    val callerId = intent.getStringExtra(EXTRA_CALLER_ID)?.trim().orEmpty()
    if (callerId.isEmpty()) return

    val callerName = intent.getStringExtra(EXTRA_CALLER_NAME)?.trim().orEmpty().ifEmpty { "Incoming Caller" }
    val callerAvatar = intent.getStringExtra(EXTRA_CALLER_AVATAR)?.trim().orEmpty()
    val callType = intent.getStringExtra(EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" }
    val callId = intent.getStringExtra(EXTRA_CALL_ID)?.trim().orEmpty()
    val token = intent.getStringExtra(EXTRA_CALL_TOKEN)?.trim().orEmpty()
    val livekitUrl = intent.getStringExtra(EXTRA_CALL_URL)?.trim().orEmpty()
    val sentAtMs = intent.getLongExtra(EXTRA_CALL_SENT_AT, 0L)
    val callerScreenshotPrivacy = intent.getBooleanExtra(EXTRA_CALLER_SCREENSHOT_PRIVACY, true)
    val signalToken = intent.getStringExtra(EXTRA_CALL_SIGNAL_TOKEN)?.trim().orEmpty()

    intent.removeExtra(EXTRA_CALL_ACTION)
    dismissIncomingCall(context, callId.ifEmpty { null })

    // Immediately notify caller over HTTP on accept so caller stops ringing at ~60ms even during cold app launch
    if (action == "accept") {
      markAcceptInitiated()
      sendNativeCallSignal(
        context = context.applicationContext,
        action = "accept",
        callerId = callerId,
        callId = callId,
        signalToken = signalToken,
      )
    }

    dispatchAction(
      NativeCallActionPayload(
        action = action,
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
    )
  }

  private fun sanitizeVoiceFileId(raw: String): String {
    val cleaned = raw.replace(Regex("[^a-zA-Z0-9._-]"), "_")
    return if (cleaned.isBlank()) "voice_${System.currentTimeMillis()}" else cleaned.take(96)
  }

  private fun formatVoiceDurationLabel(durationMs: Long): String {
    val totalSec = (durationMs / 1000L).coerceAtLeast(1L)
    val mins = totalSec / 60L
    val secs = totalSec % 60L
    return String.format(Locale.US, "%d:%02d", mins, secs)
  }

  /**
   * Downloads an offline voice message in the background upon receiving an FCM data push,
   * saves the .m4a directly to local app files, ACKs the backend so MongoDB deletes it immediately,
   * queues metadata for JS hydration, and shows a local notification if backgrounded.
   */
  fun downloadVoiceInBackground(context: Context, payload: Map<String, String>) {
    val appCtx = context.applicationContext
    val messageId = payload["messageId"].orEmpty().trim()
    val senderId = payload["senderId"].orEmpty().trim()
    if (messageId.isEmpty() || senderId.isEmpty()) return

    val senderName = payload["senderName"].orEmpty().ifBlank { "Chatter User" }
    val senderAvatar = payload["senderAvatar"].orEmpty()
    val durationMs = payload["durationMs"]?.toLongOrNull() ?: 0L
    val waveformRaw = payload["waveform"].orEmpty().ifBlank { "[]" }
    val createdAt = payload["createdAt"].orEmpty().ifBlank { toIsoUtc(System.currentTimeMillis()) }
    val expiresAt = payload["expiresAt"].orEmpty()

    networkExecutor.execute {
      try {
        val p = prefs(appCtx)
        val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
          ?: DEFAULT_API_URL
        val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
        if (authCookie.isBlank()) return@execute

        val downloadUrl = "$apiUrl/messages/voice/${Uri.encode(messageId)}"
        val conn = (URL(downloadUrl).openConnection() as HttpURLConnection).apply {
          requestMethod = "GET"
          connectTimeout = 10_000
          readTimeout = 20_000
          setRequestProperty("Cookie", authCookie)
        }

        val code = conn.responseCode
        if (code !in 200..299) {
          conn.disconnect()
          return@execute
        }

        val audioBytes = conn.inputStream.use { it.readBytes() }
        conn.disconnect()
        if (audioBytes.isEmpty()) return@execute

        val voiceDir = File(appCtx.filesDir, "chatter_voice")
        if (!voiceDir.exists()) voiceDir.mkdirs()
        val destFile = File(voiceDir, "${sanitizeVoiceFileId(messageId)}.m4a")
        FileOutputStream(destFile).use { it.write(audioBytes) }
        val localUri = Uri.fromFile(destFile).toString()

        // Queue metadata in SharedPreferences so JS imports it cleanly (even if later opened offline)
        val entry = JSONObject().apply {
          put("messageId", messageId)
          put("senderId", senderId)
          put("senderName", senderName)
          put("senderAvatar", senderAvatar)
          put("durationMs", durationMs)
          put("waveform", waveformRaw)
          put("localUri", localUri)
          put("createdAt", createdAt)
          if (expiresAt.isNotEmpty()) put("expiresAt", expiresAt)
        }
        appendPendingBackgroundVoice(appCtx, entry)

        // Immediately ACK to backend so MongoDB deletes the cloud PendingVoice copy right away
        try {
          val ackUrl = "$apiUrl/messages/voice/${Uri.encode(messageId)}/ack"
          val ackConn = (URL(ackUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 8_000
            readTimeout = 8_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Cookie", authCookie)
          }
          OutputStreamWriter(ackConn.outputStream, Charsets.UTF_8).use { it.write("{}") }
          ackConn.responseCode
          ackConn.disconnect()
        } catch (_: Throwable) {
        }

        // Notify JS immediately if React context is alive
        val ctx = reactContextRef
        if (ctx != null && ctx.hasActiveReactInstance()) {
          try {
            ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
              .emit("onBackgroundVoiceDownloaded", jsonToVoiceWritableMap(entry))
          } catch (_: Throwable) {
          }
        }

        // Show local chat notification when app is not foregrounded and not muted / not Notes disguised
        val appPrefs = appCtx.getSharedPreferences("chatter_app_prefs", Context.MODE_PRIVATE)
        val isNotesDisguise = appPrefs.getString("active_launcher_preset", "chatter") == "notes"
        if (!isMainActivityInForeground() && !isNotificationsMuted(appCtx) && !isNotesDisguise) {
          showVoiceMessageNotification(appCtx, messageId, senderId, senderName, durationMs)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun appendPendingBackgroundVoice(context: Context, entry: JSONObject) {
    synchronized(this) {
      try {
        val p = prefs(context)
        val existingRaw = p.getString(KEY_PENDING_BG_VOICES, "[]").orEmpty()
        val arr = try {
          JSONArray(existingRaw)
        } catch (_: Throwable) {
          JSONArray()
        }
        val newId = entry.optString("messageId")
        val filtered = JSONArray()
        for (i in 0 until arr.length()) {
          val item = arr.optJSONObject(i) ?: continue
          if (item.optString("messageId") != newId) {
            filtered.put(item)
          }
        }
        filtered.put(entry)
        // Keep last 60 pending items
        val trimmed = JSONArray()
        val start = (filtered.length() - 60).coerceAtLeast(0)
        for (i in start until filtered.length()) {
          trimmed.put(filtered.get(i))
        }
        p.edit().putString(KEY_PENDING_BG_VOICES, trimmed.toString()).apply()
      } catch (_: Throwable) {
      }
    }
  }

  private fun jsonToVoiceWritableMap(obj: JSONObject): WritableMap {
    val map = Arguments.createMap()
    map.putString("messageId", obj.optString("messageId"))
    map.putString("senderId", obj.optString("senderId"))
    map.putString("senderName", obj.optString("senderName"))
    map.putString("senderAvatar", obj.optString("senderAvatar"))
    map.putDouble("durationMs", obj.optLong("durationMs", 0L).toDouble())
    map.putString("waveform", obj.optString("waveform", "[]"))
    map.putString("localUri", obj.optString("localUri"))
    map.putString("createdAt", obj.optString("createdAt"))
    map.putString("expiresAt", obj.optString("expiresAt"))
    return map
  }

  fun consumePendingBackgroundVoices(context: Context): WritableArray {
    val out = Arguments.createArray()
    synchronized(this) {
      try {
        val p = prefs(context)
        val raw = p.getString(KEY_PENDING_BG_VOICES, "").orEmpty()
        if (raw.isBlank()) return out
        p.edit().remove(KEY_PENDING_BG_VOICES).apply()
        val arr = JSONArray(raw)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          out.pushMap(jsonToVoiceWritableMap(obj))
        }
      } catch (_: Throwable) {
      }
    }
    return out
  }

  private fun showVoiceMessageNotification(
    context: Context,
    messageId: String,
    senderId: String,
    senderName: String,
    durationMs: Long,
  ) {
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        if (nm.getNotificationChannel(VOICE_CHANNEL_ID) == null) {
          val ch = NotificationChannel(
            VOICE_CHANNEL_ID,
            "Messages",
            NotificationManager.IMPORTANCE_HIGH
          )
          nm.createNotificationChannel(ch)
        }
      }

      val openIntent = Intent(context, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        putExtra("senderId", senderId)
        putExtra("messageId", messageId)
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
      val pendingOpen = PendingIntent.getActivity(context, messageId.hashCode(), openIntent, flags)

      val smallIcon = context.applicationInfo.icon
      val durLabel = formatVoiceDurationLabel(durationMs)
      val notif = NotificationCompat.Builder(context, VOICE_CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(senderName)
        .setContentText("Voice message ($durLabel)")
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setContentIntent(pendingOpen)
        .build()

      nm.notify(messageId.hashCode(), notif)
    } catch (_: Throwable) {
    }
  }
}
