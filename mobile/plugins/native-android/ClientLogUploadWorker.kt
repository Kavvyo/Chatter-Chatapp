package com.kavindu.chatter

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.proguard.annotations.DoNotStrip
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

/**
 * Option A background telemetry uploader:
 * 1) Daily WorkManager periodic job (24h interval, 3h flex, NetworkType.CONNECTED, battery-not-low).
 *    Runs quietly in Android's maintenance window — zero Doze violations, zero FGS crashes, no 12 AM spike.
 * 2) Failure-triggered one-shot upload (5s delay, 60s debounce) when a call fails or JS hits a fatal error.
 */
@DoNotStrip
class ClientLogUploadWorker(
  appContext: Context,
  workerParams: WorkerParameters,
) : Worker(appContext, workerParams) {

  override fun doWork(): Result {
    return try {
      val prefs = applicationContext.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE)
      val apiUrl = prefs.getString("api_url", null)?.trim()?.trimEnd('/') ?: ""
      val authCookie = prefs.getString("auth_cookie", null)?.trim() ?: ""

      // User logged out or session not synced yet -> skip silently without retrying
      if (apiUrl.isEmpty() || authCookie.isEmpty()) {
        return Result.success()
      }

      val entries = CallDiagnosticsLog.readAllForUpload(applicationContext)
      if (entries.isEmpty()) {
        return Result.success()
      }

      val trigger = inputData.getString(KEY_TRIGGER) ?: "daily_workmanager"
      val reason = inputData.getString(KEY_REASON) ?: ""
      val appVersion = try {
        val pInfo = applicationContext.packageManager.getPackageInfo(applicationContext.packageName, 0)
        pInfo.versionName ?: ""
      } catch (_: Throwable) {
        ""
      }

      val entriesJson = JSONArray()
      for (line in entries) {
        entriesJson.put(line)
      }

      val body = JSONObject().apply {
        put("trigger", trigger)
        put("reason", reason)
        put("appVersion", appVersion)
        put("platform", "android")
        put("osVersion", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        put("entries", entriesJson)
      }.toString()

      val endpoint = "$apiUrl/diagnostics/logs"
      val statusCode = postJson(endpoint, authCookie, body)

      when {
        statusCode in 200..299 -> {
          CallDiagnosticsLog.clearAfterUpload(applicationContext)
          prefs.edit().putLong(PREF_LAST_UPLOAD_MS, System.currentTimeMillis()).apply()
          Result.success()
        }
        statusCode == 413 -> {
          // Payload unexpectedly oversized -> clear local log so it doesn't stay stuck
          CallDiagnosticsLog.clearAfterUpload(applicationContext)
          Result.success()
        }
        statusCode == 401 || statusCode == 403 || statusCode == 429 -> {
          // Auth expired or rate-limited -> don't retry aggressively
          Result.success()
        }
        else -> {
          if (runAttemptCount < MAX_RETRY_ATTEMPTS) Result.retry() else Result.success()
        }
      }
    } catch (t: Throwable) {
      Log.w(TAG, "ClientLogUploadWorker skipped: ${t.message}")
      if (runAttemptCount < MAX_RETRY_ATTEMPTS) Result.retry() else Result.success()
    }
  }

  private fun postJson(endpoint: String, authCookie: String, jsonBody: String): Int {
    var conn: HttpURLConnection? = null
    return try {
      conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 10_000
        readTimeout = 10_000
        doOutput = true
        setRequestProperty("Content-Type", "application/json; charset=utf-8")
        setRequestProperty("Cookie", authCookie)
        extractJwtFromCookie(authCookie)?.let { jwt ->
          setRequestProperty("Authorization", "Bearer $jwt")
        }
      }
      OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
        writer.write(jsonBody)
        writer.flush()
      }
      conn.responseCode
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  private fun extractJwtFromCookie(cookie: String): String? {
    val match = Regex("(?:^|[;,]\\s*)jwt=([^;,\\s]+)").find(cookie) ?: return null
    return match.groupValues.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
  }

  companion object {
    private const val TAG = "ChatterDiagUpload"
    private const val SESSION_PREFS = "chatter_session_prefs"
    private const val PREF_LAST_UPLOAD_MS = "last_diag_upload_ms"
    private const val DAILY_WORK_NAME = "chatter_daily_diag_upload"
    private const val FAILURE_WORK_NAME = "chatter_failure_diag_upload"
    private const val KEY_TRIGGER = "trigger"
    private const val KEY_REASON = "reason"
    private const val MAX_RETRY_ATTEMPTS = 3
    private const val FAILURE_DEBOUNCE_MS = 60_000L

    @Volatile
    private var lastFailureTriggerMs: Long = 0L

    fun scheduleDailyUpload(context: Context) {
      try {
        val constraints = Constraints.Builder()
          .setRequiredNetworkType(NetworkType.CONNECTED)
          .setRequiresBatteryNotLow(true)
          .build()

        val data = Data.Builder()
          .putString(KEY_TRIGGER, "daily_workmanager")
          .build()

        val request = PeriodicWorkRequestBuilder<ClientLogUploadWorker>(
          24L, TimeUnit.HOURS,
          3L, TimeUnit.HOURS,
        )
          .setConstraints(constraints)
          .setInputData(data)
          .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15L, TimeUnit.MINUTES)
          .build()

        WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
          DAILY_WORK_NAME,
          ExistingPeriodicWorkPolicy.KEEP,
          request,
        )
      } catch (t: Throwable) {
        Log.w(TAG, "scheduleDailyUpload skipped: ${t.message}")
      }
    }

    fun triggerFailureUpload(
      context: Context,
      trigger: String = "call_failure",
      reason: String = "",
    ) {
      val now = System.currentTimeMillis()
      if (now - lastFailureTriggerMs < FAILURE_DEBOUNCE_MS) return
      lastFailureTriggerMs = now

      try {
        CallDiagnosticsLog.flushNow()
        val constraints = Constraints.Builder()
          .setRequiredNetworkType(NetworkType.CONNECTED)
          .build()

        val data = Data.Builder()
          .putString(KEY_TRIGGER, trigger)
          .putString(KEY_REASON, reason.take(120))
          .build()

        val request = OneTimeWorkRequestBuilder<ClientLogUploadWorker>()
          .setConstraints(constraints)
          .setInitialDelay(5L, TimeUnit.SECONDS)
          .setInputData(data)
          .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1L, TimeUnit.MINUTES)
          .build()

        WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
          FAILURE_WORK_NAME,
          ExistingWorkPolicy.REPLACE,
          request,
        )
      } catch (t: Throwable) {
        Log.w(TAG, "triggerFailureUpload skipped: ${t.message}")
      }
    }
  }
}
