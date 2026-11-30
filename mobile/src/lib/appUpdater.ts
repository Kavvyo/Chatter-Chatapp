import Constants from 'expo-constants';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import { axiosInstance } from './axios';

export interface InstalledAppInfo {
  packageName: string;
  versionName: string;
  versionCode: number;
}

export interface RemoteAppRelease {
  hasRelease: boolean;
  tagName?: string;
  versionName: string | null;
  versionCode: number | null;
  minVersion?: string | null;
  forceUpdate: boolean;
  apkUrl: string | null;
  apkName?: string;
  apkSize?: number;
  releaseNotes?: string;
  releaseUrl?: string | null;
  publishedAt?: string | null;
}

export interface ApkDownloadProgressEvent {
  progress: number;
  bytesWritten: number;
  totalBytes: number;
}

const nativeUpdater = Platform.OS === 'android' ? NativeModules.AppUpdaterModule : null;
const updaterEmitter = nativeUpdater ? new NativeEventEmitter(nativeUpdater) : null;

export function compareSemver(a?: string | null, b?: string | null): number {
  const parse = (v?: string | null) =>
    String(v || '0.0.0')
      .replace(/^v/i, '')
      .split('+')[0]
      .split('.')
      .map((n) => Number.parseInt(n.replace(/\D/g, ''), 10) || 0);

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export async function getInstalledAppInfo(): Promise<InstalledAppInfo> {
  const fallbackVersion = Constants.expoConfig?.version || '1.0.0';
  if (Platform.OS === 'android' && nativeUpdater?.getInstalledAppInfo) {
    try {
      const info = await nativeUpdater.getInstalledAppInfo();
      return {
        packageName: String(info?.packageName || 'com.kavindu.chatter'),
        versionName: String(info?.versionName || fallbackVersion),
        versionCode: Number(info?.versionCode || 1),
      };
    } catch {
      // Fallback below
    }
  }
  return {
    packageName: 'com.kavindu.chatter',
    versionName: fallbackVersion,
    versionCode: 1,
  };
}

export async function fetchLatestAppRelease(fresh = false): Promise<RemoteAppRelease> {
  const res = await axiosInstance.get<RemoteAppRelease>('/app/latest', {
    params: fresh ? { fresh: '1' } : undefined,
    timeout: 8000,
  });
  return res.data;
}

export function isUpdateNewer(installed: InstalledAppInfo, release: RemoteAppRelease): boolean {
  if (!release?.hasRelease || !release.versionName) return false;
  if (typeof release.versionCode === 'number' && release.versionCode > installed.versionCode) {
    return true;
  }
  return compareSemver(release.versionName, installed.versionName) > 0;
}

export function isUpdateForced(installed: InstalledAppInfo, release: RemoteAppRelease): boolean {
  if (release.forceUpdate) return true;
  if (release.minVersion && compareSemver(installed.versionName, release.minVersion) < 0) {
    return true;
  }
  return false;
}

export function formatApkSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function subscribeApkDownloadProgress(
  listener: (event: ApkDownloadProgressEvent) => void
): () => void {
  if (!updaterEmitter) return () => {};
  const sub = updaterEmitter.addListener('onApkDownloadProgress', (evt) => {
    listener(evt as ApkDownloadProgressEvent);
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export async function downloadAndInstallApk(
  apkUrl: string,
  fileName?: string
): Promise<{ status: 'installing' | 'needs_permission'; filePath: string }> {
  if (!nativeUpdater?.downloadAndInstallApk) {
    throw new Error('In-app APK installation is only supported in the Android app');
  }
  return nativeUpdater.downloadAndInstallApk(apkUrl, fileName ?? null);
}

export async function installDownloadedApk(
  filePath: string
): Promise<'installing' | 'needs_permission'> {
  if (!nativeUpdater?.installDownloadedApk) {
    throw new Error('Native installer unavailable');
  }
  return nativeUpdater.installDownloadedApk(filePath);
}

export async function canRequestPackageInstalls(): Promise<boolean> {
  if (!nativeUpdater?.canRequestPackageInstalls) return true;
  return nativeUpdater.canRequestPackageInstalls();
}

export async function openUnknownSourcesSettings(): Promise<void> {
  if (nativeUpdater?.openUnknownSourcesSettings) {
    await nativeUpdater.openUnknownSourcesSettings();
  }
}
