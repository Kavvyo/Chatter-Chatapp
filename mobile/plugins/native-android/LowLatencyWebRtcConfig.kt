package com.kavindu.chatter

import android.content.Context
import com.facebook.proguard.annotations.DoNotStrip
import io.livekit.reactnative.webrtc.EglUtils
import io.livekit.reactnative.webrtc.WebRTCModuleOptions
import io.livekit.reactnative.webrtc.webrtcutils.SoftwareVideoEncoderFactoryProxy
import livekit.org.webrtc.HardwareVideoEncoderFactory
import livekit.org.webrtc.VideoCodecInfo
import livekit.org.webrtc.VideoEncoder
import livekit.org.webrtc.VideoEncoderFactory
import livekit.org.webrtc.VideoEncoderFallback

/**
 * Overrides @livekit/react-native's default Android WebRTC options right after
 * LiveKitApplicationLifecycleListener.onCreate() for low-latency, high-reliability calls:
 *
 * 1. Keeps LiveKitReactNative's single canonical JavaAudioDeviceModule (NO orphaned duplicate ADM
 *    and NO forced setUseLowLatency(true) FAST-mixer path that breaks audio on Honor/Xiaomi/MediaTek
 *    HALs when paired with HW AEC/NS, while ensuring AudioSession.configureAudio() updates the real ADM).
 * 2. Removes the unused custom Kotlin AudioProcessingFactory wrapper so WebRTC runs its native
 *    C++ audio processing directly with zero extra JNI frame-copy overhead.
 * 3. Replaces CustomVideoEncoderFactory(null, true, true) — which passes a NULL EGL context
 *    (breaking GPU Surface zero-copy encoding) and enables H.264 High Profile (B-frame reordering
 *    delay) — with a lazy GPU-backed HardwareVideoEncoderFactory(EglUtils.getRootEglBaseContext(),
 *    enableIntelVp8Encoder = true, enableH264HighProfile = false) + Software fallback.
 */
@DoNotStrip
object LowLatencyWebRtcConfig {

  private class LazyLowLatencyVideoEncoderFactory : VideoEncoderFactory {
    private val delegate: VideoEncoderFactory by lazy {
      val eglContext = try {
        EglUtils.getRootEglBaseContext()
      } catch (_: Throwable) {
        null
      }
      val hwFactory = HardwareVideoEncoderFactory(
        eglContext,
        /* enableIntelVp8Encoder = */ true,
        /* enableH264HighProfile = */ false,
      )
      val swFactory = SoftwareVideoEncoderFactoryProxy()

      object : VideoEncoderFactory {
        override fun createEncoder(info: VideoCodecInfo): VideoEncoder? {
          val hwEnc = try {
            hwFactory.createEncoder(info)
          } catch (_: Throwable) {
            null
          }
          val swEnc = try {
            swFactory.createEncoder(info)
          } catch (_: Throwable) {
            null
          }
          return when {
            // VideoEncoderFallback(fallback, primary): hardware encoder is primary, software is fallback
            hwEnc != null && swEnc != null -> VideoEncoderFallback(swEnc, hwEnc)
            hwEnc != null -> hwEnc
            else -> swEnc
          }
        }

        override fun getSupportedCodecs(): Array<VideoCodecInfo> {
          val codecs = LinkedHashSet<VideoCodecInfo>()
          try {
            hwFactory.supportedCodecs.forEach { codecs.add(it) }
          } catch (_: Throwable) {
          }
          try {
            swFactory.supportedCodecs.forEach { codecs.add(it) }
          } catch (_: Throwable) {
          }
          return codecs.toTypedArray()
        }
      }
    }

    override fun createEncoder(info: VideoCodecInfo): VideoEncoder? = delegate.createEncoder(info)

    override fun getSupportedCodecs(): Array<VideoCodecInfo> = delegate.getSupportedCodecs()
  }

  @JvmStatic
  fun apply(context: Context) {
    try {
      val options = WebRTCModuleOptions.getInstance()
      // Retain LiveKitReactNative's single JavaAudioDeviceModule so AudioSession.configureAudio()
      // always configures the live ADM and OEM HALs never fail on FAST-mixer + HW AEC/NS.
      // Skip LiveKit's unused custom Kotlin audio processor bridge so C++ WebRTC APM runs directly.
      options.audioProcessingFactoryFactory = null
      // Use lazy GPU-backed zero-copy hardware encoder with Constrained Baseline H.264 (zero B-frame delay).
      options.videoEncoderFactory = LazyLowLatencyVideoEncoderFactory()
    } catch (_: Throwable) {
      // Safe fallback: retain LiveKit defaults if an OEM device rejects custom setup
    }
  }
}
