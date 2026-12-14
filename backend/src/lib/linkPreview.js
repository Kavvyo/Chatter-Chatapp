import dns from "node:dns/promises";
import net from "node:net";

const CACHE_TTL_HIT_MS = 30 * 60 * 1000;
const CACHE_TTL_MISS_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const MAX_HTML_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 3000;

const previewCache = new Map();

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === "::1" || normalized === "::") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (normalized.startsWith("fe80")) return true;
    if (normalized.startsWith("::ffff:")) {
      return isPrivateIpv4(normalized.slice(7));
    }
    return false;
  }
  return true;
}

async function assertPublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return null;
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) return null;
    return parsed;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      return null;
    }
  } catch {
    return null;
  }

  return parsed;
}

function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaContent(html, keys) {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(
        `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`,
        "i"
      ),
      new RegExp(
        `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`,
        "i"
      ),
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m?.[1]) {
        const decoded = decodeHtmlEntities(m[1]);
        if (decoded) return decoded;
      }
    }
  }
  return "";
}

function extractTitleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m?.[1] ? decodeHtmlEntities(m[1]) : "";
}

function resolveImageUrl(rawImg, baseUrl) {
  if (!rawImg) return "";
  try {
    const resolved = new URL(rawImg, baseUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return resolved.toString();
    }
  } catch {
    // ignore invalid image URL
  }
  return "";
}

function setCache(key, value, ttlMs) {
  if (previewCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey !== undefined) previewCache.delete(oldestKey);
  }
  previewCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export async function resolveLinkPreview(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || trimmed.length > 2048) return null;

  const normalizedInput = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const cached = previewCache.get(normalizedInput);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let currentUrl = await assertPublicUrl(normalizedInput);
  if (!currentUrl) return null;

  try {
    let response = null;
    for (let hop = 0; hop < 3; hop++) {
      response = await fetch(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; ChatterLinkPreview/1.0)",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) break;
        const nextUrl = await assertPublicUrl(new URL(location, currentUrl).toString());
        if (!nextUrl) {
          setCache(normalizedInput, null, CACHE_TTL_MISS_MS);
          return null;
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      setCache(normalizedInput, null, CACHE_TTL_MISS_MS);
      return null;
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      setCache(normalizedInput, null, CACHE_TTL_MISS_MS);
      return null;
    }

    const reader = response.body?.getReader();
    let html = "";
    if (reader) {
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let totalBytes = 0;
      while (totalBytes < MAX_HTML_BYTES) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          html += decoder.decode(value, { stream: true });
          if (html.includes("</head>")) break;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    } else {
      html = (await response.text()).slice(0, MAX_HTML_BYTES);
    }

    const title =
      extractMetaContent(html, ["og:title", "twitter:title"]) || extractTitleTag(html);
    const description = extractMetaContent(html, [
      "og:description",
      "twitter:description",
      "description",
    ]);
    const siteName =
      extractMetaContent(html, ["og:site_name"]) ||
      currentUrl.hostname.replace(/^www\./i, "");
    const rawImage = extractMetaContent(html, ["og:image", "twitter:image", "twitter:image:src"]);
    const image = resolveImageUrl(rawImage, currentUrl.toString());

    if (!title && !description && !image) {
      setCache(normalizedInput, null, CACHE_TTL_MISS_MS);
      return null;
    }

    const result = {
      url: currentUrl.toString(),
      domain: currentUrl.hostname.replace(/^www\./i, ""),
      siteName: siteName.slice(0, 64),
      title: title.slice(0, 140),
      description: description.slice(0, 220),
      image,
    };

    setCache(normalizedInput, result, CACHE_TTL_HIT_MS);
    return result;
  } catch {
    setCache(normalizedInput, null, CACHE_TTL_MISS_MS);
    return null;
  }
}
