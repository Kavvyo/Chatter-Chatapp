package com.kavindu.chatter

import android.content.Context
import android.util.Log
import com.facebook.proguard.annotations.DoNotStrip
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Lightweight bounded in-memory + rolling-file ring buffer for structured native & JS diagnostics.
 * - Hot-path `record()` NEVER touches disk (O(1) memory append).
 * - Coalesced async flush writes pending lines every ~3s on a MIN_PRIORITY daemon thread.
 * - Rolling file is hard-capped at 160 KB (trimmed to newest 120 KB) so it can never bloat storage or OOM.
 */
@DoNotStrip
object CallDiagnosticsLog {
  private const val TAG = "ChatterCall"
  private const val MAX_MEM_ENTRIES = 250
  private const val MAX_FILE_BYTES = 160 * 1024
  private const val TRIM_TARGET_BYTES = 120 * 1024
  private const val MAX_UPLOAD_ENTRIES = 350
  private const val MAX_LINE_CHARS = 300
  private const val LOG_FILE_NAME = "chatter_diagnostics.log"

  private val lock = Any()
  private val fileLock = Any()
  private val buffer = ArrayDeque<String>(MAX_MEM_ENTRIES)
  private val pendingDiskLines = ArrayList<String>(32)
  private val timeFmt = SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US)

  @Volatile
  private var appContextRef: Context? = null

  private val diskExecutor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "ChatterDiagDisk").apply {
      isDaemon = true
      priority = Thread.MIN_PRIORITY
    }
  }

  @Volatile
  private var scheduledFlush: ScheduledFuture<*>? = null

  fun init(context: Context) {
    appContextRef = context.applicationContext
  }

  fun record(category: String, message: String, level: Int = Log.INFO) {
    val cleanMsg = message.replace('\n', ' ').replace('\r', ' ').take(MAX_LINE_CHARS)
    val line = synchronized(lock) {
      val ts = timeFmt.format(Date())
      val lvl = when (level) {
        Log.ERROR -> "E"
        Log.WARN -> "W"
        else -> "I"
      }
      val entry = "$ts $lvl [$category] $cleanMsg"
      if (buffer.size >= MAX_MEM_ENTRIES) {
        buffer.removeFirst()
      }
      buffer.addLast(entry)
      if (pendingDiskLines.size < MAX_UPLOAD_ENTRIES) {
        pendingDiskLines.add(entry)
      }
      entry
    }
    when (level) {
      Log.ERROR -> Log.e(TAG, line)
      Log.WARN -> Log.w(TAG, line)
      else -> Log.i(TAG, line)
    }
    scheduleAsyncFlush()
  }

  private fun scheduleAsyncFlush() {
    if (appContextRef == null) return
    val existing = scheduledFlush
    if (existing != null && !existing.isDone) return
    try {
      scheduledFlush = diskExecutor.schedule({ flushToDiskInternal() }, 3L, TimeUnit.SECONDS)
    } catch (_: Throwable) {
      // Never crash caller on logging executor error
    }
  }

  fun flushNow() {
    val ctx = appContextRef ?: return
    try {
      diskExecutor.submit { flushToDiskInternal(ctx) }
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun flushToDiskInternal(explicitContext: Context? = null) {
    val ctx = explicitContext ?: appContextRef ?: return
    val batch: List<String> = synchronized(lock) {
      if (pendingDiskLines.isEmpty()) return
      val copy = ArrayList(pendingDiskLines)
      pendingDiskLines.clear()
      copy
    }
    synchronized(fileLock) {
      try {
        val file = File(ctx.filesDir, LOG_FILE_NAME)
        val payload = buildString(batch.size * 80) {
          for (l in batch) {
            append(l).append('\n')
          }
        }
        FileOutputStream(file, true).use { fos ->
          fos.write(payload.toByteArray(Charsets.UTF_8))
        }
        if (file.length() > MAX_FILE_BYTES) {
          trimRollingFileLocked(file)
        }
      } catch (_: Throwable) {
        // Silent — logging must never destabilize app
      }
    }
  }

  private fun trimRollingFileLocked(file: File) {
    try {
      val bytes = file.readBytes()
      if (bytes.size <= TRIM_TARGET_BYTES) return
      var start = bytes.size - TRIM_TARGET_BYTES
      while (start < bytes.size && bytes[start] != '\n'.code.toByte()) {
        start++
      }
      if (start < bytes.size) start++ // skip newline itself
      val tmp = File(file.parentFile, "$LOG_FILE_NAME.tmp")
      FileOutputStream(tmp, false).use { fos ->
        fos.write(bytes, start, bytes.size - start)
      }
      if (!tmp.renameTo(file)) {
        file.writeBytes(bytes.copyOfRange(start, bytes.size))
        tmp.delete()
      }
    } catch (_: Throwable) {
      // ignore
    }
  }

  /**
   * Synchronously flushes any pending lines and returns up to MAX_UPLOAD_ENTRIES newest lines
   * for background upload by ClientLogUploadWorker.
   */
  fun readAllForUpload(context: Context): List<String> {
    init(context)
    flushToDiskInternal(context)
    synchronized(fileLock) {
      return try {
        val file = File(context.filesDir, LOG_FILE_NAME)
        if (!file.exists() || file.length() == 0L) {
          snapshot()
        } else {
          val lines = file.readLines(Charsets.UTF_8).filter { it.isNotBlank() }
          if (lines.size > MAX_UPLOAD_ENTRIES) {
            lines.takeLast(MAX_UPLOAD_ENTRIES)
          } else {
            lines
          }
        }
      } catch (_: Throwable) {
        snapshot()
      }
    }
  }

  fun clearAfterUpload(context: Context) {
    synchronized(fileLock) {
      try {
        val file = File(context.filesDir, LOG_FILE_NAME)
        if (file.exists()) {
          file.delete()
        }
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun snapshot(): List<String> = synchronized(lock) {
    buffer.toList()
  }

  fun clear() = synchronized(lock) {
    buffer.clear()
    pendingDiskLines.clear()
  }
}
