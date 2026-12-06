package expo.modules.callaudio

import android.content.Context
import android.graphics.Outline
import android.os.Build
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

/**
 * Clips descendant Android SurfaceViews (such as WebRTC's SurfaceViewRenderer inside VideoTrack)
 * to rounded corners natively via ViewOutlineProvider + clipToOutline (hardware-composited by
 * SurfaceFlinger on Android 13+/API 33+ so PiP video never leaks outside rounded borders).
 */
class RoundedVideoClipView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {

  private var cornerRadiusPx: Float = 0f

  private val roundOutlineProvider = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      val w = view.width
      val h = view.height
      if (w <= 0 || h <= 0) return
      val clamped = cornerRadiusPx.coerceAtMost(minOf(w, h) / 2f)
      outline.setRoundRect(0, 0, w, h, clamped)
    }
  }

  private val surfaceLayoutChangeListener = View.OnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
    applyClipToView(v)
  }

  private val globalLayoutListener = ViewTreeObserver.OnGlobalLayoutListener {
    applyClipToHierarchy()
  }

  fun setCornerRadiusDp(radiusDp: Float) {
    val safeDp = if (radiusDp.isFinite() && radiusDp > 0f) radiusDp else 0f
    val nextPx = safeDp * resources.displayMetrics.density
    if (cornerRadiusPx != nextPx) {
      cornerRadiusPx = nextPx
      applyClipToHierarchy()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    try {
      viewTreeObserver.addOnGlobalLayoutListener(globalLayoutListener)
    } catch (_: Throwable) {
    }
    post { applyClipToHierarchy() }
  }

  override fun onDetachedFromWindow() {
    try {
      if (viewTreeObserver.isAlive) {
        viewTreeObserver.removeOnGlobalLayoutListener(globalLayoutListener)
      }
    } catch (_: Throwable) {
    }
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    super.onLayout(changed, l, t, r, b)
    applyClipToHierarchy()
  }

  override fun onViewAdded(child: View?) {
    super.onViewAdded(child)
    post { applyClipToHierarchy() }
  }

  private fun applyClipToView(target: View) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return
    try {
      if (cornerRadiusPx > 0f) {
        if (target.outlineProvider !== roundOutlineProvider) {
          target.outlineProvider = roundOutlineProvider
        }
        if (!target.clipToOutline) {
          target.clipToOutline = true
        }
        target.invalidateOutline()
      } else {
        if (target.clipToOutline) {
          target.clipToOutline = false
        }
        if (target.outlineProvider === roundOutlineProvider) {
          target.outlineProvider = ViewOutlineProvider.BACKGROUND
        }
      }
    } catch (_: Throwable) {
    }
  }

  private fun walkAndClip(view: View) {
    if (view is SurfaceView) {
      // Idempotently attach additive layout listener so SurfaceViewRenderer re-layouts always stay clipped
      view.removeOnLayoutChangeListener(surfaceLayoutChangeListener)
      view.addOnLayoutChangeListener(surfaceLayoutChangeListener)
      applyClipToView(view)
      return
    }
    if (view is ViewGroup) {
      applyClipToView(view)
      for (i in 0 until view.childCount) {
        val child = view.getChildAt(i)
        if (child != null) {
          walkAndClip(child)
        }
      }
    }
  }

  private fun applyClipToHierarchy() {
    walkAndClip(this)
  }
}
