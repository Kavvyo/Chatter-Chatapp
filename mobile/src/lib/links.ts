import { Linking } from 'react-native';
import { axiosInstance } from './axios';

export interface TextSegment {
  type: 'text' | 'link';
  text: string;
  url?: string;
}

export interface LinkPreviewData {
  url: string;
  domain: string;
  siteName: string;
  title: string;
  description: string;
  image: string;
}

// Matches https://..., http://..., www...., or bare domain.tld(/path) avoiding email addresses
const URL_REGEX =
  /(?:^|[\s(\[{"'])((?:https?:\/\/|www\.)[^\s<>"']+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|io|co|app|dev|ai|me|tv|gg|ly|be|in|uk|us|ca|de|fr|jp|au|info|biz|xyz|live|shop|site|online|tech|cloud|link|page|news|blog)(?:\/[^\s<>"']*)?)/gi;

const TRAILING_PUNCT_RE = /[.,;:!?'"]+$/;

function stripTrailingPunctuation(raw: string): { clean: string; trailing: string } {
  let clean = raw;
  let trailing = '';

  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if (TRAILING_PUNCT_RE.test(last)) {
      trailing = last + trailing;
      clean = clean.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      const openCount = (clean.match(new RegExp(`\\${open}`, 'g')) || []).length;
      const closeCount = (clean.match(new RegExp(`\\${last}`, 'g')) || []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        clean = clean.slice(0, -1);
        continue;
      }
    }
    break;
  }

  return { clean, trailing };
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function parseTextWithLinks(text: string): TextSegment[] {
  if (!text) return [];
  const segments: TextSegment[] = [];
  let lastIndex = 0;

  URL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_REGEX.exec(text)) !== null) {
    const fullMatch = match[0];
    const candidate = match[1];
    const leadLen = fullMatch.length - candidate.length;
    const matchStart = match.index + leadLen;

    // Skip if preceded by '@' (email address like user@gmail.com)
    if (matchStart > 0 && text[matchStart - 1] === '@') {
      continue;
    }

    const { clean, trailing } = stripTrailingPunctuation(candidate);
    if (!clean) continue;

    if (matchStart > lastIndex) {
      segments.push({ type: 'text', text: text.slice(lastIndex, matchStart) });
    }

    segments.push({
      type: 'link',
      text: clean,
      url: normalizeUrl(clean),
    });

    if (trailing) {
      segments.push({ type: 'text', text: trailing });
    }

    lastIndex = matchStart + candidate.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return segments.length > 0 ? segments : [{ type: 'text', text }];
}

export function extractFirstUrl(text?: string | null): string | null {
  if (!text) return null;
  const segments = parseTextWithLinks(text);
  const first = segments.find((seg) => seg.type === 'link' && seg.url);
  return first?.url ?? null;
}

export async function openExternalUrl(url: string): Promise<boolean> {
  try {
    const normalized = normalizeUrl(url);
    await Linking.openURL(normalized);
    return true;
  } catch {
    return false;
  }
}

const previewCache = new Map<string, LinkPreviewData | null>();
const inFlightPreviews = new Map<string, Promise<LinkPreviewData | null>>();

export function getCachedLinkPreview(url: string): LinkPreviewData | null | undefined {
  return previewCache.get(normalizeUrl(url));
}

export async function fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
  const normalized = normalizeUrl(url);
  if (previewCache.has(normalized)) {
    return previewCache.get(normalized) ?? null;
  }

  const existing = inFlightPreviews.get(normalized);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const res = await axiosInstance.get<{ preview: LinkPreviewData | null }>(
        '/messages/link-preview',
        { params: { url: normalized } }
      );
      const preview = res.data?.preview ?? null;
      previewCache.set(normalized, preview);
      return preview;
    } catch {
      previewCache.set(normalized, null);
      return null;
    } finally {
      inFlightPreviews.delete(normalized);
    }
  })();

  inFlightPreviews.set(normalized, promise);
  return promise;
}
