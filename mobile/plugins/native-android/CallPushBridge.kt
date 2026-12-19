package com.kavindu.chatter

import android.app.Activity
import android.app.Application
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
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
import android.media.AudioRecordingConfiguration
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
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
import android.telecom.DisconnectCause
import android.util.Rational
import android.view.WindowManager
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
import java.util.concurrent.ConcurrentHashMap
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
  const val CALL_CHANNEL_ID = "incoming_calls_v2"
  const val PREFS_NAME = "chatter_call_prefs"
  const val DEFAULT_API_URL = "https://chatter-chatapp-production.up.railway.app/api"

  const val KEY_FULL_SCREEN_CALLS = "full_screen_calls_enabled"
  const val KEY_MUTE_ALL_NOTIFICATIONS = "mute_all_notifications"
  const val KEY_AUTO_CLEAR_ON_CLOSE = "auto_clear_on_close"
  const val KEY_APP_PRESET = "app_preset"
  const val KEY_DISGUISE_NOTIF_AS_NOTES = "disguise_notifications_as_notes"
  const val KEY_DISGUISE_CALLS_AS_NOTES = "disguise_calls_as_notes"
  const val KEY_NOTES_MSG_INDEX = "notes_msg_copy_index"
  const val KEY_NOTES_CALL_INDEX = "notes_call_copy_index"
  const val KEY_NOTES_MISSED_INDEX = "notes_missed_copy_index"
  const val KEY_SERVER_API_URL = "server_api_url"
  const val KEY_AUTH_COOKIE = "auth_cookie"
  const val KEY_PENDING_CLEAR_BEFORE_ISO = "pending_clear_before_iso"
  const val KEY_LAST_BACKGROUNDED_AT_MS = "last_backgrounded_at_ms"
  const val KEY_IGNORE_EXTERNAL_ACTIVITY_UNTIL_MS = "ignore_external_activity_until_ms"
  const val KEY_PENDING_BG_VOICES = "pending_bg_voices_json"
  const val KEY_PENDING_BG_MESSAGES = "pending_bg_messages_json"
  const val KEY_NOTIF_HISTORY_PREFIX = "notif_hist_"
  const val KEY_LAST_KNOWN_LK_URL = "last_known_livekit_url"
  const val KEY_REGIONAL_LK_RAW = "regional_lk_raw_url"
  const val KEY_REGIONAL_LK_URL = "regional_lk_edge_url"
  const val KEY_REGIONAL_LK_TS = "regional_lk_ts_ms"
  const val KEY_REGIONAL_LK_TRANSPORT = "regional_lk_transport"
  const val VOICE_CHANNEL_ID = "chat_messages"
  const val CHAT_MESSAGES_CHANNEL_ID = "chat_messages"
  const val NOTES_UPDATES_CHANNEL_ID = "notes_updates"
  const val MISSED_CALLS_CHANNEL_ID = "missed_calls"
  const val NOTES_CALL_NOTIFICATION_ID = 9904
  const val NOTES_MISSED_CALL_NOTIFICATION_ID = 9905
  const val EXTRA_OPEN_CHAT_PEER_ID = "chatter_open_chat_peer_id"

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

  private data class CachedRegionalEntry(
    val url: String,
    val cachedAtMs: Long,
    val transport: String,
  )

  private val pendingActions = ConcurrentLinkedQueue<NativeCallActionPayload>()
  private val recentlyCancelledCallIds = ConcurrentHashMap<String, Long>()
  private val resolvedRegionalUrls = ConcurrentHashMap<String, CachedRegionalEntry>()
  private val eventListenerCounts = ConcurrentHashMap<String, AtomicInteger>()
  private val totalListeners = AtomicInteger(0)
  private val networkExecutor = Executors.newFixedThreadPool(3)

  private const val REGIONAL_URL_CACHE_TTL_MS = 6L * 60L * 60L * 1000L

  @Volatile
  private var pendingPrewarmCall: NativeCallActionPayload? = null

  @Volatile
  private var reactHostWarmupRequestedAtMs: Long = 0L

  @Volatile
  private var cachedNotesIconBitmap: Bitmap? = null

  private val NOTES_MESSAGE_BODIES = arrayOf(
    "Shared note updated",
    "Checklist synced across devices",
    "2 items checked off in Daily Tasks",
    "Quick note saved cleanly",
    "New edit in Workspace Ideas",
    "Pinned note has a new update",
    "Folder sync completed",
    "1 item updated in Grocery List",
    "Draft synced to Personal Notes",
    "Cloud backup finished just now",
    "Pinned checklist updated",
    "Reminder note saved",
    "Formatting updated in Reading List",
    "3 notes synced in background",
  )

  private val NOTES_CALL_BODIES = arrayOf(
    "Priority note reminder",
    "Pinned checklist requires attention",
    "Scheduled note alert: Review today",
    "Reminder due in Daily Notes",
    "Urgent note flagged for review",
    "Shared checklist reminder triggered",
    "Time-sensitive note update",
    "Pinned task reminder active",
  )

  private val NOTES_MISSED_CALL_BODIES = arrayOf(
    "1 pending reminder in Daily Notes",
    "Pinned checklist awaiting review",
    "Quick note sync completed",
    "Unchecked task in Personal Notes",
    "1 reminder snoozed in Notes",
    "Updated draft in Workspace Notes",
    "Daily checklist ready to review",
  )

  @Volatile
  private var reactContextRef: ReactApplicationContext? = null

  @Volatile
  private var mainActivityRef: WeakReference<MainActivity>? = null

  @Volatile
  var isCallActiveForPip: Boolean = false
    private set

  @Volatile
  private var activeCallType: String = "video"

  @Volatile
  private var activeCallIsMicMuted: Boolean = false

  @Volatile
  private var activeCallIsCameraOff: Boolean = false

  @Volatile
  private var isSystemPipActive: Boolean = false

  @Volatile
  private var isShowWhenLockedActive: Boolean = false

  @Volatile
  private var isLocalExternalHoldActive: Boolean = false

  @Volatile
  private var telecomHoldActive: Boolean = false

  @Volatile
  private var audioFocusLostHold: Boolean = false

  @Volatile
  private var audioModeCallHold: Boolean = false

  @Volatile
  private var silencedExternalHold: Boolean = false

  @Volatile
  private var isDeviceScreenOff: Boolean = false

  @Volatile
  private var lastSelfTelecomActivationAtMs: Long = 0L

  @Volatile
  private var activeIncomingCallPayload: NativeCallActionPayload? = null

  @Volatile
  private var callActiveStartedAtMs: Long = 0L

  private var audioModeChangedListener: Any? = null
  private var audioRecordingCallback: Any? = null
  private var screenStateReceiver: BroadcastReceiver? = null
  private var activeNetworkCallback: ConnectivityManager.NetworkCallback? = null
  private var lastActiveNetworkHandle: Long = -1L
  private var lastNetworkTransport: String = "unknown"
  private var registeredMonitorContext: Context? = null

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
  private var lastAcceptedCallId: String? = null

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

  @Volatile
  private var pendingOpenChatPeerId: String? = null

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
    appPreset: String? = null,
    disguiseNotificationsAsNotes: Boolean? = null,
    disguiseCallsAsNotes: Boolean? = null,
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
    if (!appPreset.isNullOrBlank()) {
      edit.putString(KEY_APP_PRESET, appPreset.trim())
    }
    if (disguiseNotificationsAsNotes != null) {
      edit.putBoolean(KEY_DISGUISE_NOTIF_AS_NOTES, disguiseNotificationsAsNotes)
    }
    if (disguiseCallsAsNotes != null) {
      edit.putBoolean(KEY_DISGUISE_CALLS_AS_NOTES, disguiseCallsAsNotes)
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

  fun handleAppCloseCleanup(context: Context, onComplete: (() -> Unit)? = null) {
    val p = prefs(context)
    if (!p.getBoolean(KEY_AUTO_CLEAR_ON_CLOSE, false)) {
      onComplete?.invoke()
      return
    }

    val now = System.currentTimeMillis()
    if (now - autoCloseHandledAtMs < 1500L) {
      onComplete?.invoke()
      return
    }
    autoCloseHandledAtMs = now

    val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
      ?: DEFAULT_API_URL
    val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
    val cutoffIso = toIsoUtc(now)

    p.edit()
      .putString(KEY_PENDING_CLEAR_BEFORE_ISO, cutoffIso)
      .putLong(KEY_LAST_BACKGROUNDED_AT_MS, 0L)
      .commit()

    wipeLocalAsyncStorageChats(context)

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

    if (authCookie.isBlank()) {
      onComplete?.invoke()
      return
    }

    networkExecutor.execute {
      var conn: HttpURLConnection? = null
      try {
        val endpoint = "$apiUrl/messages/clear-all"
        conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 5000
          readTimeout = 5000
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
          setRequestProperty("Cookie", authCookie)
        }
        val body = JSONObject().put("before", cutoffIso).toString()
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
          writer.write(body)
        }
        conn.responseCode
      } catch (_: Throwable) {
      } finally {
        try { conn?.disconnect() } catch (_: Throwable) {}
        onComplete?.invoke()
      }
    }
  }

  private fun wipeLocalAsyncStorageChats(context: Context) {
    try {
      val dbFile = context.applicationContext.getDatabasePath("RKStorage")
      if (dbFile.exists()) {
        val db = SQLiteDatabase.openDatabase(
          dbFile.absolutePath,
          null,
          SQLiteDatabase.OPEN_READWRITE
        )
        db.use {
          it.rawQuery("PRAGMA busy_timeout = 3000", null)?.close()
          it.execSQL(
            "DELETE FROM catalystLocalStorage WHERE key LIKE 'chatter_cache_%_chat_%' OR key LIKE 'chatter_cache_%_unread' OR key LIKE 'chatter_cache_%_last_messages' OR key LIKE 'chatter_cache_%_conversation_peers' OR key LIKE 'chatter_cache_%_message_outbox' OR key LIKE 'chatter_cache_%_sticker_outbox' OR key LIKE 'chatter_cache_%_voice_outbox'"
          )
        }
      }
    } catch (_: Throwable) {
    }
    try {
      val p = prefs(context)
      val edit = p.edit()
        .remove(KEY_PENDING_BG_VOICES)
        .remove(KEY_PENDING_BG_MESSAGES)
      for (k in p.all.keys) {
        if (k.startsWith(KEY_NOTIF_HISTORY_PREFIX)) {
          edit.remove(k)
        }
      }
      edit.commit()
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

  fun isNotesPresetActive(context: Context): Boolean {
    val appPrefs = context.applicationContext.getSharedPreferences("chatter_app_prefs", Context.MODE_PRIVATE)
    val active = appPrefs.getString("active_launcher_preset", "").orEmpty().ifBlank {
      prefs(context).getString(KEY_APP_PRESET, "chatter").orEmpty()
    }
    return active == "notes"
  }

  fun shouldDisguiseMessagesAsNotes(context: Context): Boolean {
    if (!isNotesPresetActive(context)) return false
    return prefs(context).getBoolean(KEY_DISGUISE_NOTIF_AS_NOTES, true)
  }

  fun shouldDisguiseCallsAsNotes(context: Context): Boolean {
    if (!isNotesPresetActive(context)) return false
    return prefs(context).getBoolean(KEY_DISGUISE_CALLS_AS_NOTES, false)
  }

  private fun nextNotesBody(
    context: Context,
    indexKey: String,
    pool: Array<String>,
    stride: Int,
  ): String {
    if (pool.isEmpty()) return "Note updated"
    synchronized(this) {
      val p = prefs(context)
      val current = ((p.getInt(indexKey, 0) % pool.size) + pool.size) % pool.size
      val next = (current + stride) % pool.size
      p.edit().putInt(indexKey, next).apply()
      return pool[current]
    }
  }

  private fun getOrCreateNotesIconBitmap(): Bitmap {
    cachedNotesIconBitmap?.let { if (!it.isRecycled) return it }
    val size = 128
    val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = 0xFFF59E0B.toInt()
      style = Paint.Style.FILL
    }
    canvas.drawRoundRect(RectF(0f, 0f, size.toFloat(), size.toFloat()), 32f, 32f, bgPaint)

    val pagePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.FILL
    }
    canvas.drawRoundRect(RectF(34f, 26f, 94f, 102f), 8f, 8f, pagePaint)

    val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = 0xFFF59E0B.toInt()
      style = Paint.Style.FILL
    }
    canvas.drawRoundRect(RectF(44f, 44f, 84f, 50f), 3f, 3f, linePaint)
    canvas.drawRoundRect(RectF(44f, 60f, 84f, 66f), 3f, 3f, linePaint)
    canvas.drawRoundRect(RectF(44f, 76f, 70f, 82f), 3f, 3f, linePaint)

    cachedNotesIconBitmap = bmp
    return bmp
  }

  private fun ensureNotesUpdatesChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (nm.getNotificationChannel(NOTES_UPDATES_CHANNEL_ID) != null) return
    val defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    val ch = NotificationChannel(
      NOTES_UPDATES_CHANNEL_ID,
      "Note reminders & sync",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Synced notes, checklists, and pinned reminders"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      enableVibration(true)
      vibrationPattern = longArrayOf(0, 180, 100, 180)
      setSound(defaultSound, attrs)
    }
    nm.createNotificationChannel(ch)
  }

  private fun ensureMissedCallsChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (nm.getNotificationChannel(MISSED_CALLS_CHANNEL_ID) != null) return
    val defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    val ch = NotificationChannel(
      MISSED_CALLS_CHANNEL_ID,
      "Missed Calls",
      NotificationManager.IMPORTANCE_DEFAULT
    ).apply {
      description = "Missed voice and video calls"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      enableVibration(true)
      vibrationPattern = longArrayOf(0, 200, 120, 200)
      setSound(defaultSound, attrs)
    }
    nm.createNotificationChannel(ch)
  }

  fun showMissedCallNotification(context: Context, payload: Map<String, String>) {
    try {
      val appCtx = context.applicationContext
      if (isNotificationsMuted(appCtx)) return
      val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

      val disguiseMissedAsNotes = shouldDisguiseCallsAsNotes(appCtx) || shouldDisguiseMessagesAsNotes(appCtx)
      val openIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        val senderId = payload["senderId"]?.ifBlank { null } ?: payload["from"].orEmpty()
        if (senderId.isNotEmpty() && !disguiseMissedAsNotes) {
          putExtra(EXTRA_OPEN_CHAT_PEER_ID, senderId)
          putExtra("senderId", senderId)
        }
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

      if (disguiseMissedAsNotes) {
        ensureNotesUpdatesChannel(nm)
        val pendingOpen = PendingIntent.getActivity(appCtx, NOTES_MISSED_CALL_NOTIFICATION_ID, openIntent, flags)
        val body = nextNotesBody(appCtx, KEY_NOTES_MISSED_INDEX, NOTES_MISSED_CALL_BODIES, 2)
        val notif = NotificationCompat.Builder(appCtx, NOTES_UPDATES_CHANNEL_ID)
          .setSmallIcon(android.R.drawable.ic_menu_edit)
          .setLargeIcon(getOrCreateNotesIconBitmap())
          .setColor(0xFFF59E0B.toInt())
          .setContentTitle("Notes")
          .setContentText(body)
          .setAutoCancel(true)
          .setPriority(NotificationCompat.PRIORITY_HIGH)
          .setCategory(NotificationCompat.CATEGORY_REMINDER)
          .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
          .setDefaults(NotificationCompat.DEFAULT_ALL)
          .setContentIntent(pendingOpen)
          .build()
        nm.notify(NOTES_MISSED_CALL_NOTIFICATION_ID, notif)
        return
      }

      ensureMissedCallsChannel(nm)
      val callerName = payload["callerName"]?.ifBlank { null } ?: "Missed Call"
      val callType = payload["callType"].orEmpty()
      val body = if (callType == "voice" || callType == "audio") "Missed voice call" else "Missed video call"
      val seed = payload["roomName"]?.ifBlank { null } ?: payload["from"].orEmpty().ifBlank { "missed" }
      val notifId = 70_000 + ((seed.hashCode() and 0x7FFFFFFF) % 20_000)
      val pendingOpen = PendingIntent.getActivity(appCtx, notifId, openIntent, flags)
      val smallIcon = appCtx.applicationInfo.icon.takeIf { it != 0 }
        ?: android.R.drawable.stat_notify_missed_call
      val notif = NotificationCompat.Builder(appCtx, MISSED_CALLS_CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(callerName)
        .setContentText(body)
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_DEFAULT)
        .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setContentIntent(pendingOpen)
        .build()
      nm.notify(notifId, notif)
    } catch (_: Throwable) {
    }
  }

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

  fun detachReactContext(context: ReactApplicationContext) {
    if (reactContextRef === context) {
      reactContextRef = null
      eventListenerCounts.clear()
      totalListeners.set(0)
    }
  }

  fun attachMainActivity(activity: MainActivity?) {
    mainActivityRef = activity?.let { WeakReference(it) }
    if (activity != null && isCallActiveForPip) {
      setActivityKeepScreenOn(activity, activeCallType == "video")
    }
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

  fun waitForOngoingCallFgsReady(timeoutMs: Long, onReady: (Boolean) -> Unit) {
    CallForegroundService.whenOngoingForegroundReady(timeoutMs, onReady = onReady)
  }

  fun getCurrentNetworkTransport(context: Context): String {
    return try {
      val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        ?: return "unknown"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val net = cm.activeNetwork ?: return "none"
        val caps = cm.getNetworkCapabilities(net) ?: return "unknown"
        classifyTransport(caps)
      } else {
        "unknown"
      }
    } catch (_: Throwable) {
      "unknown"
    }
  }

  private fun classifyTransport(caps: NetworkCapabilities): String {
    return when {
      caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wifi"
      caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
      else -> "other"
    }
  }

  private fun emitNetworkChangedToJs(available: Boolean, transport: String, switched: Boolean) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putBoolean("available", available)
            putString("transport", transport)
            putBoolean("switched", switched)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeNetworkChanged", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun isReactContextActive(): Boolean {
    val ctx = reactContextRef ?: return false
    return ctx.hasActiveReactInstance()
  }

  fun setActivityShowWhenLocked(activity: Activity?, enabled: Boolean) {
    if (activity == null || activity.isFinishing || activity.isDestroyed) return
    isShowWhenLockedActive = enabled
    activity.runOnUiThread {
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
          activity.setShowWhenLocked(enabled)
          activity.setTurnScreenOn(enabled)
        }
        @Suppress("DEPRECATION")
        if (enabled) {
          activity.window.addFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
              WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
          )
        } else {
          activity.window.clearFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
              WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
          )
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun setActivityKeepScreenOn(activity: Activity?, keepOn: Boolean) {
    if (activity == null || activity.isFinishing || activity.isDestroyed) return
    activity.runOnUiThread {
      try {
        if (keepOn) {
          activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun updateActiveCallSystemMonitors(context: Context, active: Boolean) {
    val appCtx = context.applicationContext
    if (!active) {
      isLocalExternalHoldActive = false
      telecomHoldActive = false
      audioFocusLostHold = false
      audioModeCallHold = false
      silencedExternalHold = false
      isDeviceScreenOff = false
      val regCtx = registeredMonitorContext ?: appCtx
      registeredMonitorContext = null
      try {
        screenStateReceiver?.let { regCtx.unregisterReceiver(it) }
      } catch (_: Throwable) {
      }
      screenStateReceiver = null
      try {
        val am = regCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          (audioModeChangedListener as? AudioManager.OnModeChangedListener)?.let {
            am?.removeOnModeChangedListener(it)
          }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
          (audioRecordingCallback as? AudioManager.AudioRecordingCallback)?.let {
            am?.unregisterAudioRecordingCallback(it)
          }
        }
      } catch (_: Throwable) {
      }
      audioModeChangedListener = null
      audioRecordingCallback = null
      try {
        val cm = regCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        activeNetworkCallback?.let { cm?.unregisterNetworkCallback(it) }
      } catch (_: Throwable) {
      }
      activeNetworkCallback = null
      lastActiveNetworkHandle = -1L
      lastNetworkTransport = "unknown"
      return
    }

    if (registeredMonitorContext != null) return
    registeredMonitorContext = appCtx

    // 1. Detect screen lock/off immediately during video calls so camera turns off instantly
    try {
      val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
          when (intent?.action) {
            Intent.ACTION_SCREEN_OFF -> {
              isDeviceScreenOff = true
              NativeLiveKitEngine.setCameraAutoPaused(true)
              emitScreenStateToJs(true)
            }
            Intent.ACTION_USER_PRESENT, Intent.ACTION_SCREEN_ON -> {
              isDeviceScreenOff = false
              val km = appCtx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
              val stillLocked = km?.isKeyguardLocked == true
              if (!stillLocked || intent.action == Intent.ACTION_USER_PRESENT) {
                NativeLiveKitEngine.setCameraAutoPaused(false)
                emitScreenStateToJs(false)
              }
            }
          }
        }
      }
      val filter = IntentFilter().apply {
        addAction(Intent.ACTION_SCREEN_OFF)
        addAction(Intent.ACTION_SCREEN_ON)
        addAction(Intent.ACTION_USER_PRESENT)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        appCtx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        appCtx.registerReceiver(receiver, filter)
      }
      screenStateReceiver = receiver
    } catch (_: Throwable) {
    }

    // 2. Detect external SIM/GSM or other-app VoIP calls via Telecom + AudioFocus + AudioMode + latched mic silencing
    try {
      val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
      isDeviceScreenOff = pm != null && !pm.isInteractive

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val modeListener = AudioManager.OnModeChangedListener {
          syncExternalHoldState(appCtx)
        }
        audioModeChangedListener = modeListener
        am.addOnModeChangedListener(appCtx.mainExecutor, modeListener)
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        val recCb = object : AudioManager.AudioRecordingCallback() {
          override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>?) {
            syncExternalHoldState(appCtx)
          }
        }
        audioRecordingCallback = recCb
        am.registerAudioRecordingCallback(recCb, ringHandler)
      }
    } catch (_: Throwable) {
    }

    // 3. Proactive network-handoff monitor (Wi-Fi <-> 4G/5G): notifies JS in <20ms so CallEngine
    // triggers instant ICE restart & adapts video bitrate instead of waiting 8s for ICE timeouts!
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      try {
        val cm = appCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm != null) {
          val initialNet = cm.activeNetwork
          lastActiveNetworkHandle = initialNet?.networkHandle ?: -1L
          lastNetworkTransport = initialNet?.let { cm.getNetworkCapabilities(it)?.let(::classifyTransport) } ?: "unknown"

          val netCb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
              val handle = network.networkHandle
              val caps = cm.getNetworkCapabilities(network)
              val transport = caps?.let(::classifyTransport) ?: "unknown"
              val switched = lastActiveNetworkHandle != -1L && handle != lastActiveNetworkHandle
              lastActiveNetworkHandle = handle
              lastNetworkTransport = transport
              if (switched) {
                clearRegionalUrlCache(appCtx)
                NativeLiveKitEngine.onNetworkChanged(available = true, transport = transport, switched = true)
                emitNetworkChangedToJs(available = true, transport = transport, switched = true)
              }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
              val handle = network.networkHandle
              val transport = classifyTransport(networkCapabilities)
              val switched =
                (lastActiveNetworkHandle != -1L && handle != lastActiveNetworkHandle) ||
                  (lastNetworkTransport != "unknown" && transport != lastNetworkTransport)
              lastActiveNetworkHandle = handle
              lastNetworkTransport = transport
              if (switched) {
                clearRegionalUrlCache(appCtx)
                NativeLiveKitEngine.onNetworkChanged(available = true, transport = transport, switched = true)
                emitNetworkChangedToJs(available = true, transport = transport, switched = true)
              }
            }

            override fun onLost(network: Network) {
              if (network.networkHandle == lastActiveNetworkHandle) {
                lastActiveNetworkHandle = -1L
                lastNetworkTransport = "unknown"
                NativeLiveKitEngine.onNetworkChanged(available = false, transport = "none", switched = false)
                emitNetworkChangedToJs(available = false, transport = "none", switched = false)
              }
            }
          }
          activeNetworkCallback = netCb
          cm.registerDefaultNetworkCallback(netCb)
        }
      } catch (_: Throwable) {
      }
    }
  }

  /**
   * Called by [ChatterConnectionService.ChatterConnection.onHold]/[onUnhold] whenever Android
   * Telecom puts Chatter on hold for an incoming cellular SIM call or another VoIP call.
   */
  fun onTelecomHoldChanged(context: Context, roomName: String?, onHold: Boolean) {
    telecomHoldActive = onHold
    if (!onHold) {
      // Telecom explicitly resumed our call -> clear any latched secondary hold signals too
      audioFocusLostHold = false
      silencedExternalHold = false
    }
    syncExternalHoldState(context.applicationContext)
  }

  /**
   * Stamps the timestamp when Chatter's own [ChatterConnectionService] creates/activates a
   * Telecom connection so transient AudioFocus handoffs caused by our own Telecom registration
   * during in-app Accept are NEVER misinterpreted as an external call putting us on hold!
   */
  fun markSelfTelecomActivation() {
    lastSelfTelecomActivationAtMs = System.currentTimeMillis()
  }

  /**
   * Called by [NativeLiveKitEngine] (AudioSwitchHandler) and [CallAudioModule] whenever Android
   * AudioFocus is lost to another VoIP app (WhatsApp/Telegram/Discord) or cellular call, or regained.
   */
  @JvmStatic
  fun onAudioFocusChanged(context: Context, hasFocus: Boolean) {
    val now = System.currentTimeMillis()
    if (!hasFocus) {
      val callElapsedMs = if (callActiveStartedAtMs > 0L) now - callActiveStartedAtMs else 0L
      val sinceSelfTelecomMs = now - lastSelfTelecomActivationAtMs
      // Ignore self-inflicted transient AudioFocus bounces during the first 2.2s of call startup
      // or right after our own Telecom connection activates (e.g. answering in-app IncomingCallModal).
      if (callElapsedMs < 2200L || sinceSelfTelecomMs in 0L..1500L) {
        return
      }
    }
    audioFocusLostHold = !hasFocus
    if (hasFocus) {
      silencedExternalHold = false
    }
    syncExternalHoldState(context.applicationContext)
  }

  /**
   * Called when user returns to [ActiveCallActivity] (or taps "Resume" on the hold pill) after
   * finishing an external VoIP app that took permanent AUDIOFOCUS_LOSS without firing AUDIOFOCUS_GAIN.
   * Only resumes if Android Telecom and AudioManager confirm no cellular/Telecom call is still active.
   */
  fun tryResumeFromExternalHoldOnForeground(context: Context) {
    val appCtx = context.applicationContext
    if (!isLocalExternalHoldActive) return
    val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    val mode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Throwable) { AudioManager.MODE_NORMAL }
    val stillInSimCall =
      mode == AudioManager.MODE_IN_CALL ||
        mode == AudioManager.MODE_RINGTONE ||
        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          mode == AudioManager.MODE_CALL_SCREENING)
    val stillTelecomHolding = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      ChatterConnectionService.isTelecomHolding(NativeLiveKitEngine.getActiveRoomName())
    if (stillInSimCall || stillTelecomHolding) {
      return
    }
    telecomHoldActive = false
    audioFocusLostHold = false
    audioModeCallHold = false
    silencedExternalHold = false
    syncExternalHoldState(appCtx)
  }

  private fun syncExternalHoldState(context: Context) {
    val appCtx = context.applicationContext
    val isAnyCallActive = isCallActiveForPip || NativeLiveKitEngine.isCallActive()
    if (!isAnyCallActive) {
      if (isLocalExternalHoldActive) {
        isLocalExternalHoldActive = false
      }
      return
    }

    val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    val mode = try { am?.mode ?: AudioManager.MODE_NORMAL } catch (_: Throwable) { AudioManager.MODE_NORMAL }
    val nowMs = System.currentTimeMillis()
    val callElapsedMs = if (callActiveStartedAtMs > 0L) nowMs - callActiveStartedAtMs else 0L
    val sinceSelfTelecomMs = nowMs - lastSelfTelecomActivationAtMs
    val inOwnAnswerGrace = callElapsedMs < 2500L || sinceSelfTelecomMs in 0L..1500L
    // During the first ~2.5s of answering an incoming call, AudioManager.MODE_RINGTONE is still
    // Chatter's own ringtone winding down before AudioSwitch switches to MODE_IN_COMMUNICATION.
    // Only treat MODE_RINGTONE as an external cellular ring once our own call is past startup grace.
    audioModeCallHold =
      mode == AudioManager.MODE_IN_CALL ||
        (!inOwnAnswerGrace && mode == AudioManager.MODE_RINGTONE) ||
        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          mode == AudioManager.MODE_CALL_SCREENING)

    val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val screenOffNow = isDeviceScreenOff || (pm != null && !pm.isInteractive)

    // Only treat `isClientSilenced` as an external VoIP app when:
    //  1. Screen is ON and CallForegroundService holds MICROPHONE capability (NEVER confuse Android
    //     14–16 screen-off background mic silencing with another phone call!),
    //  2. Call has been running >= 1.8s (avoid initial AudioRecord startup transient),
    //  3. We are NOT already holding (once held, disabling Chatter's mic empties activeRecordingConfigurations;
    //     latch `silencedExternalHold` instead of oscillating hold off/on!).
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && am != null) {
      val callElapsedMs = if (callActiveStartedAtMs > 0L) System.currentTimeMillis() - callActiveStartedAtMs else 0L
      if (!isLocalExternalHoldActive && !screenOffNow && CallForegroundService.hasMicrophoneFgsCapability && callElapsedMs >= 1800L) {
        try {
          val configs: List<AudioRecordingConfiguration> = am.activeRecordingConfigurations
          if (configs.isNotEmpty() && configs.any { it.isClientSilenced }) {
            silencedExternalHold = true
          }
        } catch (_: Throwable) {
        }
      } else if (silencedExternalHold && !audioFocusLostHold && !audioModeCallHold && !telecomHoldActive) {
        // Release latched mic-silence hold only when another recording client is no longer active
        try {
          val configs: List<AudioRecordingConfiguration> = am.activeRecordingConfigurations
          if (configs.isEmpty()) {
            silencedExternalHold = false
          }
        } catch (_: Throwable) {
        }
      }
    }

    val shouldHold = telecomHoldActive || audioFocusLostHold || audioModeCallHold || silencedExternalHold
    if (shouldHold != isLocalExternalHoldActive) {
      isLocalExternalHoldActive = shouldHold
      NativeLiveKitEngine.setExternalCallHold(shouldHold)
      emitCallHoldToJs(shouldHold)
    }
  }

  fun getActiveIncomingCallPayload(roomName: String?): NativeCallActionPayload? {
    val cur = activeIncomingCallPayload ?: return null
    if (roomName.isNullOrBlank() || cur.callId == roomName.trim()) return cur
    return null
  }

  fun isRingingDifferentCall(callId: String?): Boolean {
    val clean = callId?.trim().orEmpty()
    val cur = activeIncomingCallId?.trim().orEmpty()
    return cur.isNotEmpty() && CallForegroundService.isIncomingMode && (clean.isEmpty() || cur != clean)
  }

  fun silenceIncomingRinging(context: Context) {
    stopIncomingAlerts()
  }

  fun declineIncomingCallFromTelecom(context: Context, roomName: String) {
    val payload = getActiveIncomingCallPayload(roomName)
    dismissIncomingCall(context, roomName, markCancelled = true)
    NativeLiveKitEngine.handleRemoteCancelled(context, roomName)
    if (payload != null && payload.callerId.isNotEmpty()) {
      sendNativeCallSignal(
        context = context.applicationContext,
        action = "decline",
        callerId = payload.callerId,
        callId = payload.callId,
        signalToken = payload.signalToken,
      )
      dispatchAction(payload.copy(action = "decline"))
    }
  }

  private fun emitCallHoldToJs(onHold: Boolean) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putBoolean("onHold", onHold)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeCallHold", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  private fun emitScreenStateToJs(screenOff: Boolean) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putBoolean("screenOff", screenOff)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeScreenState", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  /**
   * Starts/stops Wi-Fi<->4G network handoff, GSM/SIM call hold, and screen-off camera monitors
   * for Pure Native LiveKit calls (which do not mount JS ActiveCallView).
   */
  fun setNativeCallMonitorsActive(context: Context, active: Boolean) {
    val appCtx = context.applicationContext
    if (active) {
      if (callActiveStartedAtMs == 0L) {
        callActiveStartedAtMs = System.currentTimeMillis()
      }
      updateActiveCallSystemMonitors(appCtx, true)
    } else if (!isCallActiveForPip) {
      callActiveStartedAtMs = 0L
      updateActiveCallSystemMonitors(appCtx, false)
      val mainAct = mainActivityRef?.get()
      if (mainAct != null && isShowWhenLockedActive) {
        setActivityShowWhenLocked(mainAct, false)
      }
    }
  }

  @Volatile
  private var lastKnownLiveKitUrl: String = ""

  fun getLastKnownLiveKitUrl(context: Context? = null): String {
    val inMem = lastKnownLiveKitUrl.ifEmpty { resolvedRegionalUrls.keys.firstOrNull().orEmpty() }
    if (inMem.isNotEmpty()) return inMem
    val ctx = context ?: reactContextRef ?: return ""
    return try {
      val saved = prefs(ctx).getString(KEY_LAST_KNOWN_LK_URL, "").orEmpty().trim().trimEnd('/')
      if (saved.isNotEmpty()) {
        lastKnownLiveKitUrl = saved
      }
      saved
    } catch (_: Throwable) {
      ""
    }
  }

  fun updateCallPipState(
    active: Boolean,
    callType: String,
    isMicMuted: Boolean,
    isCameraOff: Boolean,
  ) {
    val normalizedType = if (callType == "voice" || callType == "audio") "voice" else "video"
    val wasActive = isCallActiveForPip
    isCallActiveForPip = active
    activeCallType = normalizedType
    activeCallIsMicMuted = isMicMuted
    activeCallIsCameraOff = isCameraOff
    if (active && !wasActive) {
      callActiveStartedAtMs = System.currentTimeMillis()
    } else if (!active) {
      callActiveStartedAtMs = 0L
      lastAcceptedCallId = null
    }

    val activity = mainActivityRef?.get()
    val monitorCtx: Context? = activity ?: reactContextRef
    if (monitorCtx != null) {
      updateActiveCallSystemMonitors(monitorCtx, active)
    }

    if (activity == null || activity.isFinishing || activity.isDestroyed) return

    // Keep screen awake automatically during video calls; allow normal screen timeout on voice calls.
    setActivityKeepScreenOn(activity, active && normalizedType == "video")
    // Clear lock-screen bypass as soon as the call ends so the phone stays locked behind keyguard.
    if (!active && isShowWhenLockedActive) {
      setActivityShowWhenLocked(activity, false)
    }

    activity.runOnUiThread {
      refreshMainActivityPipParamsInternal(activity)
      if ((!active || normalizedType == "voice") && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInPictureInPictureMode) {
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
    // Only VIDEO calls use Android System PiP; voice calls rely on the ongoing call notification!
    val allowSystemPip = isCallActiveForPip && activeCallType == "video"
    try {
      val params = buildPictureInPictureParams(
        context = activity,
        isVoice = false,
        isMicMuted = activeCallIsMicMuted,
        autoEnter = allowSystemPip,
      )
      activity.setPictureInPictureParams(params)
    } catch (_: Throwable) {
    }
  }

  fun onMainActivityUserLeaveHint(activity: Activity) {
    // Only video calls should enter system PiP (voice calls stay in background with ongoing notification)
    if (!isCallActiveForPip || activeCallType != "video") return
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (activity.isFinishing || activity.isDestroyed) return
    if (activity.isInPictureInPictureMode) return
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return

    // Notify JS immediately BEFORE enterPictureInPictureMode so ActiveCallView collapses to
    // pure edge-to-edge video (never showing chat list / whole app inside the PiP window!)
    isSystemPipActive = true
    emitPipModeChangedToJs(true)

    try {
      val params = buildPictureInPictureParams(
        context = activity,
        isVoice = false,
        isMicMuted = activeCallIsMicMuted,
        autoEnter = true,
      )
      activity.enterPictureInPictureMode(params)
    } catch (_: Throwable) {
      isSystemPipActive = false
      emitPipModeChangedToJs(false)
    }
  }

  fun enterSystemPipFromJs(): Boolean {
    val activity = mainActivityRef?.get() ?: return false
    if (!isCallActiveForPip || activeCallType != "video" || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    if (activity.isFinishing || activity.isDestroyed) return false
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
    activity.runOnUiThread {
      try {
        if (!activity.isInPictureInPictureMode) {
          isSystemPipActive = true
          emitPipModeChangedToJs(true)
          val params = buildPictureInPictureParams(
            context = activity,
            isVoice = false,
            isMicMuted = activeCallIsMicMuted,
            autoEnter = true,
          )
          activity.enterPictureInPictureMode(params)
        }
      } catch (_: Throwable) {
        isSystemPipActive = false
        emitPipModeChangedToJs(false)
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

  fun onJsListenerAdded(eventName: String = "onNativeCallAction") {
    totalListeners.incrementAndGet()
    eventListenerCounts.computeIfAbsent(eventName) { AtomicInteger(0) }.incrementAndGet()
  }

  fun onJsListenerRemoved(count: Int) {
    val nextTotal = totalListeners.updateAndGet { cur -> (cur - count).coerceAtLeast(0) }
    if (nextTotal == 0) {
      eventListenerCounts.clear()
    }
  }

  private fun isJsListenerReady(eventName: String = "onNativeCallAction"): Boolean {
    if (totalListeners.get() <= 0) return false
    val specific = eventListenerCounts[eventName]?.get() ?: 0
    return specific > 0 || totalListeners.get() > 0
  }

  fun markAcceptInitiated(callId: String? = null) {
    lastAcceptActionAtMs = System.currentTimeMillis()
    val clean = callId?.trim().orEmpty()
    if (clean.isNotEmpty()) {
      lastAcceptedCallId = clean
      recentlyCancelledCallIds.remove(clean)
    }
  }

  fun clearLastAcceptedCallId(callId: String? = null) {
    val clean = callId?.trim().orEmpty()
    if (clean.isEmpty() || lastAcceptedCallId == clean) {
      lastAcceptedCallId = null
    }
  }

  fun isRecentlyAcceptedCall(callId: String?): Boolean {
    val clean = callId?.trim().orEmpty()
    val now = System.currentTimeMillis()
    if (now - lastAcceptActionAtMs > 15_000L) return false
    if (clean.isEmpty()) return isCallActiveForPip || NativeLiveKitEngine.isCallActive()
    return clean == lastAcceptedCallId
  }

  fun shouldBypassInitialBiometricLock(): Boolean {
    if (NativeLiveKitEngine.isCallActive() || NativeLiveKitEngine.wasRecentlyInCall()) return true
    val now = System.currentTimeMillis()
    if (now - lastAcceptActionAtMs in 0..12_000L) return true
    return pendingActions.any { it.action == "accept" && now - it.timestampMs <= 75_000L }
  }

  fun stageAcceptedCall(payload: NativeCallActionPayload) {
    markAcceptInitiated(payload.callId)
    if (pendingPrewarmCall?.callId == payload.callId) {
      pendingPrewarmCall = null
    }
    val sig = "${payload.action}:${payload.callerId}:${payload.callId}"
    pendingActions.removeAll { "${it.action}:${it.callerId}:${it.callId}" == sig }
    pendingActions.add(payload)
  }

  fun stagePrewarmCall(payload: NativeCallActionPayload) {
    if (payload.callId.isBlank() || isCallCancelled(payload.callId)) return
    pendingPrewarmCall = payload
  }

  fun consumePendingPrewarmCall(): WritableMap? {
    val item = pendingPrewarmCall ?: return null
    pendingPrewarmCall = null
    val now = System.currentTimeMillis()
    if (now - item.timestampMs > 45_000L) return null
    if (isCallCancelled(item.callId) || isRecentlyAcceptedCall(item.callId)) return null
    return item.toWritableMap()
  }

  /**
   * Boots Hermes + loads the JS bundle in the background while an incoming call is still ringing
   * on a previously killed app process, so LiveKit pre-connect finishes BEFORE the user taps Accept.
   */
  fun warmUpReactHostForIncomingCall(context: Context) {
    if (isReactContextActive()) return
    val now = System.currentTimeMillis()
    if (now - reactHostWarmupRequestedAtMs < 8_000L) return
    reactHostWarmupRequestedAtMs = now
    val appCtx = context.applicationContext
    ringHandler.post {
      try {
        if (!isReactContextActive()) {
          (appCtx as? MainApplication)?.reactHost?.start()
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun cacheRegionalUrl(context: Context?, rawUrl: String, regionalWsUrl: String) {
    val key = rawUrl.trim().trimEnd('/')
    val value = regionalWsUrl.trim().trimEnd('/')
    if (key.isEmpty() || value.isEmpty()) return
    val ctx = context?.applicationContext ?: reactContextRef?.applicationContext
    val transport = if (ctx != null) getCurrentNetworkTransport(ctx) else "unknown"
    val now = System.currentTimeMillis()
    lastKnownLiveKitUrl = key
    resolvedRegionalUrls[key] = CachedRegionalEntry(url = value, cachedAtMs = now, transport = transport)
    if (ctx != null) {
      try {
        prefs(ctx).edit()
          .putString(KEY_LAST_KNOWN_LK_URL, key)
          .putString(KEY_REGIONAL_LK_RAW, key)
          .putString(KEY_REGIONAL_LK_URL, value)
          .putLong(KEY_REGIONAL_LK_TS, now)
          .putString(KEY_REGIONAL_LK_TRANSPORT, transport)
          .apply()
      } catch (_: Throwable) {
      }
    }
  }

  fun clearRegionalUrlCache(context: Context? = null) {
    resolvedRegionalUrls.clear()
    val ctx = context?.applicationContext ?: reactContextRef?.applicationContext ?: return
    try {
      prefs(ctx).edit()
        .remove(KEY_REGIONAL_LK_RAW)
        .remove(KEY_REGIONAL_LK_URL)
        .remove(KEY_REGIONAL_LK_TS)
        .remove(KEY_REGIONAL_LK_TRANSPORT)
        .apply()
    } catch (_: Throwable) {
    }
  }

  fun getCachedRegionalAgeMs(context: Context?, rawUrl: String?): Long {
    val key = rawUrl?.trim()?.trimEnd('/').orEmpty()
    if (key.isEmpty()) return Long.MAX_VALUE
    val now = System.currentTimeMillis()
    val mem = resolvedRegionalUrls[key]
    if (mem != null && mem.cachedAtMs > 0L) {
      return (now - mem.cachedAtMs).coerceAtLeast(0L)
    }
    val ctx = context?.applicationContext ?: reactContextRef?.applicationContext ?: return Long.MAX_VALUE
    return try {
      val p = prefs(ctx)
      val savedRaw = p.getString(KEY_REGIONAL_LK_RAW, "").orEmpty().trim().trimEnd('/')
      val savedTs = p.getLong(KEY_REGIONAL_LK_TS, 0L)
      if (savedRaw == key && savedTs > 0L) (now - savedTs).coerceAtLeast(0L) else Long.MAX_VALUE
    } catch (_: Throwable) {
      Long.MAX_VALUE
    }
  }

  fun getCachedRegionalUrl(rawUrl: String?): String = getCachedRegionalUrl(reactContextRef, rawUrl)

  fun getCachedRegionalUrl(context: Context?, rawUrl: String?): String {
    val key = rawUrl?.trim()?.trimEnd('/').orEmpty()
    if (key.isEmpty()) return ""
    val ctx = context?.applicationContext ?: reactContextRef?.applicationContext
    val curTransport = if (ctx != null) getCurrentNetworkTransport(ctx) else "unknown"
    val now = System.currentTimeMillis()

    val mem = resolvedRegionalUrls[key]
    if (mem != null) {
      val transportOk = curTransport == "unknown" || curTransport == "none" ||
        mem.transport == "unknown" || mem.transport == curTransport
      if (now - mem.cachedAtMs <= REGIONAL_URL_CACHE_TTL_MS && transportOk) {
        return mem.url
      }
      resolvedRegionalUrls.remove(key)
    }

    if (ctx == null) return ""
    return try {
      val p = prefs(ctx)
      val savedRaw = p.getString(KEY_REGIONAL_LK_RAW, "").orEmpty().trim().trimEnd('/')
      val savedUrl = p.getString(KEY_REGIONAL_LK_URL, "").orEmpty().trim().trimEnd('/')
      val savedTs = p.getLong(KEY_REGIONAL_LK_TS, 0L)
      val savedTransport = p.getString(KEY_REGIONAL_LK_TRANSPORT, "unknown").orEmpty()
      val transportOk = curTransport == "unknown" || curTransport == "none" ||
        savedTransport == "unknown" || savedTransport == curTransport
      if (savedRaw == key && savedUrl.isNotEmpty() && savedTs > 0L && now - savedTs <= REGIONAL_URL_CACHE_TTL_MS && transportOk) {
        resolvedRegionalUrls[key] = CachedRegionalEntry(url = savedUrl, cachedAtMs = savedTs, transport = savedTransport)
        savedUrl
      } else {
        ""
      }
    } catch (_: Throwable) {
      ""
    }
  }

  fun consumePendingCallActions(): WritableArray {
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
    onComplete: (() -> Unit)? = null,
  ) {
    if (callerId.isBlank()) {
      onComplete?.invoke()
      return
    }
    val sig = "$action:$callerId:$callId"
    val now = System.currentTimeMillis()
    val dedupeWindowMs = if (action == "hold" || action == "unhold") 400L else 4000L
    if (sig == lastSignalSignature && now - lastSignalAtMs < dedupeWindowMs) {
      onComplete?.invoke()
      return
    }
    lastSignalSignature = sig
    lastSignalAtMs = now
    val p = prefs(context)
    val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
      ?: DEFAULT_API_URL
    val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
    if (signalToken.isBlank() && authCookie.isBlank()) {
      onComplete?.invoke()
      return
    }

    val appCtx = context.applicationContext
    networkExecutor.execute {
      var conn: HttpURLConnection? = null
      try {
        conn = (URL("$apiUrl/livekit/signal").openConnection() as HttpURLConnection).apply {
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
        val statusCode = conn.responseCode
        if (statusCode in 200..299 && (action == "ringing" || action == "accept")) {
          val respText = try {
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
          } catch (_: Throwable) {
            ""
          }
          if (respText.isNotEmpty()) {
            val respJson = try {
              JSONObject(respText)
            } catch (_: Throwable) {
              null
            }
            if (respJson?.optBoolean("ended", false) == true) {
              dismissIncomingCall(appCtx, callId.ifBlank { null }, markCancelled = true)
              NativeLiveKitEngine.handleRemoteEnded(appCtx, callId.ifBlank { null })
              emitIncomingCallToJs(
                NativeCallActionPayload(
                  action = "call_ended",
                  callerId = callerId,
                  callerName = "",
                  callerAvatar = "",
                  callType = "video",
                  callId = callId,
                )
              )
            }
          }
        }
      } catch (_: Throwable) {
      } finally {
        try { conn?.disconnect() } catch (_: Throwable) {}
        onComplete?.invoke()
      }
    }
  }

  /**
   * Pre-warms LiveKit Cloud DNS, 4G radio RRC state, TLS 1.3 session cache, and regional edge routing
   * inside [NativeLiveKitEngine]'s shared OkHttpClient pool (even when the app process is killed/cold).
   */
  fun prewarmLiveKitEndpoint(livekitUrl: String, token: String) {
    prewarmLiveKitEndpoint(reactContextRef, livekitUrl, token, skipRegionRefreshIfCached = false)
  }

  fun prewarmLiveKitEndpoint(
    context: Context?,
    livekitUrl: String,
    token: String,
    skipRegionRefreshIfCached: Boolean = false,
  ) {
    val raw = livekitUrl.trim().trimEnd('/')
    if (raw.isEmpty()) return
    lastKnownLiveKitUrl = raw
    val ctx = context?.applicationContext ?: reactContextRef?.applicationContext
    if (ctx != null) {
      try {
        prefs(ctx).edit().putString(KEY_LAST_KNOWN_LK_URL, raw).apply()
      } catch (_: Throwable) {
      }
    }
    NativeLiveKitEngine.warmUpEndpoint(ctx, raw, token, skipRegionRefreshIfCached = skipRegionRefreshIfCached)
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

  fun buildIncomingCallNotification(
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
    useCallStyle: Boolean = true,
    silent: Boolean = false,
  ): Notification {
    val resolvedType = if (callType == "audio" || callType == "voice") "voice" else "video"
    val resolvedName = callerName.ifBlank { "Incoming Caller" }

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

    val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
    val fullScreenPi = PendingIntent.getActivity(context, 9901, fullScreenIntent, piFlags)

    val acceptIntent = Intent(context, ActiveCallActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_ACTIVITY_NO_ANIMATION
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

    val subtitle = if (resolvedType == "voice") "Incoming Chatter voice call" else "Incoming Chatter video call"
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
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(fullScreenPi)

    // When `silent == true`, IncomingCallActivity was already launched directly on the lock screen;
    // avoid also firing a duplicate FullScreenIntent into IncomingCallActivity.onNewIntent().
    if (isFullScreenCallsEnabled(context) && !silent) {
      builder.setFullScreenIntent(fullScreenPi, true)
    }

    if (silent) {
      builder.setSilent(true).setOnlyAlertOnce(true)
    } else {
      val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
      if (ringtoneUri != null) {
        builder.setSound(ringtoneUri)
      }
      builder.setVibrate(longArrayOf(0, 600, 400, 600))
    }

    if (useCallStyle) {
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
    } else {
      builder
        .addAction(0, "Decline", declinePi)
        .addAction(0, "Accept", acceptPi)
    }

    return builder.build().apply {
      if (!silent) {
        flags = flags or Notification.FLAG_INSISTENT
      }
    }
  }

  fun markCallCancelled(callId: String?) {
    val clean = callId?.trim().orEmpty()
    if (clean.isEmpty()) return
    val now = System.currentTimeMillis()
    recentlyCancelledCallIds[clean] = now
    if (recentlyCancelledCallIds.size > 40) {
      val cutoff = now - 90_000L
      val it = recentlyCancelledCallIds.entries.iterator()
      while (it.hasNext()) {
        if (it.next().value < cutoff) it.remove()
      }
    }
  }

  fun isCallCancelled(callId: String?): Boolean {
    val clean = callId?.trim().orEmpty()
    if (clean.isEmpty()) return false
    val ts = recentlyCancelledCallIds[clean] ?: return false
    if (System.currentTimeMillis() - ts > 90_000L) {
      recentlyCancelledCallIds.remove(clean)
      return false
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
    if (isCallCancelled(resolvedCallId) || isCallCancelled(callId)) return

    // NEVER let a second incoming call overwrite an active call's FGS or arm a 55s timeout!
    val activeRoom = NativeLiveKitEngine.getActiveRoomName()
    if (
      (NativeLiveKitEngine.isCallActive() && activeRoom != resolvedCallId) ||
      (isCallActiveForPip && activeIncomingCallId != resolvedCallId) ||
      isRingingDifferentCall(resolvedCallId)
    ) {
      sendNativeCallSignal(
        context = context.applicationContext,
        action = "busy",
        callerId = callerId,
        callId = resolvedCallId,
        signalToken = signalToken,
      )
      return
    }

    val now = System.currentTimeMillis()

    if (resolvedCallId == lastShownCallId && now - lastShownAtMs < 15_000L) {
      return
    }
    lastShownCallId = resolvedCallId
    lastShownAtMs = now
    activeIncomingCallId = resolvedCallId
    activeIncomingCallPayload = NativeCallActionPayload(
      action = "ring",
      callerId = callerId,
      callerName = resolvedName,
      callerAvatar = callerAvatar,
      callType = resolvedType,
      callId = resolvedCallId,
      token = token,
      livekitUrl = livekitUrl,
      sentAtMs = sentAtMs,
      callerScreenshotPrivacy = callerScreenshotPrivacy,
      signalToken = signalToken,
    )

    val appCtx = context.applicationContext
    val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    if (shouldDisguiseCallsAsNotes(appCtx)) {
      ensureNotesUpdatesChannel(nm)
      val openIntent = Intent(appCtx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
      }
      val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
      val pendingOpen = PendingIntent.getActivity(appCtx, NOTES_CALL_NOTIFICATION_ID, openIntent, piFlags)
      val body = nextNotesBody(appCtx, KEY_NOTES_CALL_INDEX, NOTES_CALL_BODIES, 3)
      val notif = NotificationCompat.Builder(appCtx, NOTES_UPDATES_CHANNEL_ID)
        .setSmallIcon(android.R.drawable.ic_menu_edit)
        .setLargeIcon(getOrCreateNotesIconBitmap())
        .setColor(0xFFF59E0B.toInt())
        .setContentTitle("Notes")
        .setContentText(body)
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(NotificationCompat.CATEGORY_REMINDER)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setDefaults(NotificationCompat.DEFAULT_ALL)
        .setContentIntent(pendingOpen)
        .build()
      nm.notify(NOTES_CALL_NOTIFICATION_ID, notif)
      return
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.registerIncomingCall(
        context = appCtx,
        roomName = resolvedCallId,
        peerName = resolvedName,
        isVideo = resolvedType == "video",
      )
    }
    ensureIncomingCallChannel(nm)

    val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val km = appCtx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
    val isLockedOrScreenOff = (pm != null && !pm.isInteractive) || (km != null && km.isKeyguardLocked)
    val fullScreenEnabled = isFullScreenCallsEnabled(appCtx)

    // Only wake screen & pop lockscreen IncomingCallActivity when the phone is actually locked/off.
    // When unlocked (in recents or another app), Android's built-in CallStyle heads-up incoming call
    // banner appears cleanly at the top of the screen just like WhatsApp!
    var launchedLockScreenDirectly = false
    if (fullScreenEnabled && isLockedOrScreenOff) {
      wakeScreenBrieflyIfNeeded(appCtx)
      val canDirectLaunch = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(appCtx)
      if (canDirectLaunch) {
        try {
          val fullScreenIntent = Intent(appCtx, IncomingCallActivity::class.java).apply {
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
          appCtx.startActivity(fullScreenIntent)
          launchedLockScreenDirectly = true
        } catch (_: Throwable) {
        }
        if (launchedLockScreenDirectly) {
          startIncomingAlerts(appCtx)
        }
      }
    }

    // Host the native Android built-in CallStyle.forIncomingCall inside CallForegroundService
    // (foregroundServiceType=phoneCall) so Android 12/13/14/15 NEVER throws IllegalArgumentException
    // even when killed and even without USE_FULL_SCREEN_INTENT permission!
    val startedFgs = CallForegroundService.startIncomingCall(
      context = appCtx,
      callerId = callerId,
      callerName = resolvedName,
      callerAvatar = callerAvatar,
      callType = resolvedType,
      callId = callId,
      token = token,
      livekitUrl = livekitUrl,
      sentAtMs = sentAtMs,
      callerScreenshotPrivacy = callerScreenshotPrivacy,
      signalToken = signalToken,
      silentIncoming = launchedLockScreenDirectly,
    )

    if (!startedFgs) {
      // Safe direct NotificationManager fallback if OEM battery saver blocked startForegroundService
      var posted = false
      val canUseFullScreenOnApi34 =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || nm.canUseFullScreenIntent()
      if (canUseFullScreenOnApi34) {
        try {
          val callStyleNotif = buildIncomingCallNotification(
            context = appCtx,
            callerId = callerId,
            callerName = resolvedName,
            callerAvatar = callerAvatar,
            callType = resolvedType,
            callId = callId,
            token = token,
            livekitUrl = livekitUrl,
            sentAtMs = sentAtMs,
            callerScreenshotPrivacy = callerScreenshotPrivacy,
            signalToken = signalToken,
            useCallStyle = true,
            silent = launchedLockScreenDirectly,
          )
          nm.notify(CALL_NOTIFICATION_ID, callStyleNotif)
          posted = true
        } catch (_: Throwable) {
        }
      }
      if (!posted) {
        try {
          val standardNotif = buildIncomingCallNotification(
            context = appCtx,
            callerId = callerId,
            callerName = resolvedName,
            callerAvatar = callerAvatar,
            callType = resolvedType,
            callId = callId,
            token = token,
            livekitUrl = livekitUrl,
            sentAtMs = sentAtMs,
            callerScreenshotPrivacy = callerScreenshotPrivacy,
            signalToken = signalToken,
            useCallStyle = false,
            silent = launchedLockScreenDirectly,
          )
          nm.notify(CALL_NOTIFICATION_ID, standardNotif)
        } catch (_: Throwable) {
        }
      }
    }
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

  fun cancelNotificationOnly(
    context: Context,
    callId: String? = null,
    stopIncomingFgs: Boolean = true,
  ) {
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    activeIncomingCallId = null
    if (callId.isNullOrBlank() || callId == lastShownCallId) {
      lastShownCallId = null
    }
    stopIncomingAlerts()
    if (stopIncomingFgs) {
      CallForegroundService.stopIncomingIfRinging(context)
    }
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.cancel(CALL_NOTIFICATION_ID)
      nm.cancel(NOTES_CALL_NOTIFICATION_ID)
    } catch (_: Throwable) {
    }
  }

  /**
   * Immediately promotes the incoming call FGS into an active ongoing MICROPHONE/CAMERA call FGS
   * at Accept tap-time (t=0ms) so Android 14/15 audio capture is already authorized before JS mounts.
   */
  fun promoteIncomingToActiveFgs(
    context: Context,
    callerName: String,
    callType: String,
    callId: String? = null,
  ) {
    if (callId.isNullOrBlank() || pendingPrewarmCall?.callId == callId) {
      pendingPrewarmCall = null
    }
    if (callId.isNullOrBlank() || activeIncomingCallPayload?.callId == callId) {
      activeIncomingCallPayload = null
    }
    cancelNotificationOnly(context, callId, stopIncomingFgs = false)
    val normalizedType = if (callType == "audio" || callType == "voice") "voice" else "video"
    startCallForegroundService(
      context = context.applicationContext,
      callerName = callerName.ifBlank { "Chatter Call" },
      callType = normalizedType,
      callStatus = "connecting",
      isMicMuted = false,
      hasCamera = normalizedType == "video",
      connectedAtMs = 0L,
    )
  }

  fun dismissIncomingActivityOnly() {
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

  fun emitNativeCallStateToJs(snapshot: NativeCallSnapshot) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putBoolean("active", snapshot.active)
            putString("roomName", snapshot.roomName)
            putString("peerId", snapshot.peerId)
            putString("peerName", snapshot.peerName)
            putString("peerAvatar", snapshot.peerAvatar)
            putString("callType", snapshot.callType)
            putBoolean("isCaller", snapshot.isCaller)
            putBoolean("callAccepted", snapshot.callAccepted)
            putString("status", snapshot.status)
            putDouble("connectedAtMs", snapshot.connectedAtMs.toDouble())
            putBoolean("isMicMuted", snapshot.isMicMuted)
            putBoolean("isCameraOff", snapshot.isCameraOff)
            putBoolean("isSpeakerOn", snapshot.isSpeakerOn)
            putBoolean("localOnHold", snapshot.isOnExternalHold)
            putBoolean("remoteOnHold", snapshot.remoteOnHold)
            putString("lastEndReason", snapshot.lastEndReason)
            putString("lastEndedRoomName", snapshot.lastEndedRoomName)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeCallStateChanged", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun emitNativeCallEndedToJs(
    roomName: String,
    peerId: String,
    notifyRemote: Boolean,
    reason: String,
  ) {
    val ctx = reactContextRef ?: return
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnUiQueueThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val map = Arguments.createMap().apply {
            putString("roomName", roomName)
            putString("peerId", peerId)
            putBoolean("notifyRemote", notifyRemote)
            putString("reason", reason)
          }
          ctx
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onNativeCallEnded", map)
        }
      } catch (_: Throwable) {
      }
    }
  }

  fun dismissIncomingCall(context: Context, callId: String? = null, markCancelled: Boolean = false) {
    if (markCancelled && !callId.isNullOrBlank()) {
      // Never wipe a call that this exact device just accepted!
      if (!isRecentlyAcceptedCall(callId)) {
        markCallCancelled(callId)
        pendingActions.removeAll { it.callId == callId }
        if (pendingPrewarmCall?.callId == callId) {
          pendingPrewarmCall = null
        }
      }
    }
    val activeId = activeIncomingCallId
    if (!callId.isNullOrBlank() && !activeId.isNullOrBlank() && callId != activeId) {
      return
    }
    if (callId.isNullOrBlank() || activeIncomingCallPayload?.callId == callId) {
      activeIncomingCallPayload = null
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !NativeLiveKitEngine.isCallActiveForRoom(callId)) {
      ChatterConnectionService.endCall(callId ?: activeId, DisconnectCause.CANCELED)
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
    if (action.isEmpty()) {
      val openPeerId = (
        intent.getStringExtra(EXTRA_OPEN_CHAT_PEER_ID)?.trim().orEmpty()
          .ifEmpty { intent.getStringExtra("senderId")?.trim().orEmpty() }
      )
      if (openPeerId.isNotEmpty()) {
        intent.removeExtra(EXTRA_OPEN_CHAT_PEER_ID)
        intent.removeExtra("senderId")
        clearChatNotifications(context, openPeerId)
        dispatchOpenChat(openPeerId)
      }
      return
    }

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
    val alreadyCancelled = action == "accept" && isCallCancelled(callId) && !isRecentlyAcceptedCall(callId)
    if (alreadyCancelled) {
      dismissIncomingCall(context, callId.ifEmpty { null })
      return
    }

    if (action == "accept") {
      dismissIncomingActivityOnly()
      NativeLiveKitEngine.acceptIncomingCall(
        context.applicationContext,
        NativeCallActionPayload(
          action = "accept",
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
      return
    } else {
      dismissIncomingCall(context, callId.ifEmpty { null })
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

  fun downloadVoiceInBackground(context: Context, payload: Map<String, String>) {
    networkExecutor.execute {
      downloadVoiceInBackgroundSync(context, payload)
    }
  }

  /**
   * Synchronous bounded voice download intended to run inside FCM's worker thread while the
   * PARTIAL_WAKE_LOCK is held: writes atomically to `.tmp` then renames to `.m4a` BEFORE
   * ACKing the backend so MongoDB never deletes audio before the local file is durable.
   */
  fun downloadVoiceInBackgroundSync(context: Context, payload: Map<String, String>) {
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

    var conn: HttpURLConnection? = null
    var ackConn: HttpURLConnection? = null
    try {
      val p = prefs(appCtx)
      val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
        ?: DEFAULT_API_URL
      val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
      if (authCookie.isBlank()) return

      val downloadUrl = "$apiUrl/messages/voice/${Uri.encode(messageId)}"
      conn = (URL(downloadUrl).openConnection() as HttpURLConnection).apply {
        requestMethod = "GET"
        connectTimeout = 6_000
        readTimeout = 10_000
        setRequestProperty("Cookie", authCookie)
      }

      val code = conn.responseCode
      if (code !in 200..299) return

      val audioBytes = conn.inputStream.use { it.readBytes() }
      if (audioBytes.isEmpty()) return

      val voiceDir = File(appCtx.filesDir, "chatter_voice")
      if (!voiceDir.exists()) voiceDir.mkdirs()
      val safeId = sanitizeVoiceFileId(messageId)
      val destFile = File(voiceDir, "$safeId.m4a")
      val tmpFile = File(voiceDir, "$safeId.m4a.tmp")
      FileOutputStream(tmpFile).use { out ->
        out.write(audioBytes)
        out.flush()
      }
      if (!tmpFile.renameTo(destFile)) {
        tmpFile.copyTo(destFile, overwrite = true)
        tmpFile.delete()
      }
      val localUri = Uri.fromFile(destFile).toString()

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

      // ACK backend only AFTER atomic file + metadata commit
      try {
        val ackUrl = "$apiUrl/messages/voice/${Uri.encode(messageId)}/ack"
        ackConn = (URL(ackUrl).openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 5_000
          readTimeout = 5_000
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
          setRequestProperty("Cookie", authCookie)
        }
        OutputStreamWriter(ackConn.outputStream, Charsets.UTF_8).use { it.write("{}") }
        ackConn.responseCode
      } catch (_: Throwable) {
      }

      val ctx = reactContextRef
      if (ctx != null && ctx.hasActiveReactInstance()) {
        ctx.runOnUiQueueThread {
          try {
            if (ctx.hasActiveReactInstance()) {
              ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("onBackgroundVoiceDownloaded", jsonToVoiceWritableMap(entry))
            }
          } catch (_: Throwable) {
          }
        }
      }

      if (!isMainActivityInForeground() && !isNotificationsMuted(appCtx)) {
        showVoiceMessageNotification(appCtx, messageId, senderId, senderName, durationMs)
      }
    } catch (_: Throwable) {
    } finally {
      try { conn?.disconnect() } catch (_: Throwable) {}
      try { ackConn?.disconnect() } catch (_: Throwable) {}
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
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

      if (shouldDisguiseMessagesAsNotes(context)) {
        ensureNotesUpdatesChannel(nm)
        val openIntent = Intent(context, MainActivity::class.java).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val notifId = chatNotificationIdForPeer(senderId)
        val pendingOpen = PendingIntent.getActivity(context, notifId, openIntent, flags)
        val body = nextNotesBody(context, KEY_NOTES_MSG_INDEX, NOTES_MESSAGE_BODIES, 5)
        val notif = NotificationCompat.Builder(context, NOTES_UPDATES_CHANNEL_ID)
          .setSmallIcon(android.R.drawable.ic_menu_edit)
          .setLargeIcon(getOrCreateNotesIconBitmap())
          .setColor(0xFFF59E0B.toInt())
          .setContentTitle("Notes")
          .setContentText(body)
          .setAutoCancel(true)
          .setPriority(NotificationCompat.PRIORITY_HIGH)
          .setCategory(NotificationCompat.CATEGORY_REMINDER)
          .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
          .setDefaults(NotificationCompat.DEFAULT_ALL)
          .setContentIntent(pendingOpen)
          .build()
        nm.notify(notifId, notif)
        return
      }

      ensureChatMessagesChannel(nm)

      val notifId = chatNotificationIdForPeer(senderId)
      val openIntent = Intent(context, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        putExtra(EXTRA_OPEN_CHAT_PEER_ID, senderId)
        putExtra("senderId", senderId)
        putExtra("messageId", messageId)
      }
      val pendingOpen = PendingIntent.getActivity(context, notifId, openIntent, flags)

      val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
        ?: android.R.drawable.stat_notify_chat
      val durLabel = formatVoiceDurationLabel(durationMs)
      val notif = NotificationCompat.Builder(context, CHAT_MESSAGES_CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(senderName)
        .setContentText("Voice message ($durLabel)")
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setContentIntent(pendingOpen)
        .build()

      nm.notify(notifId, notif)
    } catch (_: Throwable) {
    }
  }

  private fun chatNotificationIdForPeer(peerId: String): Int =
    10_000 + ((peerId.hashCode() and 0x7FFFFFFF) % 50_000)

  private fun ensureChatMessagesChannel(nm: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val existing = nm.getNotificationChannel(CHAT_MESSAGES_CHANNEL_ID)
    if (existing != null) return

    val defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()

    val channel = NotificationChannel(
      CHAT_MESSAGES_CHANNEL_ID,
      "Messages",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Incoming chat messages"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      enableVibration(true)
      vibrationPattern = longArrayOf(0, 220, 120, 220)
      setSound(defaultSound, attrs)
    }
    nm.createNotificationChannel(channel)
  }

  private fun dispatchOpenChat(peerId: String) {
    if (peerId.isBlank()) return
    val ctx = reactContextRef
    if (ctx != null && ctx.hasActiveReactInstance()) {
      pendingOpenChatPeerId = null
      ctx.runOnUiQueueThread {
        try {
          if (ctx.hasActiveReactInstance()) {
            val map = Arguments.createMap().apply {
              putString("peerId", peerId)
            }
            ctx
              .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
              .emit("onOpenChatFromNotification", map)
          } else {
            pendingOpenChatPeerId = peerId
          }
        } catch (_: Throwable) {
          pendingOpenChatPeerId = peerId
        }
      }
    } else {
      pendingOpenChatPeerId = peerId
    }
  }

  fun consumePendingOpenChatPeerId(): String {
    val value = pendingOpenChatPeerId.orEmpty()
    pendingOpenChatPeerId = null
    return value
  }

  fun handleBackgroundMessage(context: Context, payload: Map<String, String>) {
    handleBackgroundMessageInternal(context, payload, runNetworkSync = false)
  }

  fun handleBackgroundMessageSync(context: Context, payload: Map<String, String>) {
    handleBackgroundMessageInternal(context, payload, runNetworkSync = true)
  }

  private fun handleBackgroundMessageInternal(
    context: Context,
    payload: Map<String, String>,
    runNetworkSync: Boolean,
  ) {
    val appCtx = context.applicationContext
    val messageId = payload["messageId"].orEmpty().trim()
    val senderId = payload["senderId"].orEmpty().trim()
    if (messageId.isEmpty() || senderId.isEmpty()) return

    val senderName = payload["senderName"].orEmpty().ifBlank { "New message" }
    val senderAvatar = payload["senderAvatar"].orEmpty()
    val text = payload["text"].orEmpty()
    val image = payload["image"].orEmpty()
    val hasImage = payload["hasImage"] == "true" || image.isNotEmpty()
    val isSticker = payload["isSticker"] == "true"
    val truncated = payload["truncated"] == "true"
    val seq = payload["seq"]?.toLongOrNull() ?: 0L
    val createdAt = payload["createdAt"].orEmpty().ifBlank { toIsoUtc(System.currentTimeMillis()) }
    val expiresAt = payload["expiresAt"].orEmpty()
    val replyTo = payload["replyTo"].orEmpty()
    val previewBody = payload["previewBody"].orEmpty().ifBlank {
      when {
        isSticker -> "Sent you a sticker"
        hasImage -> if (text.isNotBlank()) "Photo: ${text.take(90)}" else "Sent you a photo"
        text.isNotBlank() -> text.take(120)
        else -> "Sent a message"
      }
    }

    val entry = JSONObject().apply {
      put("messageId", messageId)
      put("senderId", senderId)
      put("senderName", senderName)
      put("senderAvatar", senderAvatar)
      put("text", text)
      put("image", image)
      put("hasImage", hasImage)
      put("isSticker", isSticker)
      put("truncated", truncated)
      put("seq", seq)
      put("createdAt", createdAt)
      if (expiresAt.isNotEmpty()) put("expiresAt", expiresAt)
      if (replyTo.isNotEmpty()) put("replyTo", replyTo)
    }

    if (!isSticker) {
      appendPendingBackgroundMessage(appCtx, entry)
    }

    val ctx = reactContextRef
    if (!isSticker && ctx != null && ctx.hasActiveReactInstance()) {
      ctx.runOnUiQueueThread {
        try {
          if (ctx.hasActiveReactInstance()) {
            ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
              .emit("onBackgroundMessageReceived", jsonToMessageWritableMap(entry))
          }
        } catch (_: Throwable) {
        }
      }
    }

    if (!isMainActivityInForeground() && !isNotificationsMuted(appCtx)) {
      showChatMessageNotification(
        context = appCtx,
        senderId = senderId,
        senderName = senderName,
        previewText = previewBody,
        timestampMs = System.currentTimeMillis(),
      )
    }

    if (!isSticker) {
      val networkWork = Runnable {
        var conn: HttpURLConnection? = null
        var msgConn: HttpURLConnection? = null
        try {
          val p = prefs(appCtx)
          val apiUrl = p.getString(KEY_SERVER_API_URL, DEFAULT_API_URL)?.ifBlank { DEFAULT_API_URL }
            ?: DEFAULT_API_URL
          val authCookie = p.getString(KEY_AUTH_COOKIE, "").orEmpty()
          if (authCookie.isBlank()) return@Runnable

          val ackUrl = "$apiUrl/messages/ack-delivered"
          conn = (URL(ackUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 5_000
            readTimeout = 5_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Cookie", authCookie)
          }
          val body = JSONObject().apply {
            put("senderId", senderId)
            put("messageIds", JSONArray().put(messageId))
          }.toString()
          OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body) }
          conn.responseCode

          if (truncated) {
            val msgUrl = "$apiUrl/messages/${Uri.encode(senderId)}?limit=8&syncMeta=1"
            msgConn = (URL(msgUrl).openConnection() as HttpURLConnection).apply {
              requestMethod = "GET"
              connectTimeout = 5_000
              readTimeout = 6_000
              setRequestProperty("Cookie", authCookie)
            }
            if (msgConn.responseCode in 200..299) {
              val respText = msgConn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
              val respJson = JSONObject(respText)
              val msgs = respJson.optJSONArray("messages")
              if (msgs != null) {
                for (i in 0 until msgs.length()) {
                  val item = msgs.optJSONObject(i) ?: continue
                  if (item.optString("_id") == messageId) {
                    val fullText = item.optString("text", "")
                    if (fullText.isNotEmpty()) {
                      entry.put("text", fullText)
                      entry.put("truncated", false)
                      appendPendingBackgroundMessage(appCtx, entry)
                      val liveCtx = reactContextRef
                      if (liveCtx != null && liveCtx.hasActiveReactInstance()) {
                        liveCtx.runOnUiQueueThread {
                          try {
                            if (liveCtx.hasActiveReactInstance()) {
                              liveCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                                .emit("onBackgroundMessageReceived", jsonToMessageWritableMap(entry))
                            }
                          } catch (_: Throwable) {
                          }
                        }
                      }
                    }
                    break
                  }
                }
              }
            }
          }
        } catch (_: Throwable) {
        } finally {
          try { conn?.disconnect() } catch (_: Throwable) {}
          try { msgConn?.disconnect() } catch (_: Throwable) {}
        }
      }
      if (runNetworkSync) {
        networkWork.run()
      } else {
        networkExecutor.execute(networkWork)
      }
    }
  }

  private fun appendPendingBackgroundMessage(context: Context, entry: JSONObject) {
    synchronized(this) {
      try {
        val p = prefs(context)
        val existingRaw = p.getString(KEY_PENDING_BG_MESSAGES, "[]").orEmpty()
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
        val trimmed = JSONArray()
        val start = (filtered.length() - 200).coerceAtLeast(0)
        for (i in start until filtered.length()) {
          trimmed.put(filtered.get(i))
        }
        p.edit().putString(KEY_PENDING_BG_MESSAGES, trimmed.toString()).commit()
      } catch (_: Throwable) {
      }
    }
  }

  private fun jsonToMessageWritableMap(obj: JSONObject): WritableMap {
    val map = Arguments.createMap()
    map.putString("messageId", obj.optString("messageId"))
    map.putString("senderId", obj.optString("senderId"))
    map.putString("senderName", obj.optString("senderName"))
    map.putString("senderAvatar", obj.optString("senderAvatar"))
    map.putString("text", obj.optString("text"))
    map.putString("image", obj.optString("image"))
    map.putBoolean("hasImage", obj.optBoolean("hasImage", false))
    map.putBoolean("isSticker", obj.optBoolean("isSticker", false))
    map.putBoolean("truncated", obj.optBoolean("truncated", false))
    map.putDouble("seq", obj.optLong("seq", 0L).toDouble())
    map.putString("createdAt", obj.optString("createdAt"))
    map.putString("expiresAt", obj.optString("expiresAt"))
    map.putString("replyTo", obj.optString("replyTo"))
    return map
  }

  fun consumePendingBackgroundMessages(context: Context): WritableArray {
    val out = Arguments.createArray()
    synchronized(this) {
      try {
        val p = prefs(context)
        val raw = p.getString(KEY_PENDING_BG_MESSAGES, "").orEmpty()
        if (raw.isBlank()) return out
        p.edit().remove(KEY_PENDING_BG_MESSAGES).apply()
        val arr = JSONArray(raw)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          out.pushMap(jsonToMessageWritableMap(obj))
        }
      } catch (_: Throwable) {
      }
    }
    return out
  }

  private fun showChatMessageNotification(
    context: Context,
    senderId: String,
    senderName: String,
    previewText: String,
    timestampMs: Long,
  ) {
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
      val notifId = chatNotificationIdForPeer(senderId)

      if (shouldDisguiseMessagesAsNotes(context)) {
        ensureNotesUpdatesChannel(nm)
        val openIntent = Intent(context, MainActivity::class.java).apply {
          addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or
              Intent.FLAG_ACTIVITY_SINGLE_TOP or
              Intent.FLAG_ACTIVITY_CLEAR_TOP
          )
        }
        val pendingOpen = PendingIntent.getActivity(context, notifId, openIntent, piFlags)
        val variedBody = nextNotesBody(context, KEY_NOTES_MSG_INDEX, NOTES_MESSAGE_BODIES, 5)
        val notif = NotificationCompat.Builder(context, NOTES_UPDATES_CHANNEL_ID)
          .setSmallIcon(android.R.drawable.ic_menu_edit)
          .setLargeIcon(getOrCreateNotesIconBitmap())
          .setColor(0xFFF59E0B.toInt())
          .setContentTitle("Notes")
          .setContentText(variedBody)
          .setAutoCancel(true)
          .setPriority(NotificationCompat.PRIORITY_HIGH)
          .setCategory(NotificationCompat.CATEGORY_REMINDER)
          .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
          .setDefaults(NotificationCompat.DEFAULT_ALL)
          .setContentIntent(pendingOpen)
          .build()
        nm.notify(notifId, notif)
        return
      }

      ensureChatMessagesChannel(nm)

      val histKey = KEY_NOTIF_HISTORY_PREFIX + senderId
      val p = prefs(context)
      val historyArr = synchronized(this) {
        val existingRaw = p.getString(histKey, "[]").orEmpty()
        val arr = try {
          JSONArray(existingRaw)
        } catch (_: Throwable) {
          JSONArray()
        }
        arr.put(
          JSONObject().apply {
            put("text", previewText)
            put("ts", timestampMs)
          }
        )
        val trimmed = JSONArray()
        val start = (arr.length() - 6).coerceAtLeast(0)
        for (i in start until arr.length()) {
          trimmed.put(arr.get(i))
        }
        p.edit().putString(histKey, trimmed.toString()).apply()
        trimmed
      }

      val openIntent = Intent(context, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_OPEN_CHAT_PEER_ID, senderId)
        putExtra("senderId", senderId)
      }
      val pendingOpen = PendingIntent.getActivity(context, notifId, openIntent, piFlags)

      val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
        ?: android.R.drawable.stat_notify_chat

      val mePerson = Person.Builder().setName("Me").build()
      val senderPerson = Person.Builder()
        .setKey(senderId)
        .setName(senderName)
        .setImportant(true)
        .build()

      val style = NotificationCompat.MessagingStyle(mePerson)
      for (i in 0 until historyArr.length()) {
        val item = historyArr.optJSONObject(i) ?: continue
        val line = item.optString("text", "")
        val ts = item.optLong("ts", timestampMs)
        if (line.isNotEmpty()) {
          style.addMessage(line, ts, senderPerson)
        }
      }

      val notif = NotificationCompat.Builder(context, CHAT_MESSAGES_CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(senderName)
        .setContentText(previewText)
        .setStyle(style)
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setDefaults(NotificationCompat.DEFAULT_ALL)
        .setContentIntent(pendingOpen)
        .build()

      nm.notify(notifId, notif)
    } catch (_: Throwable) {
    }
  }

  fun clearChatNotifications(context: Context, peerId: String?) {
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val p = prefs(context)
      if (!peerId.isNullOrBlank()) {
        val cleanId = peerId.trim()
        nm.cancel(chatNotificationIdForPeer(cleanId))
        p.edit().remove(KEY_NOTIF_HISTORY_PREFIX + cleanId).apply()
      } else {
        val edit = p.edit()
        for (k in p.all.keys) {
          if (k.startsWith(KEY_NOTIF_HISTORY_PREFIX)) {
            val pid = k.removePrefix(KEY_NOTIF_HISTORY_PREFIX)
            if (pid.isNotEmpty()) {
              nm.cancel(chatNotificationIdForPeer(pid))
            }
            edit.remove(k)
          }
        }
        edit.apply()
      }
    } catch (_: Throwable) {
    }
  }
}
