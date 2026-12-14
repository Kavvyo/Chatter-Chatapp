import '../lib/initLiveKit';
import React, { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, View, StyleSheet, Platform, NativeEventEmitter, NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { StatusBar } from 'expo-status-bar';
import { Stack, useRouter, useSegments } from 'expo-router';
import { enableFreeze } from 'react-native-screens';
import * as SplashScreen from 'expo-splash-screen';

enableFreeze(true);
import * as Linking from 'expo-linking';
import { NavigationBar } from 'expo-navigation-bar';
import * as SystemUI from 'expo-system-ui';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { useAuthStore } from '../store/useAuthStore';
import { useThemeStore } from '../store/useThemeStore';
import { callEngine } from '../lib/callEngine';
import { useCallStore } from '../store/useCallStore';
import { useChatStore } from '../store/useChatStore';
import { useFriendsStore } from '../store/useFriendsStore';
import { useStickerStore } from '../store/useStickerStore';
import { usePrivacyStore } from '../store/usePrivacyStore';
import { useNotesStore } from '../store/useNotesStore';
import { useToastStore } from '../store/useToastStore';
import {
  getActiveAppPreset,
  setAndroidNavigationBarAppearance,
  setScreenshotProtection,
} from '../lib/callAudio';
import { setupCallNotificationListeners } from '../lib/notifications';
import {
  consumePendingAutoClearBefore,
  consumePendingCallActions,
  consumePendingOpenChatPeerId,
  consumePendingPrewarmCall,
  isNativeCallEngineAvailable,
  isNativeCallUiAvailable,
  shouldBypassInitialBiometricLock,
  subscribeAutoClearTriggered,
  subscribeBackgroundMessageReceived,
  subscribeBackgroundVoiceDownloaded,
  subscribeNativeCallActions,
  subscribeNativeCallControls,
  subscribeNativeCallEnded,
  subscribeNativeCallHold,
  subscribeNativeCallStateChanged,
  subscribeNativeIncomingCalls,
  subscribeNativeNetworkChanged,
  subscribeOpenChatFromNotification,
} from '../lib/callPush';
import { axiosInstance } from '../lib/axios';
import { IncomingCallModal } from '../components/call/IncomingCallModal';
import { ActiveCallView } from '../components/call/ActiveCallView';
import { ThemedToast } from '../components/ui/ThemedToast';
import { ThemedAlertModal } from '../components/ui/ThemedAlertModal';
import { StickerImportModal } from '../components/ui/StickerImportModal';
import { BiometricLockOverlay } from '../components/ui/BiometricLockOverlay';
import { AppUpdateModal } from '../components/ui/AppUpdateModal';
import { GoogleKeepNotesApp } from '../components/notes/GoogleKeepNotesApp';
import { useUpdateStore } from '../store/useUpdateStore';

let rootLayoutMounted = false;
let headlessPrewarmInitialized = false;

function mapNativePayloadToPushCallData(payload: any) {
  return {
    from: payload.callerId,
    name: payload.callerName,
    avatar: payload.callerAvatar,
    callType: (payload.callType === 'audio' || payload.callType === 'voice'
      ? 'voice'
      : 'video') as 'voice' | 'video',
    roomName: payload.callId,
    token: payload.token || undefined,
    url: payload.url || undefined,
    signalToken: payload.signalToken || undefined,
    sentAt: payload.sentAt || payload.timestampMs,
    callerScreenshotPrivacy:
      typeof payload.callerScreenshotPrivacy === 'boolean'
        ? payload.callerScreenshotPrivacy
        : true,
  };
}

// Fallback headless prewarm bootstrap (only used on builds without Pure Native A1 engine;
// when isNativeCallEngineAvailable is true, Kotlin NativeLiveKitEngine pre-connects at t=0ms with zero JS boot).
if (Platform.OS === 'android' && !isNativeCallEngineAvailable && !headlessPrewarmInitialized) {
  headlessPrewarmInitialized = true;
  subscribeNativeIncomingCalls((payload: any) => {
    if (rootLayoutMounted || !payload) return;
    if (payload.action === 'cancel_prewarm' || payload.action === 'call_cancelled') {
      useCallStore.getState().handleRemoteCallCancelled(payload.callId || null);
      return;
    }
    if (payload.action === 'prewarm' && payload.callerId) {
      useCallStore.getState().prewarmIncomingCall(mapNativePayloadToPushCallData(payload));
    }
  });
  consumePendingPrewarmCall()
    .then((payload) => {
      if (payload?.callerId && !useCallStore.getState().callActive) {
        useCallStore.getState().prewarmIncomingCall(mapNativePayloadToPushCallData(payload));
      }
    })
    .catch(() => {});
}

/**
 * Isolated leaf component owning `useSegments()` so route transitions NEVER re-render
 * `RootLayout`, `<Stack>`, or global overlays (toasts, alerts, call modals).
 */
const AuthAndBackGuard = React.memo(function AuthAndBackGuard() {
  const authUser = useAuthStore((s) => s.authUser);
  const isCheckingAuth = useAuthStore((s) => s.isCheckingAuth);
  const autoClearChatsOnClose = usePrivacyStore((s) => s.autoClearChatsOnClose);
  const segments = useSegments();
  const router = useRouter();

  // Expo Go fallback: when native MainActivity hook is unavailable, clear chats on root back exit
  useEffect(() => {
    if (Platform.OS !== 'android' || !authUser?._id || !autoClearChatsOnClose || isNativeCallUiAvailable) {
      return undefined;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const segs = segments as string[];
      if (segs[0] === '(tabs)' && !router.canGoBack()) {
        const cutoffIso = new Date().toISOString();
        useChatStore.getState().clearAllChatsLocal(cutoffIso);
        axiosInstance.post('/messages/clear-all', { before: cutoffIso }).catch(() => {});
      }
      return false;
    });
    return () => sub.remove();
  }, [authUser?._id, autoClearChatsOnClose, segments, router]);

  // Auth routing protection
  useEffect(() => {
    if (isCheckingAuth) return;

    const currentSegments = segments as string[];
    const inAuthGroup = currentSegments[0] === '(auth)';

    if (!authUser) {
      if (!inAuthGroup) {
        router.replace('/(auth)/login' as any);
      }
    } else if (!authUser.isVerified) {
      if (currentSegments[1] !== 'verify') {
        router.replace('/(auth)/verify' as any);
      }
    } else if (inAuthGroup) {
      router.replace('/(tabs)' as any);
    } else if (currentSegments[0] === '(tabs)') {
      AsyncStorage.getItem('chatter_pending_image_chat_id')
        .then((pendingId) => {
          if (pendingId) {
            router.push({ pathname: '/chat/[id]' as any, params: { id: pendingId } });
          }
        })
        .catch(() => {});
    }
  }, [authUser, isCheckingAuth, segments, router]);

  return null;
});

export default function RootLayout() {
  const authUser = useAuthStore((s) => s.authUser);
  const checkAuth = useAuthStore((s) => s.checkAuth);
  const socket = useAuthStore((s) => s.socket);
  const theme = useThemeStore((s) => s.theme);
  const loadTheme = useThemeStore((s) => s.loadTheme);
  const biometricsEnabled = usePrivacyStore((s) => s.biometricsEnabled);
  const appPreset = usePrivacyStore((s) => s.appPreset);
  const notesVaultUnlocked = usePrivacyStore((s) => s.notesVaultUnlocked);
  const isPrivacyLoaded = usePrivacyStore((s) => s.isLoaded);
  const loadPrivacy = usePrivacyStore((s) => s.loadPrivacy);
  const unlockNotesToChatter = usePrivacyStore((s) => s.unlockNotesToChatter);
  const lockToNotesDisguise = usePrivacyStore((s) => s.lockToNotesDisguise);
  const setBiometricLocked = usePrivacyStore((s) => s.setBiometricLocked);
  const [isAppLocked, setIsAppLocked] = useState(false);
  const didInitBiometricRef = useRef(false);
  const backgroundedAtRef = useRef<number | null>(null);
  const biometricPromptActiveRef = useRef(false);
  const callActive = useCallStore((s) => s.callActive);
  const nativeCallActive = useCallStore((s) => s.nativeCallActive);
  const receivingCall = useCallStore((s) => s.receivingCall);
  const isCallActiveOrRinging = callActive || nativeCallActive || receivingCall;
  const isNotesModeActive = Platform.OS === 'android' && appPreset === 'notes';
  const showNotesDisguise = Boolean(
    isNotesModeActive && !notesVaultUnlocked && !isCallActiveOrRinging
  );
  const initializeSocketListeners = useCallStore((s) => s.initializeSocketListeners);
  const uninitializeSocketListeners = useCallStore((s) => s.uninitializeSocketListeners);
  const receivePushCall = useCallStore((s) => s.receivePushCall);
  const prewarmIncomingCall = useCallStore((s) => s.prewarmIncomingCall);
  const clearPreConnectCall = useCallStore((s) => s.clearPreConnectCall);
  const rejectCall = useCallStore((s) => s.rejectCall);
  const subscribeToMessages = useChatStore((s) => s.subscribeToMessages);
  const unSubscribeFromMessages = useChatStore((s) => s.unSubscribeFromMessages);
  const subscribeToFriendReqests = useFriendsStore((s) => s.subscribeToFriendReqests);
  const unSubscribeFromFriendReqests = useFriendsStore((s) => s.unSubscribeFromFriendReqests);
  const router = useRouter();

  // Load theme, privacy, stickers, and check authentication, immediately dismissing native splash screen.
  // When cold-booting directly into an accepted call, defer heavy non-call startup work
  // (stickers, update checks) so CPU, AsyncStorage, and cellular radio stay 100% focused on call connect.
  useEffect(() => {
    let deferredStartupTimer: ReturnType<typeof setTimeout> | null = null;
    if (Platform.OS === 'android' && getActiveAppPreset() === 'notes') {
      useNotesStore.getState().loadNotes();
      SplashScreen.hideAsync().catch(() => {});
    }
    Promise.all([loadTheme(), loadPrivacy()]).finally(() => {
      SplashScreen.hideAsync().catch(() => {});
    });
    checkAuth();

    const runDeferredStartup = () => {
      useStickerStore.getState().hydrateStickers();
      useUpdateStore.getState().loadInstalledInfo();
      useUpdateStore.getState().checkForUpdates();
    };

    const callStateNow = useCallStore.getState();
    if (Platform.OS === 'android') {
      shouldBypassInitialBiometricLock()
        .then((launchingForCall) => {
          const live = useCallStore.getState();
          if (launchingForCall || live.callActive || live.nativeCallActive || live.receivingCall) {
            deferredStartupTimer = setTimeout(runDeferredStartup, 4500);
          } else {
            runDeferredStartup();
          }
        })
        .catch(() => {
          runDeferredStartup();
        });
    } else if (callStateNow.callActive || callStateNow.receivingCall) {
      deferredStartupTimer = setTimeout(runDeferredStartup, 4500);
    } else {
      runDeferredStartup();
    }

    return () => {
      if (deferredStartupTimer) {
        clearTimeout(deferredStartupTimer);
      }
    };
  }, []);

  useEffect(() => {
    if (!isPrivacyLoaded) return;
    if (!didInitBiometricRef.current) {
      didInitBiometricRef.current = true;
      if (Platform.OS === 'android' && biometricsEnabled && appPreset !== 'notes') {
        shouldBypassInitialBiometricLock()
          .then((bypass) => {
            const callState = useCallStore.getState();
            if (!bypass && !callState.callActive && !callState.nativeCallActive && !callState.receivingCall) {
              setIsAppLocked(true);
            }
          })
          .catch(() => {
            const callState = useCallStore.getState();
            if (!callState.callActive && !callState.nativeCallActive && !callState.receivingCall) {
              setIsAppLocked(true);
            }
          });
      }
      return;
    }
    if (!biometricsEnabled || appPreset === 'notes') {
      setIsAppLocked(false);
    }
  }, [isPrivacyLoaded, biometricsEnabled, appPreset]);

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        if (!biometricPromptActiveRef.current) {
          backgroundedAtRef.current = Date.now();
        }
        return;
      }
      if (nextState === 'active') {
        useChatStore.getState().purgeExpiredLocalMessages();
        useChatStore.getState().hydrateBackgroundMessages();
        useChatStore.getState().hydrateBackgroundVoices();
        consumePendingAutoClearBefore().then((beforeIso) => {
          if (beforeIso) {
            useChatStore.getState().clearAllChatsLocal(beforeIso);
          }
        });
        const bgAt = backgroundedAtRef.current;
        backgroundedAtRef.current = null;
        if (authUser) {
          consumePendingCallActions().then((pending) => {
            pending.forEach((payload) => {
              if (payload?.callerId && payload.action === 'accept') {
                setIsAppLocked(false);
                receivePushCall(
                  {
                    from: payload.callerId,
                    name: payload.callerName,
                    avatar: payload.callerAvatar,
                    callType:
                      payload.callType === 'audio' || payload.callType === 'voice'
                        ? 'voice'
                        : 'video',
                    roomName: payload.callId,
                    token: payload.token || undefined,
                    url: payload.url || undefined,
                    signalToken: payload.signalToken || undefined,
                    sentAt: payload.sentAt || payload.timestampMs,
                    callerScreenshotPrivacy:
                      typeof payload.callerScreenshotPrivacy === 'boolean'
                        ? payload.callerScreenshotPrivacy
                        : true,
                  },
                  true
                );
              }
            });
          });
        }

        if (
          biometricPromptActiveRef.current ||
          isCallActiveOrRinging ||
          !bgAt ||
          Date.now() - bgAt < 1800
        ) {
          return;
        }
        Promise.all([
          AsyncStorage.getItem('chatter_pending_image_chat_id'),
          shouldBypassInitialBiometricLock(),
        ])
          .then(([pendingChat, bypassCall]) => {
            const liveCall = useCallStore.getState();
            if (pendingChat || bypassCall || liveCall.callActive || liveCall.nativeCallActive || liveCall.receivingCall) {
              return;
            }
            if (isNotesModeActive) {
              setIsAppLocked(false);
              lockToNotesDisguise();
            } else if (biometricsEnabled && authUser) {
              setIsAppLocked(true);
            }
          })
          .catch(() => {
            if (isNotesModeActive) {
              setIsAppLocked(false);
              lockToNotesDisguise();
            } else if (biometricsEnabled && authUser) {
              setIsAppLocked(true);
            }
          });
      }
    });
    return () => sub.remove();
  }, [biometricsEnabled, authUser, isCallActiveOrRinging, isNotesModeActive, lockToNotesDisguise]);

  // Keep privacy store & server presence synced with Biometric Lock / Notes Disguise state,
  // and mark any open chat as read ONLY once the user actually unlocks into Chatter!
  const isScreenObscured = Boolean(
    showNotesDisguise ||
      (Platform.OS === 'android' && authUser && biometricsEnabled && isAppLocked && !isCallActiveOrRinging)
  );
  useEffect(() => {
    setBiometricLocked(
      Boolean(Platform.OS === 'android' && authUser && biometricsEnabled && isAppLocked && !isCallActiveOrRinging)
    );
    const liveSocket = useAuthStore.getState().socket;
    const actuallyVisible = !isScreenObscured && AppState.currentState === 'active';
    if (liveSocket?.connected) {
      liveSocket.emit('appState', { foreground: actuallyVisible || nativeCallActive });
    }
    if (actuallyVisible) {
      const openPeerId = useChatStore.getState().selectedUser?._id;
      if (openPeerId) {
        useChatStore.getState().markMessageAsRead(openPeerId);
      }
    }
  }, [isScreenObscured, isAppLocked, authUser, biometricsEnabled, isCallActiveOrRinging, setBiometricLocked]);

  // Enforce Android FLAG_SECURE across the ENTIRE app at all times
  // (blocks screenshots, screen recording, screen sharing, and Recents thumbnails on every screen)
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    setScreenshotProtection(true);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setScreenshotProtection(true);
      }
    });
    return () => sub.remove();
  }, []);

  // Import WhatsApp sticker packs opened, shared (EXTRA_STREAM), or pushed via ENABLE_STICKER_PACK
  useEffect(() => {
    const stickerIntentModule = NativeModules.StickerIntentModule;

    const handleNativePayload = async (payload: any) => {
      if (!payload || !payload.type) return;
      await useStickerStore.getState().importStickerIntentPayload(payload);
    };

    if (Platform.OS === 'android' && stickerIntentModule) {
      // Register listener BEFORE consuming pending cold-start imports so no event can slip through
      const emitter = new NativeEventEmitter(stickerIntentModule);
      const nativeSub = emitter.addListener('onStickerIntent', handleNativePayload);

      stickerIntentModule
        .consumePendingImports?.()
        .then((list: any[]) => {
          if (Array.isArray(list)) {
            list.forEach((item) => handleNativePayload(item));
          }
        })
        .catch(() => {});

      return () => nativeSub.remove();
    }

    const handleIncomingUrl = async (incomingUrl: string | null) => {
      if (!incomingUrl) return;
      const lower = incomingUrl.toLowerCase();
      if (
        incomingUrl.startsWith('chatter://') ||
        (!incomingUrl.startsWith('content://') && !incomingUrl.startsWith('file://'))
      ) {
        return;
      }
      if (
        !lower.includes('wasticker') &&
        !lower.includes('.zip') &&
        !lower.includes('.webp') &&
        !incomingUrl.startsWith('content://')
      ) {
        return;
      }
      const res = await useStickerStore.getState().importFromExternalUri(incomingUrl);
      useToastStore.getState().showToast(res.message, res.ok ? 'success' : 'error');
    };

    Linking.getInitialURL().then(handleIncomingUrl).catch(() => {});
    const sub = Linking.addEventListener('url', ({ url }) => {
      handleIncomingUrl(url);
    });
    return () => sub.remove();
  }, []);

  // Mount native call & notification listeners IMMEDIATELY at frame 0 (never wait on authUser!)
  // so killed-app cold-start call accepts & background silent pre-connects start with 0ms delay.
  useEffect(() => {
    rootLayoutMounted = true;
    const toPushCallData = mapNativePayloadToPushCallData;

    const handleNativeCallAction = (payload: any) => {
      if (!payload?.callerId) return;
      if (payload.action === 'accept') {
        setIsAppLocked(false);
        receivePushCall(toPushCallData(payload), true);
      } else if (payload.action === 'decline') {
        clearPreConnectCall(payload.callId);
        rejectCall(payload.callerId, payload.callId || null);
      }
    };

    const handleNativeIncomingCall = (payload: any) => {
      if (!payload) return;
      if (payload.action === 'cancel_prewarm' || payload.action === 'call_cancelled' || payload.action === 'call_ended') {
        useCallStore.getState().handleRemoteCallCancelled(payload.callId || null, payload.action === 'call_ended');
        return;
      }
      if (!payload.callerId) return;
      const { shouldDisguiseCallsAsNotes } = require('../lib/notifications');
      const { isChatterForegroundVisible } = require('../store/usePrivacyStore');
      if (shouldDisguiseCallsAsNotes() && !isChatterForegroundVisible()) {
        const { showNativeIncomingCallUi } = require('../lib/callPush');
        showNativeIncomingCallUi({
          callerId: String(payload.callerId || ''),
          callerName: payload.callerName || 'Incoming Caller',
          callerAvatar: payload.callerAvatar || '',
          callType: payload.callType || 'video',
          callId: payload.callId || '',
          token: payload.token || '',
          url: payload.url || '',
          signalToken: payload.signalToken || '',
          sentAt: payload.sentAt || Date.now(),
          callerScreenshotPrivacy:
            typeof payload.callerScreenshotPrivacy === 'boolean'
              ? payload.callerScreenshotPrivacy
              : true,
        });
        return;
      }
      if (payload.action === 'prewarm') {
        prewarmIncomingCall(toPushCallData(payload));
        return;
      }
      receivePushCall(toPushCallData(payload), false);
    };

    const unsubNotif = setupCallNotificationListeners({
      onIncomingCallAction: (data, autoAccept) => {
        if (autoAccept) setIsAppLocked(false);
        receivePushCall(data, autoAccept);
      },
      onDeclineCallAction: (callerId) => {
        clearPreConnectCall();
        rejectCall(callerId);
      },
      onNewMessageNotificationTap: (senderId) => {
        if (senderId) {
          router.push(`/chat/${senderId}` as any);
        }
      },
    });

    const unsubNative = subscribeNativeCallActions(handleNativeCallAction);
    const unsubIncoming = subscribeNativeIncomingCalls(handleNativeIncomingCall);
    const unsubNativeState = subscribeNativeCallStateChanged((event) => {
      if (event.active) {
        setIsAppLocked(false);
      }
      useCallStore.getState().syncNativeCallState(event);
    });
    const unsubNativeEnded = subscribeNativeCallEnded((event) => {
      useCallStore.getState().handleNativeCallEnded(event);
    });
    const unsubControls = subscribeNativeCallControls((control) => {
      const callStore = useCallStore.getState();
      if (control === 'toggle_mic') {
        callStore.toggleMic();
      } else if (control === 'end_call') {
        callStore.leaveCall(true);
      }
    });
    const unsubHold = subscribeNativeCallHold((onHold) => {
      useCallStore.getState().setLocalCallHold(onHold);
    });
    const unsubNetwork = subscribeNativeNetworkChanged((event) => {
      callEngine.handleNetworkChange(event);
    });

    consumePendingCallActions().then((pending) => {
      pending.forEach(handleNativeCallAction);
    });

    return () => {
      rootLayoutMounted = false;
      unsubNotif?.();
      unsubNative();
      unsubIncoming();
      unsubNativeState();
      unsubNativeEnded();
      unsubControls();
      unsubHold();
      unsubNetwork();
    };
  }, []);

  // Auth-scoped native background message/voice hydration & notification chat deep-links
  useEffect(() => {
    if (!authUser) return;
    let deferredHydrateTimer: ReturnType<typeof setTimeout> | null = null;

    const runBackgroundHydration = () => {
      useFriendsStore.getState().getFriends(true).catch(() => {});
      useChatStore.getState().hydrateBackgroundMessages();
      useChatStore.getState().hydrateBackgroundVoices();
    };

    const callNow = useCallStore.getState();
    if (callNow.callActive || callNow.nativeCallActive) {
      deferredHydrateTimer = setTimeout(runBackgroundHydration, 3500);
    } else {
      runBackgroundHydration();
    }

    const unsubBgMsg = subscribeBackgroundMessageReceived((payload) => {
      useChatStore.getState().ingestNativeBackgroundMessage(payload);
    });
    const unsubBgVoice = subscribeBackgroundVoiceDownloaded((payload) => {
      useChatStore.getState().ingestNativeBackgroundVoice(payload);
    });
    const unsubOpenChat = subscribeOpenChatFromNotification((peerId) => {
      if (peerId) {
        router.push(`/chat/${peerId}` as any);
      }
    });
    const unsubAutoClear = subscribeAutoClearTriggered((beforeIso) => {
      useChatStore.getState().clearAllChatsLocal(beforeIso || new Date().toISOString());
      consumePendingAutoClearBefore().catch(() => {});
    });

    consumePendingOpenChatPeerId().then((peerId) => {
      if (peerId) {
        router.push(`/chat/${peerId}` as any);
      }
    });

    return () => {
      if (deferredHydrateTimer) {
        clearTimeout(deferredHydrateTimer);
      }
      unsubBgMsg();
      unsubBgVoice();
      unsubOpenChat();
      unsubAutoClear();
    };
  }, [authUser?._id]);

  // Periodically prune expired disappearing messages from memory & local storage
  useEffect(() => {
    if (!authUser?._id) return undefined;
    const timer = setInterval(() => {
      useChatStore.getState().purgeExpiredLocalMessages();
    }, 25000);
    return () => clearInterval(timer);
  }, [authUser?._id]);

  // Synchronize native Android window & gesture navigation bar background with theme (or Notes disguise)
  useEffect(() => {
    if (Platform.OS === 'android') {
      const targetBg = showNotesDisguise ? '#ffffff' : theme.base100;
      const targetDark = showNotesDisguise ? false : theme.isDark;
      try {
        SystemUI.setBackgroundColorAsync(targetBg).catch(() => {});
        setAndroidNavigationBarAppearance(targetBg, targetDark);
      } catch {
        // Safe fallback
      }
    }
  }, [theme, showNotesDisguise]);

  // Globally bind real-time socket listeners for calls, messages, and friend requests
  useEffect(() => {
    if (socket) {
      initializeSocketListeners(socket);
      subscribeToMessages();
      subscribeToFriendReqests();
    }
    return () => {
      uninitializeSocketListeners();
      unSubscribeFromMessages();
      unSubscribeFromFriendReqests();
    };
  }, [socket]);

  const handleUnlockFromNotes = () => {
    setIsAppLocked(false);
    unlockNotesToChatter();
  };

  const showBiometricOverlay = Boolean(
    Platform.OS === 'android' &&
      authUser &&
      biometricsEnabled &&
      isAppLocked &&
      !isCallActiveOrRinging &&
      !showNotesDisguise
  );

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <View style={[styles.root, { backgroundColor: showNotesDisguise ? '#ffffff' : theme.base100 }]}>
        <StatusBar style={showNotesDisguise ? 'dark' : theme.isDark ? 'light' : 'dark'} />
        <NavigationBar style={showNotesDisguise ? 'dark' : theme.isDark ? 'light' : 'dark'} />
        <AuthAndBackGuard />
        <Stack
          screenOptions={{
            headerShown: false,
            animation: 'ios_from_right',
            animationDuration: 230,
            freezeOnBlur: true,
            contentStyle: { backgroundColor: showNotesDisguise ? '#ffffff' : theme.base100 },
          }}
        >
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen name="(auth)" options={{ headerShown: false }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="chat/[id]" options={{ headerShown: false }} />
        </Stack>
        {showNotesDisguise && (
          <View style={styles.notesDisguiseOverlay}>
            <GoogleKeepNotesApp
              onUnlockToChatter={handleUnlockFromNotes}
              onPromptStateChange={(active) => {
                biometricPromptActiveRef.current = active;
              }}
            />
          </View>
        )}
        {receivingCall && <IncomingCallModal />}
        {callActive && <ActiveCallView />}
        {showBiometricOverlay && (
          <BiometricLockOverlay
            visible={true}
            onUnlock={() => setIsAppLocked(false)}
            onPromptStateChange={(active) => {
              biometricPromptActiveRef.current = active;
            }}
          />
        )}
        <ThemedToast />
        <ThemedAlertModal />
        {!showNotesDisguise && <StickerImportModal />}
        {!showNotesDisguise && <AppUpdateModal />}
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  notesDisguiseOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 900,
    elevation: 900,
    backgroundColor: '#ffffff',
  },
});
