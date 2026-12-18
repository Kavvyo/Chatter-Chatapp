import axios from 'axios';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { API_URL } from './config';

export const axiosInstance = axios.create({
  baseURL: API_URL,
  withCredentials: true,
  timeout: 25000,
});

const AUTH_COOKIE_KEY = 'auth_cookie';
const AUTH_COOKIE_JAR_KEY = 'auth_cookie_jar_v2';

let storedCookie: string | null = null;
let cookieJar: Record<string, string> = {};
let cookieHydrated = false;
let unauthorizedHandler: (() => void) | null = null;
let unauthorizedInFlight = false;

const isNodeSSR = Platform.OS === 'web' && typeof window === 'undefined';

const safeGetStorage = async (key: string): Promise<string | null> => {
  if (isNodeSSR) return null;
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
};

const safeSetStorage = async (key: string, value: string): Promise<void> => {
  if (isNodeSSR) return;
  try {
    await AsyncStorage.setItem(key, value);
  } catch {
    // ignore
  }
};

const safeRemoveStorage = async (key: string): Promise<void> => {
  if (isNodeSSR) return;
  try {
    await AsyncStorage.removeItem(key);
  } catch {
    // ignore
  }
};

/**
 * Splits a combined Set-Cookie header string without breaking on commas inside
 * HTTP dates (e.g. `Expires=Wed, 21 Oct 2026 07:28:00 GMT`).
 */
function splitSetCookieString(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inExpires = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!inExpires && raw.slice(i, i + 8).toLowerCase() === 'expires=') {
      inExpires = true;
    } else if (inExpires && ch === ';') {
      inExpires = false;
    } else if (!inExpires && ch === ',') {
      const piece = raw.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

const COOKIE_ATTR_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'samesite',
  'secure',
  'httponly',
  'priority',
  'partitioned',
]);

function mergeSetCookiesIntoJar(
  jar: Record<string, string>,
  setCookie: string | string[]
): Record<string, string> {
  const next = { ...jar };
  const rawList = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const rawEntry of rawList) {
    if (!rawEntry || typeof rawEntry !== 'string') continue;
    const entries = splitSetCookieString(rawEntry);
    for (const entry of entries) {
      const segments = entry.split(';').map((s) => s.trim()).filter(Boolean);
      if (segments.length === 0) continue;
      const first = segments[0];
      const eqIdx = first.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = first.slice(0, eqIdx).trim();
      const value = first.slice(eqIdx + 1).trim();
      if (!name || COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;

      let expired = value === '';
      for (let i = 1; i < segments.length; i++) {
        const seg = segments[i];
        const lower = seg.toLowerCase();
        if (lower.startsWith('max-age=')) {
          const secs = Number(seg.slice(8).trim());
          if (!Number.isNaN(secs) && secs <= 0) expired = true;
        } else if (lower.startsWith('expires=')) {
          const ts = Date.parse(seg.slice(8).trim());
          if (!Number.isNaN(ts) && ts <= Date.now()) expired = true;
        }
      }

      if (expired) {
        delete next[name];
      } else {
        next[name] = value;
      }
    }
  }
  return next;
}

function serializeCookieJar(jar: Record<string, string>): string | null {
  const entries = Object.entries(jar).filter(([k, v]) => Boolean(k) && v !== '');
  if (entries.length === 0) return null;
  return entries.map(([k, v]) => `${k}=${v}`).join('; ');
}

function parseLegacyCookieString(raw: string): Record<string, string> {
  const jar: Record<string, string> = {};
  const segments = raw.split(/[;,]/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!name || !value || COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
    jar[name] = value;
  }
  return jar;
}

async function ensureCookieHydrated(): Promise<void> {
  if (cookieHydrated) return;
  cookieHydrated = true;
  if (isNodeSSR) return;
  const rawJar = await safeGetStorage(AUTH_COOKIE_JAR_KEY);
  if (rawJar) {
    try {
      const parsed = JSON.parse(rawJar);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        cookieJar = parsed as Record<string, string>;
        storedCookie = serializeCookieJar(cookieJar);
        return;
      }
    } catch {
      // fall through to legacy key
    }
  }
  const legacy = await safeGetStorage(AUTH_COOKIE_KEY);
  if (legacy) {
    cookieJar = parseLegacyCookieString(legacy);
    storedCookie = serializeCookieJar(cookieJar) || legacy;
  }
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

const SKIP_401_PATHS = ['/auth/login', '/auth/signup', '/auth/verify', '/auth/logout', '/auth/check', '/auth/resend-otp'];

function shouldTriggerUnauthorized(url?: string): boolean {
  if (!url) return true;
  const normalized = String(url).toLowerCase();
  return !SKIP_401_PATHS.some((p) => normalized.includes(p));
}

// Request interceptor: attach Cookie + Authorization Bearer headers
axiosInstance.interceptors.request.use(
  async (config) => {
    await ensureCookieHydrated();
    if (storedCookie) {
      config.headers['Cookie'] = storedCookie;
    }
    const jwt = getCachedJwtTokenSync();
    if (jwt && !config.headers['Authorization']) {
      config.headers['Authorization'] = `Bearer ${jwt}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor: merge Set-Cookie into jar & handle 401 expiry cleanly
axiosInstance.interceptors.response.use(
  async (response) => {
    const setCookie = response.headers['set-cookie'];
    if (setCookie) {
      await ensureCookieHydrated();
      cookieJar = mergeSetCookiesIntoJar(cookieJar, setCookie);
      storedCookie = serializeCookieJar(cookieJar);
      if (storedCookie) {
        await Promise.all([
          safeSetStorage(AUTH_COOKIE_JAR_KEY, JSON.stringify(cookieJar)),
          safeSetStorage(AUTH_COOKIE_KEY, storedCookie),
        ]);
      } else {
        await Promise.all([
          safeRemoveStorage(AUTH_COOKIE_JAR_KEY),
          safeRemoveStorage(AUTH_COOKIE_KEY),
        ]);
      }
    }
    return response;
  },
  (error) => {
    const status = error?.response?.status;
    const reqUrl = error?.config?.url;
    if (status === 401 && unauthorizedHandler && !unauthorizedInFlight && shouldTriggerUnauthorized(reqUrl)) {
      unauthorizedInFlight = true;
      try {
        unauthorizedHandler();
      } finally {
        setTimeout(() => {
          unauthorizedInFlight = false;
        }, 2500);
      }
    }
    return Promise.reject(error);
  }
);

export const clearAuthCookie = async () => {
  storedCookie = null;
  cookieJar = {};
  cookieHydrated = true;
  await Promise.all([
    safeRemoveStorage(AUTH_COOKIE_KEY),
    safeRemoveStorage(AUTH_COOKIE_JAR_KEY),
  ]);
};

export const hasStoredAuthCookie = async (): Promise<boolean> => {
  if (Platform.OS === 'web') return true;
  await ensureCookieHydrated();
  return Boolean(storedCookie);
};

export const getStoredAuthCookie = async (): Promise<string | null> => {
  if (Platform.OS === 'web') return null;
  await ensureCookieHydrated();
  return storedCookie;
};

export const getCachedJwtTokenSync = (): string | null => {
  if (cookieJar.jwt) {
    try {
      return decodeURIComponent(cookieJar.jwt.trim());
    } catch {
      return cookieJar.jwt.trim();
    }
  }
  if (!storedCookie) return null;
  const match = storedCookie.match(/(?:^|[;,]\s*)jwt=([^;,\s]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
};
