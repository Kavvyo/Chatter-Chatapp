package com.kavindu.chatter

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@DoNotStrip
class ChatterApkFileProvider : FileProvider()

@DoNotStrip
class AppUpdaterModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  private val downloadExecutor = Executors.newSingleThreadExecutor()
  private val isDownloading = AtomicBoolean(false)

  @Volatile
  private var listenerCount: Int = 0

  override fun getName(): String = "AppUpdaterModule"

  @ReactMethod
  @DoNotStrip
  fun getInstalledAppInfo(promise: Promise) {
    try {
      val pm = reactContext.packageManager
      val pkgName = reactContext.packageName
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(pkgName, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(pkgName, 0)
      }
      val map = Arguments.createMap()
      map.putString("packageName", pkgName)
      map.putString("versionName", info.versionName ?: "1.0.0")
      map.putDouble("versionCode", PackageInfoCompat.getLongVersionCode(info).toDouble())
      promise.resolve(map)
    } catch (t: Throwable) {
      promise.reject("APP_INFO_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun canRequestPackageInstalls(promise: Promise) {
    try {
      promise.resolve(canInstallPackages())
    } catch (t: Throwable) {
      promise.reject("INSTALL_PERM_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun openUnknownSourcesSettings(promise: Promise) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${reactContext.packageName}")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        reactContext.startActivity(intent)
      }
      promise.resolve(true)
    } catch (t: Throwable) {
      promise.reject("OPEN_SETTINGS_ERR", t.message, t)
    }
  }

  @ReactMethod
  @DoNotStrip
  fun downloadAndInstallApk(apkUrl: String, fileName: String?, promise: Promise) {
    val cleanUrl = apkUrl.trim()
    if (!cleanUrl.startsWith("https://")) {
      promise.reject("INVALID_URL", "APK updates must be downloaded over HTTPS")
      return
    }
    if (!isDownloading.compareAndSet(false, true)) {
      promise.reject("DOWNLOAD_IN_PROGRESS", "An update download is already in progress")
      return
    }

    downloadExecutor.execute {
      var connection: HttpURLConnection? = null
      var tmpFile: File? = null
      try {
        val updatesDir = File(reactContext.cacheDir, "updates").apply {
          if (exists()) {
            listFiles()?.forEach { oldFile ->
              try {
                oldFile.delete()
              } catch (_: Throwable) {
              }
            }
          } else {
            mkdirs()
          }
        }

        val safeName = (fileName ?: "chatter-update.apk")
          .replace(Regex("[^A-Za-z0-9._-]"), "_")
          .let { if (it.endsWith(".apk")) it else "$it.apk" }
        val targetFile = File(updatesDir, safeName)
        tmpFile = File(updatesDir, "$safeName.part")

        connection = openConnectionWithRedirects(cleanUrl, 8)
        val status = connection.responseCode
        if (status !in 200..299) {
          promise.reject("DOWNLOAD_HTTP_ERR", "Download failed with HTTP $status")
          return@execute
        }

        val totalBytes = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
          connection.contentLengthLong
        } else {
          connection.contentLength.toLong()
        }
        var bytesWritten = 0L
        var lastEmitAt = 0L

        emitProgress(0, 0L, totalBytes)
        connection.inputStream.use { input ->
          FileOutputStream(tmpFile).use { output ->
            val buf = ByteArray(16 * 1024)
            while (true) {
              val read = input.read(buf)
              if (read <= 0) break
              output.write(buf, 0, read)
              bytesWritten += read
              val now = System.currentTimeMillis()
              if (now - lastEmitAt >= 150L) {
                lastEmitAt = now
                val pct = if (totalBytes > 0L) ((bytesWritten * 100L) / totalBytes).toInt().coerceIn(0, 99) else -1
                emitProgress(pct, bytesWritten, totalBytes)
              }
            }
            output.flush()
          }
        }

        if (!tmpFile.exists() || tmpFile.length() < 100_000L) {
          tmpFile.delete()
          promise.reject("DOWNLOAD_CORRUPT", "Downloaded file is incomplete or invalid")
          return@execute
        }

        if (!tmpFile.renameTo(targetFile)) {
          tmpFile.copyTo(targetFile, overwrite = true)
          tmpFile.delete()
        }

        emitProgress(100, bytesWritten, totalBytes)

        val result = Arguments.createMap()
        result.putString("filePath", targetFile.absolutePath)

        if (!canInstallPackages()) {
          result.putString("status", "needs_permission")
          promise.resolve(result)
          return@execute
        }

        launchApkInstaller(targetFile)
        result.putString("status", "installing")
        promise.resolve(result)
      } catch (t: Throwable) {
        try { tmpFile?.delete() } catch (_: Throwable) {}
        promise.reject("APK_UPDATE_ERR", t.message ?: "Failed to download update", t)
      } finally {
        isDownloading.set(false)
        try {
          connection?.disconnect()
        } catch (_: Throwable) {
        }
      }
    }
  }

  @ReactMethod
  @DoNotStrip
  fun installDownloadedApk(filePath: String, promise: Promise) {
    try {
      val updatesDir = File(reactContext.cacheDir, "updates").canonicalFile
      val file = File(filePath).canonicalFile
      if (!file.path.startsWith(updatesDir.path + File.separator)) {
        promise.reject("APK_INVALID_PATH", "Invalid update APK path")
        return
      }
      if (!file.exists() || file.length() < 100_000L) {
        promise.reject("APK_MISSING", "Update APK file not found on device")
        return
      }
      if (!canInstallPackages()) {
        promise.resolve("needs_permission")
        return
      }
      launchApkInstaller(file)
      promise.resolve("installing")
    } catch (t: Throwable) {
      promise.reject("APK_INSTALL_ERR", t.message ?: "Failed to open Android installer", t)
    }
  }

  override fun invalidate() {
    downloadExecutor.shutdownNow()
    super.invalidate()
  }

  @ReactMethod
  @DoNotStrip
  fun addListener(eventName: String) {
    if (eventName == "onApkDownloadProgress") {
      listenerCount += 1
    }
  }

  @ReactMethod
  @DoNotStrip
  fun removeListeners(count: Int) {
    listenerCount = (listenerCount - count).coerceAtLeast(0)
  }

  private fun canInstallPackages(): Boolean {
    return Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
      reactContext.packageManager.canRequestPackageInstalls()
  }

  private fun launchApkInstaller(apkFile: File) {
    val contentUri = FileProvider.getUriForFile(
      reactContext,
      "${reactContext.packageName}.apkfileprovider",
      apkFile
    )
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(contentUri, "application/vnd.android.package-archive")
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    reactContext.startActivity(intent)
  }

  private fun openConnectionWithRedirects(initialUrl: String, maxHops: Int): HttpURLConnection {
    var currentUrl = initialUrl
    var hops = 0
    while (true) {
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 15_000
        readTimeout = 60_000
        setRequestProperty("User-Agent", "Chatter-App-Updater")
      }
      conn.connect()
      val code = conn.responseCode
      if (
        code == HttpURLConnection.HTTP_MOVED_PERM ||
        code == HttpURLConnection.HTTP_MOVED_TEMP ||
        code == HttpURLConnection.HTTP_SEE_OTHER ||
        code == 307 ||
        code == 308
      ) {
        val next = conn.getHeaderField("Location")
        conn.disconnect()
        if (next.isNullOrBlank() || hops >= maxHops) {
          throw IllegalStateException("Too many redirects while downloading APK")
        }
        val resolved = URL(URL(currentUrl), next).toString()
      if (!resolved.startsWith("https://")) {
        throw SecurityException("Refused insecure redirect while downloading APK")
      }
      currentUrl = resolved
        hops += 1
        continue
      }
      return conn
    }
  }

  private fun emitProgress(progress: Int, bytesWritten: Long, totalBytes: Long) {
    if (listenerCount <= 0 || !reactContext.hasActiveReactInstance()) return
    val map = Arguments.createMap().apply {
      putInt("progress", progress)
      putDouble("bytesWritten", bytesWritten.toDouble())
      putDouble("totalBytes", totalBytes.toDouble())
    }
    reactContext.runOnUiQueueThread {
      try {
        if (reactContext.hasActiveReactInstance()) {
          reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onApkDownloadProgress", map)
        }
      } catch (_: Throwable) {
      }
    }
  }
}
