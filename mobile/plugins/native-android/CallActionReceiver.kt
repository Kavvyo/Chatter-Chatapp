package com.kavindu.chatter

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.telecom.DisconnectCause
import java.util.concurrent.atomic.AtomicBoolean

class CallActionReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_DECLINE_CALL = "com.kavindu.chatter.ACTION_DECLINE_CALL"
    const val ACTION_PIP_TOGGLE_MIC = "com.kavindu.chatter.ACTION_PIP_TOGGLE_MIC"
    const val ACTION_PIP_END_CALL = "com.kavindu.chatter.ACTION_PIP_END_CALL"
  }

  override fun onReceive(context: Context, intent: Intent?) {
    if (intent == null) return
    val appCtx = context.applicationContext
    when (intent.action) {
      ACTION_PIP_TOGGLE_MIC -> {
        if (NativeLiveKitEngine.isCallActive()) {
          NativeLiveKitEngine.toggleMic()
        } else {
          CallPushBridge.emitCallControlEvent("toggle_mic")
        }
        return
      }
      ACTION_PIP_END_CALL -> {
        val pending = goAsync()
        val finished = AtomicBoolean(false)
        val finishOnce = {
          if (finished.compareAndSet(false, true)) {
            try { pending.finish() } catch (_: Throwable) {}
          }
        }
        Handler(Looper.getMainLooper()).postDelayed(finishOnce, 3500L)
        if (NativeLiveKitEngine.isCallActive()) {
          NativeLiveKitEngine.endCall(appCtx, notifyRemote = true, reason = "ended")
        } else {
          CallPushBridge.emitCallControlEvent("end_call")
          if (!CallPushBridge.isReactContextActive() || !CallPushBridge.isCallActiveForPip) {
            CallPushBridge.stopCallForegroundService(appCtx)
          }
        }
        Handler(Looper.getMainLooper()).postDelayed(finishOnce, 900L)
        return
      }
      ACTION_DECLINE_CALL -> Unit
      else -> return
    }

    val pending = goAsync()
    val finished = AtomicBoolean(false)
    val finishOnce = {
      if (finished.compareAndSet(false, true)) {
        try { pending.finish() } catch (_: Throwable) {}
      }
    }
    // Always bound goAsync() well under Android's 10s BroadcastReceiver ANR limit
    Handler(Looper.getMainLooper()).postDelayed(finishOnce, 4500L)

    val callerId = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_ID)?.trim().orEmpty()
    val callerName = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_NAME)?.trim().orEmpty()
    val callerAvatar = intent.getStringExtra(CallPushBridge.EXTRA_CALLER_AVATAR)?.trim().orEmpty()
    val callType = intent.getStringExtra(CallPushBridge.EXTRA_CALL_TYPE)?.trim().orEmpty().ifEmpty { "video" }
    val callId = intent.getStringExtra(CallPushBridge.EXTRA_CALL_ID)?.trim().orEmpty()
    val signalToken = intent.getStringExtra(CallPushBridge.EXTRA_CALL_SIGNAL_TOKEN)?.trim().orEmpty()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ChatterConnectionService.endCall(callId.ifEmpty { null }, DisconnectCause.REJECTED)
    }
    CallPushBridge.dismissIncomingCall(appCtx, callId.ifEmpty { null }, markCancelled = true)
    NativeLiveKitEngine.handleRemoteCancelled(appCtx, callId.ifEmpty { null })

    if (callerId.isNotEmpty()) {
      CallPushBridge.dispatchAction(
        NativeCallActionPayload(
          action = "decline",
          callerId = callerId,
          callerName = callerName,
          callerAvatar = callerAvatar,
          callType = callType,
          callId = callId,
          signalToken = signalToken,
        )
      )
      CallPushBridge.sendNativeCallSignal(
        context = appCtx,
        action = "decline",
        callerId = callerId,
        callId = callId,
        signalToken = signalToken,
        onComplete = finishOnce,
      )
    } else {
      finishOnce()
    }
  }
}
