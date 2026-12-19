package com.kavindu.chatter

import android.animation.ArgbEvaluator
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.animation.AccelerateDecelerateInterpolator
import androidx.core.graphics.ColorUtils
import androidx.palette.graphics.Palette
import com.facebook.proguard.annotations.DoNotStrip
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * Device-side persistent palette cache + AndroidX Palette extractor for Chatter's
 * luxury ambient call backdrop.
 *
 * Caching & invalidation contract:
 * - Stores `{ url, colors: [topAnchor, primaryGlow, secondaryAccent, bottomMist], updatedAt }`
 *   in `SharedPreferences("chatter_call_palettes")` keyed by `peerId`.
 * - On repeat calls with the same `avatarUrl`, returns the cached 4-color palette in <0.1ms
 *   with ZERO image download, ZERO bitmap decode, and ZERO Palette extraction.
 * - Whenever a user changes their profile picture (Cloudinary generates a brand-new `secure_url`),
 *   `stored.url != avatarUrl` automatically triggers a single background re-extraction and
 *   overwrites the cached palette while cross-fading smoothly on screen.
 */
@DoNotStrip
object CallPaletteCache {
  private const val TAG = "ChatterPalette"
  private const val PREFS_NAME = "chatter_call_palettes"
  private const val KEY_PREFIX = "palette_"
  private const val PALETTE_VERSION = 2
  private const val MAX_IMAGE_BYTES = 2 * 1024 * 1024

  data class LookupResult(
    val colors: IntArray,
    val exactMatch: Boolean,
  )

  private data class CachedEntry(
    val url: String,
    val colors: IntArray,
    val version: Int,
  )

  private val memoryCache = ConcurrentHashMap<String, CachedEntry>()
  private val inFlightLock = Any()
  private val inFlightCallbacks = HashMap<String, MutableList<(IntArray) -> Unit>>()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val workerExecutor = Executors.newFixedThreadPool(2)

  // Curated luxury fallback palettes (used when a user has no profile picture or before first extraction)
  // Order: [topAnchor (deep dark), primaryGlow, secondaryAccent, bottomMist]
  private val FALLBACK_PALETTES = arrayOf(
    intArrayOf(
      Color.parseColor("#111322"),
      Color.parseColor("#5865A8"),
      Color.parseColor("#B57B65"),
      Color.parseColor("#C7B8B4"),
    ),
    intArrayOf(
      Color.parseColor("#101A1D"),
      Color.parseColor("#3E7C78"),
      Color.parseColor("#5B6AA4"),
      Color.parseColor("#A7BFC1"),
    ),
    intArrayOf(
      Color.parseColor("#1B121C"),
      Color.parseColor("#8A5478"),
      Color.parseColor("#B87B5E"),
      Color.parseColor("#CBB8B2"),
    ),
    intArrayOf(
      Color.parseColor("#121622"),
      Color.parseColor("#4C6FA8"),
      Color.parseColor("#7D5CA0"),
      Color.parseColor("#B8C0D2"),
    ),
    intArrayOf(
      Color.parseColor("#1A1612"),
      Color.parseColor("#9C704A"),
      Color.parseColor("#7D5668"),
      Color.parseColor("#C8BDB2"),
    ),
    intArrayOf(
      Color.parseColor("#13171D"),
      Color.parseColor("#566C84"),
      Color.parseColor("#876B78"),
      Color.parseColor("#BAC2CB"),
    ),
  )

  fun fallbackPaletteFor(seed: String): IntArray {
    val clean = seed.trim()
    val idx = if (clean.isEmpty()) {
      0
    } else {
      abs(clean.hashCode()) % FALLBACK_PALETTES.size
    }
    return FALLBACK_PALETTES[idx].copyOf()
  }

  private fun cacheKey(peerId: String, avatarUrl: String): String {
    val cleanPeer = peerId.trim()
    if (cleanPeer.isNotEmpty()) return cleanPeer
    return "url_${sha256Short(avatarUrl.trim())}"
  }

  private fun readStoredEntry(context: Context, key: String): CachedEntry? {
    memoryCache[key]?.let { return it }
    return try {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val raw = prefs.getString("$KEY_PREFIX$key", null) ?: return null
      val obj = JSONObject(raw)
      val ver = obj.optInt("v", 0)
      val url = obj.optString("url", "")
      val arr = obj.optJSONArray("colors") ?: return null
      if (arr.length() < 4) return null
      val colors = IntArray(4) { i -> arr.getInt(i) }
      val entry = CachedEntry(url = url, colors = colors, version = ver)
      memoryCache[key] = entry
      entry
    } catch (_: Throwable) {
      null
    }
  }

  private fun writeStoredEntry(context: Context, key: String, url: String, colors: IntArray) {
    val copy = colors.copyOf(4)
    memoryCache[key] = CachedEntry(url = url, colors = copy, version = PALETTE_VERSION)
    try {
      val arr = JSONArray()
      for (c in copy) arr.put(c)
      val obj = JSONObject().apply {
        put("v", PALETTE_VERSION)
        put("url", url)
        put("colors", arr)
        put("updatedAt", System.currentTimeMillis())
      }
      context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString("$KEY_PREFIX$key", obj.toString())
        .apply()
    } catch (_: Throwable) {
    }
  }

  private fun clearStoredEntry(context: Context, key: String) {
    memoryCache.remove(key)
    try {
      context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .remove("$KEY_PREFIX$key")
        .apply()
    } catch (_: Throwable) {
    }
  }

  /**
   * Synchronous zero-latency lookup for frame 1 rendering.
   * Returns `exactMatch = true` when the device already has the palette for this exact `avatarUrl`.
   */
  fun getCachedPalette(
    context: Context,
    peerId: String,
    peerName: String,
    avatarUrl: String,
  ): LookupResult {
    val cleanUrl = avatarUrl.trim()
    val seed = peerId.ifBlank { peerName }
    if (cleanUrl.isEmpty() || (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://"))) {
      return LookupResult(fallbackPaletteFor(seed), exactMatch = true)
    }

    val key = cacheKey(peerId, cleanUrl)
    val stored = readStoredEntry(context, key)
    if (stored != null && stored.url == cleanUrl && stored.version == PALETTE_VERSION) {
      return LookupResult(stored.colors.copyOf(), exactMatch = true)
    }

    // If user changed their profile picture, show their previous palette immediately while
    // re-extracting in the background so there is zero harsh flash.
    val placeholder = stored?.colors?.copyOf() ?: fallbackPaletteFor(seed)
    return LookupResult(placeholder, exactMatch = false)
  }

  /**
   * Resolves the palette for `(peerId, avatarUrl)` once and caches it on disk.
   * If already cached for `avatarUrl`, returns immediately without touching disk/network/Palette.
   */
  fun resolvePaletteAsync(
    context: Context,
    peerId: String,
    peerName: String,
    avatarUrl: String,
    onResolved: ((IntArray) -> Unit)? = null,
  ) {
    val appCtx = context.applicationContext
    val cleanUrl = avatarUrl.trim()
    val seed = peerId.ifBlank { peerName }
    if (cleanUrl.isEmpty() || (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://"))) {
      if (peerId.isNotBlank()) {
        clearStoredEntry(appCtx, peerId.trim())
      }
      if (onResolved != null) {
        val fb = fallbackPaletteFor(seed)
        mainHandler.post { onResolved(fb) }
      }
      return
    }

    val key = cacheKey(peerId, cleanUrl)
    val stored = readStoredEntry(appCtx, key)
    if (stored != null && stored.url == cleanUrl && stored.version == PALETTE_VERSION) {
      if (onResolved != null) {
        val copy = stored.colors.copyOf()
        mainHandler.post { onResolved(copy) }
      }
      return
    }

    val flightKey = "$key|$cleanUrl"
    val shouldStartWorker: Boolean
    synchronized(inFlightLock) {
      val existing = inFlightCallbacks[flightKey]
      if (existing != null) {
        if (onResolved != null) existing.add(onResolved)
        shouldStartWorker = false
      } else {
        val list = ArrayList<(IntArray) -> Unit>()
        if (onResolved != null) list.add(onResolved)
        inFlightCallbacks[flightKey] = list
        shouldStartWorker = true
      }
    }
    if (!shouldStartWorker) return

    workerExecutor.execute {
      var extracted: IntArray? = null
      try {
        val bitmap = loadSmallBitmapForPalette(appCtx, cleanUrl)
        if (bitmap != null) {
          extracted = try {
            extractLuxuryPalette(bitmap, seed)
          } finally {
            if (!bitmap.isRecycled) bitmap.recycle()
          }
        } else {
          Log.w(TAG, "loadSmallBitmapForPalette returned null for key=$key url=$cleanUrl")
        }

        if (extracted != null) {
          writeStoredEntry(appCtx, key, cleanUrl, extracted)
          Log.i(TAG, "extracted & cached palette for key=$key colors=${colorsToHexList(extracted)}")
        }
      } catch (t: Throwable) {
        Log.w(TAG, "resolvePaletteAsync failed for key=$key: ${t.message}")
      } finally {
        val pending = synchronized(inFlightLock) {
          inFlightCallbacks.remove(flightKey)
        }
        val resultToDeliver = extracted ?: readStoredEntry(appCtx, key)?.colors ?: fallbackPaletteFor(seed)
        if (pending != null && pending.isNotEmpty()) {
          mainHandler.post {
            for (cb in pending) {
              try {
                cb(resultToDeliver.copyOf())
              } catch (_: Throwable) {
              }
            }
          }
        }
      }
    }
  }

  /**
   * Silently pre-extracts and caches palettes for friends/conversations that are not yet cached
   * (or whose profile picture URL changed), so even the very first call is 0ms instant.
   */
  fun prewarmPalettes(context: Context, entries: List<Pair<String, String>>) {
    val appCtx = context.applicationContext
    for ((peerId, avatarUrl) in entries) {
      val cleanUrl = avatarUrl.trim()
      if (peerId.isBlank() || cleanUrl.isEmpty()) continue
      if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) continue
      val key = cacheKey(peerId, cleanUrl)
      val stored = readStoredEntry(appCtx, key)
      if (stored != null && stored.url == cleanUrl && stored.version == PALETTE_VERSION) {
        continue
      }
      resolvePaletteAsync(appCtx, peerId, peerId, cleanUrl, onResolved = null)
    }
  }

  fun colorsToHexList(colors: IntArray): List<String> {
    return colors.map { c -> String.format("#%06X", 0xFFFFFF and c) }
  }

  /**
   * Loads a small circular-ready avatar bitmap from disk cache (`cacheDir/call_avatars/`) or
   * downloads once and caches it. Used by IncomingCallActivity & ActiveCallActivity for the
   * small circular profile avatar.
   */
  fun loadSmallAvatarBitmapAsync(
    context: Context,
    urlStr: String,
    targetPx: Int,
    onLoaded: (Bitmap) -> Unit,
  ) {
    val cleanUrl = urlStr.trim()
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) return
    val appCtx = context.applicationContext
    workerExecutor.execute {
      try {
        val dir = File(appCtx.cacheDir, "call_avatars")
        if (!dir.exists()) dir.mkdirs()
        val cacheFile = File(dir, "${sha256Short(cleanUrl)}.jpg")
        var bmp: Bitmap? = null
        if (cacheFile.exists() && cacheFile.length() > 0L) {
          bmp = decodeAvatarForDisplay(filePath = cacheFile.absolutePath, bytes = null, targetPx = targetPx)
        }
        if (bmp == null) {
          val fetchUrl = if (cleanUrl.contains("res.cloudinary.com") && cleanUrl.contains("/image/upload/") && !cleanUrl.contains("/image/upload/w_")) {
            cleanUrl.replaceFirst("/image/upload/", "/image/upload/w_256,h_256,c_fill,f_jpg,q_auto/")
          } else {
            cleanUrl
          }
          val bytes = downloadBytes(fetchUrl) ?: if (fetchUrl != cleanUrl) downloadBytes(cleanUrl) else null
          if (bytes != null && bytes.isNotEmpty()) {
            try {
              val tmp = File(dir, "${cacheFile.name}.tmp")
              FileOutputStream(tmp).use { it.write(bytes) }
              if (!tmp.renameTo(cacheFile)) {
                tmp.copyTo(cacheFile, overwrite = true)
                tmp.delete()
              }
            } catch (_: Throwable) {
            }
            bmp = decodeAvatarForDisplay(filePath = null, bytes = bytes, targetPx = targetPx)
          }
        }
        val finalBmp = bmp ?: return@execute
        mainHandler.post { onLoaded(finalBmp) }
      } catch (_: Throwable) {
      }
    }
  }

  private fun decodeAvatarForDisplay(filePath: String?, bytes: ByteArray?, targetPx: Int): Bitmap? {
    return try {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      if (filePath != null) BitmapFactory.decodeFile(filePath, bounds)
      else if (bytes != null) BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      val maxDim = max(bounds.outWidth, bounds.outHeight)
      var sample = 1
      val desired = max(128, targetPx)
      while (maxDim / (sample * 2) >= desired) sample *= 2
      val opts = BitmapFactory.Options().apply { inSampleSize = sample }
      if (filePath != null) BitmapFactory.decodeFile(filePath, opts)
      else if (bytes != null) BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
      else null
    } catch (_: Throwable) {
      null
    }
  }

  private fun sha256Short(input: String): String {
    return try {
      MessageDigest.getInstance("SHA-256")
        .digest(input.toByteArray(Charsets.UTF_8))
        .take(12)
        .joinToString("") { "%02x".format(it) }
    } catch (_: Throwable) {
      abs(input.hashCode()).toString()
    }
  }

  private fun existingAvatarCacheFile(context: Context, urlStr: String): File {
    val dir = File(context.cacheDir, "call_avatars")
    return File(dir, "${sha256Short(urlStr)}.jpg")
  }

  /**
   * For Cloudinary URLs, requests a tiny 128x128 JPEG thumbnail (~2-3 KB) instead of the full photo.
   * Explicitly specifies `f_jpg` so BitmapFactory always decodes reliably across all Android versions.
   */
  private fun toTinyThumbnailUrl(urlStr: String): String {
    if (!urlStr.contains("res.cloudinary.com") || !urlStr.contains("/image/upload/")) {
      return urlStr
    }
    if (urlStr.contains("/image/upload/w_")) return urlStr
    return urlStr.replaceFirst("/image/upload/", "/image/upload/w_128,h_128,c_fill,f_jpg,q_auto/")
  }

  private fun loadSmallBitmapForPalette(context: Context, urlStr: String): Bitmap? {
    // 1. Reuse already-cached avatar file on disk if present (0 network)
    val localFile = existingAvatarCacheFile(context, urlStr)
    if (localFile.exists() && localFile.length() > 0L) {
      decodeSampledBitmap(filePath = localFile.absolutePath, bytes = null)?.let { return it }
    }

    // 2. Otherwise fetch tiny thumbnail (with fallback to original URL if transformed URL fails)
    val fetchUrl = toTinyThumbnailUrl(urlStr)
    val bytes = downloadBytes(fetchUrl) ?: if (fetchUrl != urlStr) downloadBytes(urlStr) else null
    if (bytes == null || bytes.isEmpty()) return null
    val decoded = decodeSampledBitmap(filePath = null, bytes = bytes)
    if (decoded != null) return decoded
    if (fetchUrl != urlStr) {
      val origBytes = downloadBytes(urlStr) ?: return null
      return decodeSampledBitmap(filePath = null, bytes = origBytes)
    }
    return null
  }

  private fun downloadBytes(urlStr: String): ByteArray? {
    var conn: HttpURLConnection? = null
    return try {
      conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
        connectTimeout = 5000
        readTimeout = 5000
        instanceFollowRedirects = true
        doInput = true
        setRequestProperty("User-Agent", "ChatterAndroid/1.0")
      }
      conn.connect()
      val code = conn.responseCode
      if (code in 200..299) {
        val contentLen = conn.contentLength
        if (contentLen > MAX_IMAGE_BYTES) {
          Log.w(TAG, "downloadBytes skipped oversized image ($contentLen bytes) for $urlStr")
          return null
        }
        conn.inputStream.use { input ->
          val out = java.io.ByteArrayOutputStream()
          val buf = ByteArray(8192)
          var total = 0
          while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            if (total > MAX_IMAGE_BYTES) return null
            out.write(buf, 0, n)
          }
          out.toByteArray()
        }
      } else {
        Log.w(TAG, "downloadBytes HTTP $code for $urlStr")
        null
      }
    } catch (t: Throwable) {
      Log.w(TAG, "downloadBytes error for $urlStr: ${t.message}")
      null
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  private fun decodeSampledBitmap(filePath: String?, bytes: ByteArray?): Bitmap? {
    return try {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      if (filePath != null) {
        BitmapFactory.decodeFile(filePath, bounds)
      } else if (bytes != null) {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      }
      val maxDim = max(bounds.outWidth, bounds.outHeight)
      var sample = 1
      if (maxDim > 96) {
        while (maxDim / (sample * 2) >= 64) {
          sample *= 2
        }
      }
      val opts = BitmapFactory.Options().apply {
        inSampleSize = sample
        inPreferredConfig = Bitmap.Config.ARGB_8888
      }
      val raw = if (filePath != null) {
        BitmapFactory.decodeFile(filePath, opts)
      } else if (bytes != null) {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
      } else {
        null
      } ?: return null

      if (raw.width > 96 || raw.height > 96) {
        val scaled = Bitmap.createScaledBitmap(raw, 72, 72, true)
        if (scaled != raw) raw.recycle()
        scaled
      } else {
        raw
      }
    } catch (_: Throwable) {
      null
    }
  }

  /**
   * Uses AndroidX [Palette] (Median-Cut quantization) and applies perceptual HSL normalization
   * so every profile image yields a refined, harmonious 4-color luxury ambient gradient with
   * guaranteed top-header text contrast.
   */
  private fun extractLuxuryPalette(bitmap: Bitmap, seed: String): IntArray {
    // Run AndroidX Palette with its built-in black/white/extreme filter first so pure dark/white
    // backgrounds don't hijack dominant/vibrant swatches; fall back to unfiltered only if empty.
    var palette = Palette.from(bitmap)
      .maximumColorCount(16)
      .generate()

    var allSwatches = palette.swatches.sortedByDescending { it.population }
    if (allSwatches.isEmpty()) {
      palette = Palette.from(bitmap)
        .maximumColorCount(16)
        .clearFilters()
        .generate()
      allSwatches = palette.swatches.sortedByDescending { it.population }
    }
    if (allSwatches.isEmpty()) return fallbackPaletteFor(seed)

    // Pick a colorful dominant/primary candidate first
    val dominant = palette.dominantSwatch ?: allSwatches.first()
    val vibrant = palette.vibrantSwatch ?: palette.lightVibrantSwatch ?: palette.darkVibrantSwatch
    val muted = palette.mutedSwatch ?: palette.darkMutedSwatch ?: palette.lightMutedSwatch

    val primaryBase = pickMostExpressive(listOfNotNull(vibrant, dominant, muted), allSwatches)
    val primaryHsl = FloatArray(3).also { ColorUtils.colorToHSL(primaryBase, it) }
    val dominantHsl = FloatArray(3).also { ColorUtils.colorToHSL(dominant.rgb, it) }

    val isMonochrome = primaryHsl[1] < 0.08f && allSwatches.none { swatch ->
      val hsl = FloatArray(3)
      ColorUtils.colorToHSL(swatch.rgb, hsl)
      hsl[1] >= 0.12f && hsl[2] in 0.10f..0.90f
    }

    if (isMonochrome) {
      // Refined obsidian-to-silver luxury neutral palette for B&W / grayscale photos
      val baseHue = if (dominantHsl[1] > 0.02f) dominantHsl[0] else 220f
      val c0 = hslColor(baseHue, 0.12f, 0.09f)
      val c1 = hslColor(baseHue, 0.14f, 0.36f)
      val c2 = hslColor((baseHue + 28f) % 360f, 0.12f, 0.46f)
      val c3 = hslColor((baseHue + 12f) % 360f, 0.09f, 0.60f)
      return intArrayOf(c0, c1, c2, c3)
    }

    // Find a distinct secondary swatch with >= 24 degrees hue separation from primary
    val secondaryColor = findDistinctSecondary(primaryHsl[0], allSwatches, palette)
    val secondaryHsl = FloatArray(3)
    if (secondaryColor != null) {
      ColorUtils.colorToHSL(secondaryColor, secondaryHsl)
    } else {
      // Harmonious analogous shift (+34 deg) when photo is single-hue
      secondaryHsl[0] = (primaryHsl[0] + 34f) % 360f
      secondaryHsl[1] = clamp(primaryHsl[1] * 0.95f, 0.36f, 0.68f)
      secondaryHsl[2] = 0.50f
    }

    // Find a soft bottom mist swatch (prefer lightVibrant / lightMuted / secondary)
    val mistSource = palette.lightVibrantSwatch?.rgb
      ?: palette.lightMutedSwatch?.rgb
      ?: muted?.rgb
      ?: secondaryColor
      ?: primaryBase
    val mistHsl = FloatArray(3).also { ColorUtils.colorToHSL(mistSource, it) }

    // 1. topAnchor: Deep, dark atmospheric base tinted by dominant/primary hue (WCAG AAA white text)
    val anchorHue = if (dominantHsl[1] >= 0.10f) dominantHsl[0] else primaryHsl[0]
    val topAnchor = hslColor(
      h = anchorHue,
      s = clamp(max(dominantHsl[1], primaryHsl[1] * 0.6f), 0.24f, 0.48f),
      l = clamp(dominantHsl[2] * 0.26f, 0.08f, 0.14f),
    )

    // 2. primaryGlow: Rich, recognizable main color from the profile photo
    val primaryGlow = hslColor(
      h = primaryHsl[0],
      s = clamp(primaryHsl[1], 0.42f, 0.76f),
      l = clamp(primaryHsl[2], 0.38f, 0.53f),
    )

    // 3. secondaryAccent: Distinct secondary accent color from the profile photo
    val secondaryAccent = hslColor(
      h = secondaryHsl[0],
      s = clamp(secondaryHsl[1], 0.38f, 0.72f),
      l = clamp(secondaryHsl[2], 0.44f, 0.59f),
    )

    // 4. bottomMist: Soft luminous mist tinted with the photo's lighter accent
    val bottomMist = hslColor(
      h = if (mistHsl[1] >= 0.08f) mistHsl[0] else secondaryHsl[0],
      s = clamp(mistHsl[1] * 0.72f, 0.22f, 0.48f),
      l = clamp(mistHsl[2] * 0.85f + 0.12f, 0.54f, 0.68f),
    )

    return intArrayOf(topAnchor, primaryGlow, secondaryAccent, bottomMist)
  }

  private fun pickMostExpressive(
    preferred: List<Palette.Swatch>,
    all: List<Palette.Swatch>,
  ): Int {
    val hsl = FloatArray(3)
    for (s in preferred) {
      ColorUtils.colorToHSL(s.rgb, hsl)
      if (hsl[1] >= 0.18f && hsl[2] in 0.15f..0.82f) return s.rgb
    }
    var bestColor = preferred.firstOrNull()?.rgb ?: all.first().rgb
    var bestScore = -1f
    for (s in all) {
      ColorUtils.colorToHSL(s.rgb, hsl)
      val satScore = hsl[1]
      val lumPenalty = 1f - abs(hsl[2] - 0.5f) * 1.4f
      val popFactor = min(1f, s.population / 200f)
      val score = satScore * 0.65f + max(0f, lumPenalty) * 0.25f + popFactor * 0.10f
      if (score > bestScore) {
        bestScore = score
        bestColor = s.rgb
      }
    }
    return bestColor
  }

  private fun findDistinctSecondary(
    primaryHue: Float,
    allSwatches: List<Palette.Swatch>,
    palette: Palette,
  ): Int? {
    val candidates = buildList {
      palette.lightVibrantSwatch?.let { add(it) }
      palette.mutedSwatch?.let { add(it) }
      palette.darkVibrantSwatch?.let { add(it) }
      addAll(allSwatches)
    }
    val hsl = FloatArray(3)
    var best: Int? = null
    var bestScore = -1f
    for (swatch in candidates) {
      ColorUtils.colorToHSL(swatch.rgb, hsl)
      if (hsl[1] < 0.14f || hsl[2] < 0.12f || hsl[2] > 0.88f) continue
      val diff = hueDistance(primaryHue, hsl[0])
      if (diff >= 26f) {
        val harmony = 1f - abs(diff - 70f) / 180f // gently favor harmonious ~40-110 deg separations
        val score = hsl[1] * 0.5f + harmony * 0.5f
        if (score > bestScore) {
          bestScore = score
          best = swatch.rgb
        }
      }
    }
    return best
  }

  private fun hueDistance(h1: Float, h2: Float): Float {
    val d = abs(h1 - h2) % 360f
    return if (d > 180f) 360f - d else d
  }

  private fun hslColor(h: Float, s: Float, l: Float): Int {
    return ColorUtils.HSLToColor(floatArrayOf((h % 360f + 360f) % 360f, clamp(s, 0f, 1f), clamp(l, 0f, 1f)))
  }

  private fun clamp(v: Float, lo: Float, hi: Float): Float = max(lo, min(hi, v))
}

/**
 * Hardware-accelerated organic animated ambient mesh gradient backdrop for incoming and active calls.
 *
 * - Android 13+ (API 33+): Uses an AGSL [RuntimeShader] GPU fragment shader with 4 smoothly drifting
 *   soft radial color fields, top-header darkness preservation, and procedural blue-noise dithering
 *   for zero 8-bit OLED banding.
 * - Android 12 and below (API 24-32): Layered hardware-accelerated [RadialGradient] fields orbiting
 *   along gentle Lissajous paths + a subtle tileable monochrome noise [BitmapShader] for anti-banding.
 * - Throttled to ~30 fps, auto-pauses when detached/hidden/covered by video, and respects Android's
 *   Reduce Motion (`ANIMATOR_DURATION_SCALE == 0`).
 */
@DoNotStrip
class AmbientCallBackdropView(context: Context) : View(context) {

  companion object {
    private const val FRAME_INTERVAL_MS = 33L // ~30 fps: silky smooth for slow 16s drift, half GPU cost

    // AGSL fragment shader (Android 13+ / API 33+)
    private const val AGSL_MESH_SHADER = """
      uniform float2 uResolution;
      uniform float uTime;
      uniform float4 uColor0;
      uniform float4 uColor1;
      uniform float4 uColor2;
      uniform float4 uColor3;

      float hash12(float2 p) {
        float3 p3 = fract(float3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }

      half4 main(float2 fragCoord) {
        float2 uv = fragCoord / max(uResolution, float2(1.0, 1.0));
        float aspect = uResolution.x / max(uResolution.y, 1.0);

        // Fluid, visibly alive organic Lissajous drift (~6-8s graceful silk-like flow)
        float t = uTime;
        float2 p1 = float2(
          0.32 + 0.24 * sin(t * 0.85 + 0.4),
          0.56 + 0.18 * cos(t * 0.67 + 1.1)
        );
        float2 p2 = float2(
          0.74 + 0.22 * cos(t * 0.74 + 2.0),
          0.52 + 0.20 * sin(t * 0.62 + 0.6)
        );
        float2 p3 = float2(
          0.50 + 0.26 * sin(t * 0.56 + 3.2),
          0.84 + 0.14 * cos(t * 0.78 + 0.9)
        );

        // Subtle breathing field spread so colors visibly swell and glide
        float s1 = 2.6 + 0.45 * sin(t * 0.92);
        float s2 = 2.8 + 0.45 * cos(t * 0.81 + 1.3);
        float s3 = 2.2 + 0.35 * sin(t * 0.71 + 2.4);

        // Aspect-corrected smooth radial weights
        float2 d1 = (uv - p1) * float2(aspect, 1.0);
        float2 d2 = (uv - p2) * float2(aspect, 1.0);
        float2 d3 = (uv - p3) * float2(aspect, 1.0);

        float w1 = exp(-dot(d1, d1) * s1);
        float w2 = exp(-dot(d2, d2) * s2);
        float w3 = exp(-dot(d3, d3) * s3);

        // Start from deep dark atmospheric anchor
        float3 col = uColor0.rgb;
        col = mix(col, uColor1.rgb, clamp(w1 * 0.90, 0.0, 0.90));
        col = mix(col, uColor2.rgb, clamp(w2 * 0.84, 0.0, 0.84));
        col = mix(col, uColor3.rgb, clamp(w3 * 0.76, 0.0, 0.76));

        // Preserve deep atmospheric dark veil at the top 30% for effortless white typography contrast
        float topVeil = smoothstep(0.34, 0.0, uv.y);
        col = mix(col, uColor0.rgb * 0.92, topVeil * 0.64);

        // Subtle organic dithering to completely eliminate 8-bit OLED gradient banding
        float grain = (hash12(fragCoord) - 0.5) * 0.016;
        col = clamp(col + grain, 0.0, 1.0);

        return half4(half3(col), 1.0);
      }
    """

    @Volatile
    private var sharedNoiseBitmap: Bitmap? = null

    private fun getOrCreateNoiseBitmap(): Bitmap {
      sharedNoiseBitmap?.let { if (!it.isRecycled) return it }
      val size = 64
      val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
      val pixels = IntArray(size * size)
      var seed = 0x9E3779B9.toInt()
      for (i in pixels.indices) {
        seed = seed * 1664525 + 1013904223
        val v = (seed ushr 24) and 0xFF
        pixels[i] = Color.argb(6, v, v, v) // ultra-subtle ~2.3% grain
      }
      bmp.setPixels(pixels, 0, size, 0, 0, size, size)
      sharedNoiseBitmap = bmp
      return bmp
    }
  }

  private val currentColors = CallPaletteCache.fallbackPaletteFor("default")
  private var paletteAnimator: ValueAnimator? = null
  private val argbEvaluator = ArgbEvaluator()

  private var runtimeShader: RuntimeShader? = null
  private val shaderPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)

  // Legacy Canvas fallback paints (API 24-32)
  private val basePaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
  private val blobPaint1 = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
  private val blobPaint2 = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
  private val blobPaint3 = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
  private val topScrimPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
  private val noisePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    shader = BitmapShader(getOrCreateNoiseBitmap(), Shader.TileMode.REPEAT, Shader.TileMode.REPEAT)
  }
  private val blobMatrix1 = Matrix()
  private val blobMatrix2 = Matrix()
  private val blobMatrix3 = Matrix()
  private var legacyShadersDirty = true
  private var lastW = 0
  private var lastH = 0

  private var phaseSeconds = 0f
  private var lastTickUptimeMs = 0L
  private var externallyPaused = false
  private var windowVisible = true
  private var reduceMotion = false
  private var tickerRunning = false

  private val frameRunnable = object : Runnable {
    override fun run() {
      if (!shouldAnimate()) {
        tickerRunning = false
        return
      }
      val now = SystemClock.uptimeMillis()
      val dtMs = if (lastTickUptimeMs == 0L) FRAME_INTERVAL_MS else (now - lastTickUptimeMs).coerceIn(1L, 100L)
      lastTickUptimeMs = now
      phaseSeconds += dtMs / 1000f
      if (phaseSeconds > 6283f) phaseSeconds -= 6283f
      invalidate()
      postDelayed(this, FRAME_INTERVAL_MS)
    }
  }

  init {
    reduceMotion = isReduceMotionEnabled(context)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      try {
        val shader = RuntimeShader(AGSL_MESH_SHADER)
        runtimeShader = shader
        shaderPaint.shader = shader
      } catch (_: Throwable) {
        runtimeShader = null
      }
    }
  }

  private fun isReduceMotionEnabled(ctx: Context): Boolean {
    return try {
      val scale = Settings.Global.getFloat(ctx.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      scale == 0f
    } catch (_: Throwable) {
      false
    }
  }

  fun setPalette(colors: IntArray, animate: Boolean = true) {
    if (colors.size < 4) return
    paletteAnimator?.cancel()
    paletteAnimator = null

    val unchanged = (0..3).all { currentColors[it] == colors[it] }
    if (unchanged) return

    if (!animate || reduceMotion) {
      for (i in 0..3) currentColors[i] = colors[i]
      legacyShadersDirty = true
      invalidate()
      return
    }

    val startColors = currentColors.copyOf()
    val endColors = colors.copyOf(4)
    paletteAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = 650L
      interpolator = AccelerateDecelerateInterpolator()
      addUpdateListener { anim ->
        val f = anim.animatedValue as Float
        for (i in 0..3) {
          currentColors[i] = argbEvaluator.evaluate(f, startColors[i], endColors[i]) as Int
        }
        legacyShadersDirty = true
        invalidate()
      }
      start()
    }
  }

  fun setAnimationPaused(paused: Boolean) {
    if (externallyPaused == paused) return
    externallyPaused = paused
    syncTicker()
  }

  private fun shouldAnimate(): Boolean {
    return isAttachedToWindow &&
      windowVisible &&
      isShown &&
      visibility == VISIBLE &&
      !externallyPaused &&
      !reduceMotion
  }

  private fun syncTicker() {
    if (shouldAnimate()) {
      if (!tickerRunning) {
        tickerRunning = true
        lastTickUptimeMs = SystemClock.uptimeMillis()
        removeCallbacks(frameRunnable)
        post(frameRunnable)
      }
    } else {
      tickerRunning = false
      removeCallbacks(frameRunnable)
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    reduceMotion = isReduceMotionEnabled(context)
    syncTicker()
  }

  override fun onDetachedFromWindow() {
    paletteAnimator?.cancel()
    paletteAnimator = null
    tickerRunning = false
    removeCallbacks(frameRunnable)
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    windowVisible = (visibility == VISIBLE)
    syncTicker()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    syncTicker()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    lastW = w
    lastH = h
    legacyShadersDirty = true
  }

  override fun onDraw(canvas: Canvas) {
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 0f || h <= 0f) return

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && runtimeShader != null) {
      drawWithAgslShader(canvas, w, h)
    } else {
      drawWithLayeredCanvas(canvas, w, h)
    }
  }

  private fun drawWithAgslShader(canvas: Canvas, w: Float, h: Float) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val shader = runtimeShader ?: return
    shader.setFloatUniform("uResolution", w, h)
    shader.setFloatUniform("uTime", phaseSeconds)
    setColorUniform(shader, "uColor0", currentColors[0])
    setColorUniform(shader, "uColor1", currentColors[1])
    setColorUniform(shader, "uColor2", currentColors[2])
    setColorUniform(shader, "uColor3", currentColors[3])
    // Re-bind shader onto Paint each frame so Android 13-15 HWUI RecordingCanvas marks uniforms dirty!
    shaderPaint.shader = shader
    canvas.drawRect(0f, 0f, w, h, shaderPaint)
  }

  private fun setColorUniform(shader: RuntimeShader, name: String, color: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    shader.setFloatUniform(
      name,
      Color.red(color) / 255f,
      Color.green(color) / 255f,
      Color.blue(color) / 255f,
      1f,
    )
  }

  private fun rebuildLegacyShaders(w: Float, h: Float) {
    val maxDim = max(w, h)
    val c0 = currentColors[0]
    val c1 = currentColors[1]
    val c2 = currentColors[2]
    val c3 = currentColors[3]

    basePaint.color = c0

    blobPaint1.shader = RadialGradient(
      0f, 0f, maxDim * 0.62f,
      intArrayOf(
        ColorUtils.setAlphaComponent(c1, 224),
        ColorUtils.setAlphaComponent(c1, 128),
        ColorUtils.setAlphaComponent(c1, 0),
      ),
      floatArrayOf(0f, 0.52f, 1f),
      Shader.TileMode.CLAMP,
    )

    blobPaint2.shader = RadialGradient(
      0f, 0f, maxDim * 0.58f,
      intArrayOf(
        ColorUtils.setAlphaComponent(c2, 208),
        ColorUtils.setAlphaComponent(c2, 112),
        ColorUtils.setAlphaComponent(c2, 0),
      ),
      floatArrayOf(0f, 0.50f, 1f),
      Shader.TileMode.CLAMP,
    )

    blobPaint3.shader = RadialGradient(
      0f, 0f, maxDim * 0.68f,
      intArrayOf(
        ColorUtils.setAlphaComponent(c3, 188),
        ColorUtils.setAlphaComponent(c3, 96),
        ColorUtils.setAlphaComponent(c3, 0),
      ),
      floatArrayOf(0f, 0.50f, 1f),
      Shader.TileMode.CLAMP,
    )

    topScrimPaint.shader = android.graphics.LinearGradient(
      0f, 0f, 0f, h * 0.42f,
      intArrayOf(
        ColorUtils.setAlphaComponent(c0, 224),
        ColorUtils.setAlphaComponent(c0, 120),
        ColorUtils.setAlphaComponent(c0, 0),
      ),
      floatArrayOf(0f, 0.55f, 1f),
      Shader.TileMode.CLAMP,
    )

    legacyShadersDirty = false
  }

  private fun drawWithLayeredCanvas(canvas: Canvas, w: Float, h: Float) {
    if (legacyShadersDirty || lastW != width || lastH != height) {
      rebuildLegacyShaders(w, h)
    }

    val t = phaseSeconds
    val maxDim = max(w, h)
    val x1 = w * (0.32f + 0.24f * sin(t * 0.85f + 0.4f))
    val y1 = h * (0.56f + 0.18f * cos(t * 0.67f + 1.1f))
    val s1 = 1f + 0.12f * sin(t * 0.92f)

    val x2 = w * (0.74f + 0.22f * cos(t * 0.74f + 2.0f))
    val y2 = h * (0.52f + 0.20f * sin(t * 0.62f + 0.6f))
    val s2 = 1f + 0.12f * cos(t * 0.81f + 1.3f)

    val x3 = w * (0.50f + 0.26f * sin(t * 0.56f + 3.2f))
    val y3 = h * (0.84f + 0.14f * cos(t * 0.78f + 0.9f))
    val s3 = 1f + 0.10f * sin(t * 0.71f + 2.4f)

    canvas.drawRect(0f, 0f, w, h, basePaint)

    // Use canvas.translate/scale instead of RadialGradient.setLocalMatrix so HWUI always animates smoothly
    canvas.save()
    canvas.translate(x1, y1)
    canvas.scale(s1, s1)
    canvas.drawCircle(0f, 0f, maxDim * 0.62f, blobPaint1)
    canvas.restore()

    canvas.save()
    canvas.translate(x2, y2)
    canvas.scale(s2, s2)
    canvas.drawCircle(0f, 0f, maxDim * 0.58f, blobPaint2)
    canvas.restore()

    canvas.save()
    canvas.translate(x3, y3)
    canvas.scale(s3, s3)
    canvas.drawCircle(0f, 0f, maxDim * 0.68f, blobPaint3)
    canvas.restore()

    // Preserve deep dark top veil for effortless white header contrast
    canvas.drawRect(0f, 0f, w, h * 0.42f, topScrimPaint)

    // Ultra-subtle film grain dither to prevent 8-bit OLED banding
    canvas.drawRect(0f, 0f, w, h, noisePaint)
  }
}
