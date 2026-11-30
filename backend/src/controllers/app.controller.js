import axios from "axios";

const DEFAULT_GITHUB_REPO = "Kavvyo/Chatter-Chatapp";
const CACHE_TTL_MS = 3 * 60 * 1000;

let cachedReleasePayload = null;
let cachedAtMs = 0;

function parseReleaseTag(rawTag = "") {
  const cleaned = String(rawTag).trim().replace(/^v/i, "");
  const [versionPart, buildPart] = cleaned.split("+");
  const versionName = (versionPart || "0.0.0").trim();
  const tagBuildCode = buildPart && /^\d+$/.test(buildPart.trim())
    ? Number.parseInt(buildPart.trim(), 10)
    : null;
  return { versionName, tagBuildCode };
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

    const ghRes = await axios.get(
      `https://api.github.com/repos/${repo}/releases/latest`,
      {
        headers,
        timeout: 6000,
        validateStatus: (status) => status === 200 || status === 404,
      }
    );

    if (ghRes.status === 404 || !ghRes.data) {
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

    const release = ghRes.data;
    const { versionName, tagBuildCode } = parseReleaseTag(release.tag_name || release.name || "");
    const meta = parseReleaseMetadata(release.body || "");
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const apkAsset =
      assets.find((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".apk")) ||
      null;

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
