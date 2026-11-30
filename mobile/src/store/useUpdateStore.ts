import { Linking, Platform } from 'react-native';
import { create } from 'zustand';
import {
  downloadAndInstallApk,
  fetchLatestAppRelease,
  getInstalledAppInfo,
  installDownloadedApk,
  isUpdateForced,
  isUpdateNewer,
  openUnknownSourcesSettings,
  subscribeApkDownloadProgress,
  type InstalledAppInfo,
  type RemoteAppRelease,
} from '../lib/appUpdater';
import { useToastStore } from './useToastStore';

interface UpdateState {
  installedInfo: InstalledAppInfo | null;
  latestRelease: RemoteAppRelease | null;
  updateAvailable: boolean;
  forceUpdate: boolean;
  modalVisible: boolean;
  checking: boolean;
  downloading: boolean;
  progress: number;
  pendingApkPath: string | null;
  needsInstallPermission: boolean;
  errorMessage: string | null;
  lastCheckedAt: number;

  loadInstalledInfo: () => Promise<InstalledAppInfo>;
  checkForUpdates: (options?: { manual?: boolean }) => Promise<void>;
  startDownloadAndInstall: () => Promise<void>;
  resumeInstallAfterPermission: () => Promise<void>;
  openPermissionSettings: () => Promise<void>;
  dismissModal: () => void;
}

export const useUpdateStore = create<UpdateState>((set, get) => ({
  installedInfo: null,
  latestRelease: null,
  updateAvailable: false,
  forceUpdate: false,
  modalVisible: false,
  checking: false,
  downloading: false,
  progress: 0,
  pendingApkPath: null,
  needsInstallPermission: false,
  errorMessage: null,
  lastCheckedAt: 0,

  loadInstalledInfo: async () => {
    const existing = get().installedInfo;
    if (existing) return existing;
    const info = await getInstalledAppInfo();
    set({ installedInfo: info });
    return info;
  },

  checkForUpdates: async (options) => {
    const manual = Boolean(options?.manual);
    if (Platform.OS !== 'android') {
      if (manual) {
        useToastStore.getState().showToast('Automatic APK updates are for Android builds', 'info');
      }
      return;
    }

    const now = Date.now();
    if (!manual && now - get().lastCheckedAt < 10 * 60 * 1000) {
      return;
    }
    if (get().checking || get().downloading) return;

    set({ checking: true, errorMessage: null });
    try {
      const installed = await get().loadInstalledInfo();
      const release = await fetchLatestAppRelease(manual);
      const newer = isUpdateNewer(installed, release);
      const forced = newer ? isUpdateForced(installed, release) : false;

      set({
        installedInfo: installed,
        latestRelease: release,
        updateAvailable: newer,
        forceUpdate: forced,
        lastCheckedAt: Date.now(),
        modalVisible: newer ? true : get().modalVisible,
      });

      if (manual && !newer) {
        useToastStore.getState().showToast(
          `You are on the latest version (v${installed.versionName})`,
          'success'
        );
      }
    } catch {
      if (manual) {
        useToastStore.getState().showToast('Could not check GitHub Releases for updates', 'error');
      }
    } finally {
      set({ checking: false });
    }
  },

  startDownloadAndInstall: async () => {
    const { latestRelease, downloading, pendingApkPath, needsInstallPermission } = get();
    if (downloading || !latestRelease) return;

    if (pendingApkPath && needsInstallPermission) {
      await get().resumeInstallAfterPermission();
      return;
    }

    if (!latestRelease.apkUrl) {
      if (latestRelease.releaseUrl) {
        await Linking.openURL(latestRelease.releaseUrl);
      } else {
        set({ errorMessage: 'No APK asset found on this GitHub Release.' });
      }
      return;
    }

    set({
      downloading: true,
      progress: 0,
      errorMessage: null,
      needsInstallPermission: false,
    });

    const unsub = subscribeApkDownloadProgress((evt) => {
      if (typeof evt.progress === 'number') {
        set({ progress: evt.progress });
      }
    });

    try {
      const res = await downloadAndInstallApk(latestRelease.apkUrl, latestRelease.apkName);
      if (res.status === 'needs_permission') {
        set({
          pendingApkPath: res.filePath,
          needsInstallPermission: true,
          downloading: false,
          progress: 100,
        });
      } else {
        set({
          pendingApkPath: res.filePath,
          needsInstallPermission: false,
          downloading: false,
          progress: 100,
        });
      }
    } catch (err: any) {
      set({
        downloading: false,
        errorMessage: err?.message || 'Failed to download update APK',
      });
    } finally {
      unsub();
    }
  },

  resumeInstallAfterPermission: async () => {
    const { pendingApkPath } = get();
    if (!pendingApkPath) return;
    set({ errorMessage: null });
    try {
      const status = await installDownloadedApk(pendingApkPath);
      if (status === 'needs_permission') {
        set({ needsInstallPermission: true });
      } else {
        set({ needsInstallPermission: false });
      }
    } catch (err: any) {
      set({ errorMessage: err?.message || 'Could not launch APK installer' });
    }
  },

  openPermissionSettings: async () => {
    await openUnknownSourcesSettings();
  },

  dismissModal: () => {
    if (get().forceUpdate || get().downloading) return;
    set({ modalVisible: false });
  },
}));
