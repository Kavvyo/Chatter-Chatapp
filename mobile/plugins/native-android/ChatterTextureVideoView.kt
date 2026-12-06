package com.kavindu.chatter

import android.content.Context
import android.graphics.Outline
import android.graphics.SurfaceTexture
import android.os.Build
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import com.facebook.proguard.annotations.DoNotStrip
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp
import io.livekit.reactnative.webrtc.EglUtils
import io.livekit.reactnative.webrtc.WebRTCModule
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.EglRenderer
import livekit.org.webrtc.GlRectDrawer
import livekit.org.webrtc.MediaStream
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoSink
import livekit.org.webrtc.VideoTrack
import java.lang.reflect.Method
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Hardware-accelerated TextureView renderer for small rounded video PiP tiles.
 * Unlike SurfaceViewRenderer (which punches an unclipped SurfaceFlinger hole through
 * rounded borders on Android OEMs like Honor/Xiaomi/Samsung and ghosts during drag),
 * TextureView renders inside Android's GPU View hierarchy so clipToOutline clips
 * all 4 rounded corners cleanly and moves in lockstep with Animated drag transforms.
 */
@DoNotStrip
class ChatterTextureVideoView(context: Context) : TextureView(context), TextureView.SurfaceTextureListener {

  companion object {
    private val fallbackExecutor by lazy { Executors.newSingleThreadExecutor() }

    private val webRtcRunOnExecutorMethod: Method? by lazy {
      try {
        val cls = Class.forName("io.livekit.reactnative.webrtc.ThreadUtils")
        cls.getDeclaredMethod("runOnExecutor", Runnable::class.java).apply {
          isAccessible = true
        }
      } catch (_: Throwable) {
        null
      }
    }

    private val getStreamForReactTagMethod: Method? by lazy {
      try {
        WebRTCModule::class.java
          .getDeclaredMethod("getStreamForReactTag", String::class.java)
          .apply { isAccessible = true }
      } catch (_: Throwable) {
        null
      }
    }

    private fun runOnWebRtcExecutor(task: () -> Unit) {
      val runnable = Runnable { task() }
      val method = webRtcRunOnExecutorMethod
      if (method != null) {
        try {
          method.invoke(null, runnable)
          return
        } catch (_: Throwable) {
        }
      }
      fallbackExecutor.execute(runnable)
    }
  }

  private val eglRenderer = EglRenderer("ChatterPiPTexture")
  private var isRendererInitialized = false
  private var requestedStreamUrl: String? = null
  private var currentTrack: VideoTrack? = null
  private var activeSink: GuardedSink? = null
  private var mirror = false
  private var cornerRadiusPx = 0f

  private val roundOutlineProvider = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      val w = view.width
      val h = view.height
      if (w <= 0 || h <= 0) return
      val clamped = cornerRadiusPx.coerceAtMost(minOf(w, h) / 2f)
      outline.setRoundRect(0, 0, w, h, clamped)
    }
  }

  private inner class GuardedSink(val track: VideoTrack) : VideoSink {
    @Volatile
    private var open = true

    override fun onFrame(frame: VideoFrame) {
      if (open && isRendererInitialized) {
        eglRenderer.onFrame(frame)
      }
    }

    fun close() {
      open = false
    }
  }

  init {
    isOpaque = false
    surfaceTextureListener = this
  }

  fun setCornerRadiusDp(radiusDp: Float) {
    val safe = if (radiusDp.isFinite() && radiusDp > 0f) radiusDp else 0f
    val nextPx = safe * resources.displayMetrics.density
    if (cornerRadiusPx != nextPx) {
      cornerRadiusPx = nextPx
      applyOutlineClip()
    }
  }

  private fun applyOutlineClip() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return
    try {
      if (cornerRadiusPx > 0f) {
        outlineProvider = roundOutlineProvider
        clipToOutline = true
        invalidateOutline()
      } else {
        clipToOutline = false
        outlineProvider = ViewOutlineProvider.BACKGROUND
      }
    } catch (_: Throwable) {
    }
  }

  fun setMirror(mirror: Boolean) {
    if (this.mirror != mirror) {
      this.mirror = mirror
      if (isRendererInitialized) {
        eglRenderer.setMirror(mirror)
      }
    }
  }

  fun setStreamURL(streamUrl: String?) {
    val clean = streamUrl?.trim().orEmpty().ifEmpty { null }
    if (clean == requestedStreamUrl) return
    requestedStreamUrl = clean

    if (clean == null) {
      detachTrack()
      return
    }

    val reactCtx = context as? ReactContext ?: return
    val module = reactCtx.getNativeModule(WebRTCModule::class.java) ?: return

    runOnWebRtcExecutor {
      val resolvedTrack: VideoTrack? = try {
        val method = getStreamForReactTagMethod
        val stream = method?.invoke(module, clean) as? MediaStream
        if (stream != null && stream.videoTracks.isNotEmpty()) stream.videoTracks[0] else null
      } catch (_: Throwable) {
        null
      }

      post {
        if (clean != requestedStreamUrl) return@post
        attachTrack(resolvedTrack)
      }
    }
  }

  private fun ensureRendererInitialized() {
    if (isRendererInitialized) return
    val sharedContext = try {
      EglUtils.getRootEglBaseContext()
    } catch (_: Throwable) {
      null
    } ?: return

    try {
      eglRenderer.init(sharedContext, EglBase.CONFIG_PLAIN, GlRectDrawer())
      eglRenderer.setMirror(mirror)
      if (width > 0 && height > 0) {
        eglRenderer.setLayoutAspectRatio(width.toFloat() / height.toFloat())
      }
      isRendererInitialized = true
      if (isAvailable && surfaceTexture != null) {
        eglRenderer.createEglSurface(surfaceTexture)
      }
    } catch (_: Throwable) {
    }
  }

  private fun attachTrack(track: VideoTrack?) {
    if (currentTrack === track) return
    detachTrack()
    currentTrack = track
    if (track == null || !isAttachedToWindow) return

    ensureRendererInitialized()
    if (!isRendererInitialized) return

    val sink = GuardedSink(track)
    activeSink = sink
    runOnWebRtcExecutor {
      try {
        sink.track.addSink(sink)
      } catch (_: Throwable) {
      }
    }
  }

  private fun detachTrack() {
    val sink = activeSink
    activeSink = null
    currentTrack = null
    if (sink != null) {
      sink.close()
      runOnWebRtcExecutor {
        try {
          sink.track.removeSink(sink)
        } catch (_: Throwable) {
        }
      }
    }
    if (isRendererInitialized) {
      try {
        eglRenderer.clearImage()
      } catch (_: Throwable) {
      }
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    applyOutlineClip()
    if (requestedStreamUrl != null && currentTrack == null) {
      val url = requestedStreamUrl
      requestedStreamUrl = null
      setStreamURL(url)
    }
  }

  override fun onDetachedFromWindow() {
    detachTrack()
    if (isRendererInitialized) {
      isRendererInitialized = false
      try {
        eglRenderer.release()
      } catch (_: Throwable) {
      }
    }
    super.onDetachedFromWindow()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    applyOutlineClip()
    if (isRendererInitialized && w > 0 && h > 0) {
      eglRenderer.setLayoutAspectRatio(w.toFloat() / h.toFloat())
    }
  }

  override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
    ensureRendererInitialized()
    if (isRendererInitialized) {
      eglRenderer.createEglSurface(surface)
      if (width > 0 && height > 0) {
        eglRenderer.setLayoutAspectRatio(width.toFloat() / height.toFloat())
      }
      eglRenderer.setMirror(mirror)
    }
  }

  override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
    if (isRendererInitialized && width > 0 && height > 0) {
      eglRenderer.setLayoutAspectRatio(width.toFloat() / height.toFloat())
    }
  }

  override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
    if (isRendererInitialized) {
      val latch = CountDownLatch(1)
      try {
        eglRenderer.releaseEglSurface { latch.countDown() }
        latch.await(500L, TimeUnit.MILLISECONDS)
      } catch (_: Throwable) {
      }
    }
    return true
  }

  override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {
    // Frame updated on GPU TextureView surface
  }
}

@DoNotStrip
class ChatterTextureVideoViewManager : SimpleViewManager<ChatterTextureVideoView>() {
  override fun getName(): String = "ChatterTextureVideoView"

  override fun createViewInstance(reactContext: ThemedReactContext): ChatterTextureVideoView {
    // Note: never call setBackgroundColor on TextureView (throws UnsupportedOperationException on API 24+)
    return ChatterTextureVideoView(reactContext)
  }

  @ReactProp(name = "streamURL")
  fun setStreamURL(view: ChatterTextureVideoView, streamURL: String?) {
    view.setStreamURL(streamURL)
  }

  @ReactProp(name = "mirror")
  fun setMirror(view: ChatterTextureVideoView, mirror: Boolean) {
    view.setMirror(mirror)
  }

  @ReactProp(name = "cornerRadius")
  fun setCornerRadius(view: ChatterTextureVideoView, radius: Float) {
    view.setCornerRadiusDp(radius)
  }
}
