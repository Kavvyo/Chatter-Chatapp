import axios from "axios";

const DEFAULT_GITHUB_REPO = "Kavvyo/Chatter-Chatapp";
const CACHE_TTL_MS = 3 * 60 * 1000;

let cachedReleasePayload = null;
let cachedAtMs = 0;

function extractVersionInfo(tag = "", name = "", apkName = "", body = "") {
  const semverRegex = /(?:^|[^\d])v?(\d+\.\d+(?:\.\d+)?)/i;

  let m = String(tag || "").match(semverRegex);
  if (!m) m = String(name || "").match(semverRegex);
  if (!m) m = String(apkName || "").match(semverRegex);
  if (!m) m = String(body || "").match(semverRegex);

  let versionName = m ? m[1] : null;
  if (!versionName) {
    const rawTag = String(tag || "").trim().replace(/^v/i, "");
    if (/\d/.test(rawTag)) {
      versionName = rawTag;
    }
  }

  let tagBuildCode = null;
  const buildMatch = `${tag} ${name} ${body}`.match(
    /(?:\+|code\s*:\s*|versionCode\s*:\s*|build\s*:\s*)(\d+)/i
  );
  if (buildMatch) {
    tagBuildCode = Number.parseInt(buildMatch[1], 10);
  }

  return { versionName: versionName || "1.0.0", tagBuildCode };
}

function parseReleaseMetadata(body = "") {
  const text = String(body || "");
  const codeMatch = text.match(/(?:^|\n)\s*(?:versionCode|code)\s*:\s*(\d+)\s*(?:\n|$)/i);
  const minVerMatch = text.match(/(?:^|\n)\s*minVersion\s*:\s*v?([0-9]+\.[0-9]+\.[0-9]+)\s*(?:\n|$)/i);
  const forceMatch =
    /(?:^|\n)\s*force\s*:\s*true\s*(?:\n|$)/i.test(text) || /\[force\]/i.test(text);

  const visibleNotes = text
    .replace(/^\s*(?:versionCode|code)\s*:\s*\d+\s*$/gim, "")
    .replace(/^\s*minVersion\s*:\s*v?[0-9.]+\s*$/gim, "")
    .replace(/^\s*force\s*:\s*(?:true|false)\s*$/gim, "")
    .replace(/\[force\]/gi, "")
    .trim();

  return {
    bodyVersionCode: codeMatch ? Number.parseInt(codeMatch[1], 10) : null,
    minVersion: minVerMatch ? minVerMatch[1] : null,
    forceUpdate: Boolean(forceMatch),
    releaseNotes: visibleNotes,
  };
}

export const getLatestAppRelease = async (req, res) => {
  try {
    // Allow explicit env override if ever needed without touching GitHub
    if (process.env.APP_LATEST_VERSION && process.env.APP_APK_URL) {
      return res.status(200).json({
        hasRelease: true,
        versionName: process.env.APP_LATEST_VERSION.replace(/^v/i, ""),
        versionCode: process.env.APP_LATEST_VERSION_CODE
          ? Number.parseInt(process.env.APP_LATEST_VERSION_CODE, 10)
          : null,
        minVersion: process.env.APP_MIN_VERSION || null,
        forceUpdate: process.env.APP_FORCE_UPDATE === "true",
        apkUrl: process.env.APP_APK_URL,
        apkName: "chatter-release.apk",
        apkSize: 0,
        releaseNotes: process.env.APP_RELEASE_NOTES || "",
        releaseUrl: process.env.APP_APK_URL,
        publishedAt: null,
      });
    }

    const bypassCache = req.query.fresh === "1";
    const now = Date.now();
    if (!bypassCache && cachedReleasePayload && now - cachedAtMs < CACHE_TTL_MS) {
      return res.status(200).json(cachedReleasePayload);
    }

    const repo = process.env.GITHUB_REPO || DEFAULT_GITHUB_REPO;
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Chatter-App-Updater",
    };
    if (process.env.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    }

    let release = null;
    try {
      const ghRes = await axios.get(
        `https://api.github.com/repos/${repo}/releases/latest`,
        {
          headers,
          timeout: 6000,
          validateStatus: (status) => status === 200 || status === 404,
        }
      );
      if (ghRes.status === 200 && ghRes.data) {
        release = ghRes.data;
      }
    } catch {
      // ignore and proceed to list fallback
    }

    const hasApk = (rel) =>
      Array.isArray(rel?.assets) &&
      rel.assets.some((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".apk"));

    // If /releases/latest 404s (e.g. marked as pre-release) or has no APK, fetch recent releases
    if (!release || !hasApk(release)) {
      try {
        const ghListRes = await axios.get(
          `https://api.github.com/repos/${repo}/releases?per_page=10`,
          {
            headers,
            timeout: 6000,
            validateStatus: (status) => status === 200 || status === 404,
          }
        );
        if (ghListRes.status === 200 && Array.isArray(ghListRes.data)) {
          const nonDraftWithApk = ghListRes.data.find((r) => !r.draft && hasApk(r));
          const nonDraftAny = ghListRes.data.find((r) => !r.draft);
          release = nonDraftWithApk || release || nonDraftAny || null;
        }
      } catch {
        // ignore
      }
    }

    if (!release) {
      const emptyPayload = {
        hasRelease: false,
        versionName: null,
        versionCode: null,
        apkUrl: null,
        releaseNotes: "",
        forceUpdate: false,
        minVersion: null,
      };
      cachedReleasePayload = emptyPayload;
      cachedAtMs = now;
      return res.status(200).json(emptyPayload);
    }

    const meta = parseReleaseMetadata(release.body || "");
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const apkAsset =
      assets.find((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".apk")) ||
      null;
    const { versionName, tagBuildCode } = extractVersionInfo(
      release.tag_name,
      release.name,
      apkAsset?.name,
      release.body
    );

    const payload = {
      hasRelease: Boolean(versionName),
      tagName: release.tag_name || versionName,
      versionName,
      versionCode: tagBuildCode ?? meta.bodyVersionCode,
      minVersion: meta.minVersion,
      forceUpdate: meta.forceUpdate,
      apkUrl: apkAsset?.browser_download_url || null,
      apkName: apkAsset?.name || `chatter-v${versionName}.apk`,
      apkSize: apkAsset?.size || 0,
      releaseNotes: meta.releaseNotes,
      releaseUrl: release.html_url || null,
      publishedAt: release.published_at || null,
    };

    cachedReleasePayload = payload;
    cachedAtMs = now;
    return res.status(200).json(payload);
  } catch (error) {
    console.error("Failed to check GitHub latest release:", error?.message || error);
    if (cachedReleasePayload) {
      return res.status(200).json(cachedReleasePayload);
    }
    return res.status(502).json({
      message: "Unable to check for updates right now",
    });
  }
};
