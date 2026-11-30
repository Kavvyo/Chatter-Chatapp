import React, { useEffect } from 'react';
import {
  ActivityIndicator,
  AppState,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Download, ShieldAlert, Sparkles } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import { canRequestPackageInstalls, formatApkSize } from '../../lib/appUpdater';

export const AppUpdateModal: React.FC = () => {
  const { theme } = useThemeStore();
  const {
    installedInfo,
    latestRelease,
    updateAvailable,
    forceUpdate,
    modalVisible,
    downloading,
    progress,
    pendingApkPath,
    needsInstallPermission,
    errorMessage,
    startDownloadAndInstall,
    resumeInstallAfterPermission,
    openPermissionSettings,
    dismissModal,
  } = useUpdateStore();

  useEffect(() => {
    if (Platform.OS !== 'android' || !needsInstallPermission || !pendingApkPath) {
      return undefined;
    }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        canRequestPackageInstalls().then((allowed) => {
          if (allowed) {
            resumeInstallAfterPermission();
          }
        });
      }
    });
    return () => sub.remove();
  }, [needsInstallPermission, pendingApkPath, resumeInstallAfterPermission]);

  if (!modalVisible || !updateAvailable || !latestRelease) return null;

  const currentVersion = installedInfo?.versionName || '1.0.0';
  const nextVersion = latestRelease.versionName || 'New';
  const sizeLabel = formatApkSize(latestRelease.apkSize);

  return (
    <Modal
      visible={modalVisible}
      transparent
      animationType="fade"
      onRequestClose={dismissModal}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
        >
          <View style={styles.headerRow}>
            <View style={[styles.iconCircle, { backgroundColor: theme.primary + '1f' }]}>
              <Sparkles size={22} color={theme.primary} />
            </View>
            <View style={styles.headerText}>
              <Text style={[styles.title, { color: theme.baseContent }]}>
                Update Available
              </Text>
              <Text style={[styles.versionLine, { color: theme.primary }]}>
                v{currentVersion} → v{nextVersion}
                {sizeLabel ? `  •  ${sizeLabel}` : ''}
              </Text>
            </View>
          </View>

          {latestRelease.releaseNotes ? (
            <ScrollView
              style={[styles.notesBox, { backgroundColor: theme.base100, borderColor: theme.base300 }]}
              showsVerticalScrollIndicator={false}
            >
              <Text style={[styles.notesText, { color: theme.baseContent }]}>
                {latestRelease.releaseNotes}
              </Text>
            </ScrollView>
          ) : (
            <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
              A newer release of Chatter is ready to download and install cleanly over your existing app.
            </Text>
          )}

          {downloading && (
            <View style={styles.progressSection}>
              <View style={[styles.progressTrack, { backgroundColor: theme.base300 }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      backgroundColor: theme.primary,
                      width: `${progress >= 0 ? Math.min(100, Math.max(4, progress)) : 50}%`,
                    },
                  ]}
                />
              </View>
              <Text style={[styles.progressText, { color: theme.baseContentMuted }]}>
                {progress >= 0 ? `Downloading update… ${progress}%` : 'Downloading update APK…'}
              </Text>
            </View>
          )}

          {needsInstallPermission && (
            <View
              style={[
                styles.permissionBox,
                { backgroundColor: '#f59e0b1a', borderColor: '#f59e0b55' },
              ]}
            >
              <ShieldAlert size={18} color="#f59e0b" />
              <Text style={[styles.permissionText, { color: theme.baseContent }]}>
                Tap below and allow &quot;Install unknown apps&quot; for Chatter to finish installing.
              </Text>
            </View>
          )}

          {errorMessage ? (
            <Text style={[styles.errorText, { color: theme.error }]}>{errorMessage}</Text>
          ) : null}

          <View style={styles.actionsRow}>
            {!forceUpdate && !downloading && (
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={dismissModal}
                style={[styles.laterBtn, { backgroundColor: theme.base300 }]}
              >
                <Text style={[styles.laterText, { color: theme.baseContent }]}>Later</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              activeOpacity={0.85}
              disabled={downloading}
              onPress={
                needsInstallPermission ? openPermissionSettings : startDownloadAndInstall
              }
              style={[
                styles.primaryBtn,
                { backgroundColor: theme.primary, opacity: downloading ? 0.75 : 1 },
              ]}
            >
              {downloading ? (
                <ActivityIndicator size="small" color={theme.primaryContent} />
              ) : (
                <Download size={17} color={theme.primaryContent} />
              )}
              <Text style={[styles.primaryText, { color: theme.primaryContent }]}>
                {downloading
                  ? 'Downloading…'
                  : needsInstallPermission
                  ? 'Allow & Install'
                  : pendingApkPath
                  ? 'Install Update'
                  : latestRelease.apkUrl
                  ? 'Download & Install'
                  : 'View on GitHub'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    borderRadius: 20,
    borderWidth: 1,
    padding: 20,
    gap: 14,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  iconCircle: {
    width: 44,
    height: 44,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
  },
  versionLine: {
    fontSize: 13,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  notesBox: {
    maxHeight: 150,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  notesText: {
    fontSize: 13,
    lineHeight: 19,
  },
  progressSection: {
    gap: 6,
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
  },
  progressText: {
    fontSize: 12,
    fontWeight: '600',
  },
  permissionBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 11,
    borderRadius: 12,
    borderWidth: 1,
  },
  permissionText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  errorText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 2,
  },
  laterBtn: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  laterText: {
    fontSize: 14,
    fontWeight: '700',
  },
  primaryBtn: {
    flex: 1,
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryText: {
    fontSize: 14,
    fontWeight: '700',
  },
});
