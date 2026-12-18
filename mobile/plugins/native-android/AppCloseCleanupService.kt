package com.kavindu.chatter

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import java.util.concurrent.atomic.AtomicBoolean

class AppCloseCleanupService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    val stopped = AtomicBoolean(false)
    val stopOnce = {
      if (stopped.compareAndSet(false, true)) {
        try {
          stopSelf()
        } catch (_: Throwable) {
        }
      }
    }
    // Keep service alive briefly so the bounded POST /messages/clear-all network call can complete
    Handler(Looper.getMainLooper()).postDelayed(stopOnce, 6000L)
    CallPushBridge.handleAppCloseCleanup(applicationContext, onComplete = stopOnce)
    super.onTaskRemoved(rootIntent)
  }
}
