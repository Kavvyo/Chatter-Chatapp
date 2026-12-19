import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { axiosInstance } from './axios';
import { dismissIncomingCallUi } from './callPush';

export const INCOMING_CALL_CHANNEL_ID = 'incoming_calls';
export const MISSED_CALLS_CHANNEL_ID = 'missed_calls';
export const CHAT_MESSAGES_CHANNEL_ID = 'chat_messages';
export const INCOMING_CALL_CATEGORY_ID = 'INCOMING_CALL';
export const ACTION_ACCEPT_CALL = 'ACCEPT_CALL';
export const ACTION_DECLINE_CALL = 'DECLINE_CALL';

let isConfigured = false;
let activeCallNotificationId: string | null = null;
let localNotificationsMuted = false;
let lastSyncedPushToken: string | null = null;
let lastSyncedFcmToken: string | null = null;
let lastSyncedExpoToken: string | null = null;
let pushRegistrationInFlight: Promise<string | null> | null = null;

export function areNotificationsMuted(): boolean {
  return localNotificationsMuted;
}

export function setLocalNotificationsMuted(muted: boolean): void {
  localNotificationsMuted = Boolean(muted);
  if (localNotificationsMuted && Platform.OS !== 'web') {
    Notifications.dismissAllNotificationsAsync().catch(() => {});
    dismissIncomingCallNotifications().catch(() => {});
  }
}

function isRunningInExpoGo(): boolean {
  return (
    Constants.appOwnership === 'expo' ||
    Constants.executionEnvironment === 'storeClient'
  );
}

/**
 * Configures notification display behavior, Android high-priority call channel,
 * and Accept/Decline interactive notification buttons.
 */
const NOTES_UPDATES_CHANNEL_ID = 'notes_updates';

export interface NotesNotificationCopy {
  title: string;
  body: string;
}

export const NOTES_MESSAGE_NOTIFICATION_VARIANTS: NotesNotificationCopy[] = [
  { title: 'Notes', body: 'Shared note updated' },
  { title: 'Notes', body: 'Checklist synced across devices' },
  { title: 'Notes', body: '2 items checked off in Daily Tasks' },
  { title: 'Notes', body: 'Quick note saved cleanly' },
  { title: 'Notes', body: 'New edit in Workspace Ideas' },
  { title: 'Notes', body: 'Pinned note has a new update' },
  { title: 'Notes', body: 'Folder sync completed' },
  { title: 'Notes', body: '1 item updated in Grocery List' },
  { title: 'Notes', body: 'Draft synced to Personal Notes' },
  { title: 'Notes', body: 'Cloud backup finished just now' },
  { title: 'Notes', body: 'Pinned checklist updated' },
  { title: 'Notes', body: 'Reminder note saved' },
  { title: 'Notes', body: 'Formatting updated in Reading List' },
  { title: 'Notes', body: '3 notes synced in background' },
];

export const NOTES_CALL_NOTIFICATION_VARIANTS: NotesNotificationCopy[] = [
  { title: 'Notes', body: 'Priority note reminder' },
  { title: 'Notes', body: 'Pinned checklist requires attention' },
  { title: 'Notes', body: 'Scheduled note alert: Review today' },
  { title: 'Notes', body: 'Reminder due in Daily Notes' },
  { title: 'Notes', body: 'Urgent note flagged for review' },
  { title: 'Notes', body: 'Shared checklist reminder triggered' },
  { title: 'Notes', body: 'Time-sensitive note update' },
  { title: 'Notes', body: 'Pinned task reminder active' },
];

let cachedAppPreset = 'chatter';
let cachedDisguiseNotificationsAsNotes = true;
let cachedDisguiseCallsAsNotes = false;
let notesMsgVariantCursor = 0;
let notesCallVariantCursor = 0;

export function setNotesNotificationPreferences(prefs: {
  appPreset?: string;
  disguiseNotificationsAsNotes?: boolean;
  disguiseCallsAsNotes?: boolean;
}) {
  if (typeof prefs.appPreset === 'string') {
    cachedAppPreset = prefs.appPreset;
  }
  if (typeof prefs.disguiseNotificationsAsNotes === 'boolean') {
    cachedDisguiseNotificationsAsNotes = prefs.disguiseNotificationsAsNotes;
  }
  if (typeof prefs.disguiseCallsAsNotes === 'boolean') {
    cachedDisguiseCallsAsNotes = prefs.disguiseCallsAsNotes;
  }
}

export function shouldDisguiseMessagesAsNotes(): boolean {
  return Platform.OS === 'android' && cachedAppPreset === 'notes' && cachedDisguiseNotificationsAsNotes;
}

export function shouldDisguiseCallsAsNotes(): boolean {
  return Platform.OS === 'android' && cachedAppPreset === 'notes' && cachedDisguiseCallsAsNotes;
}

export function pickNextNotesNotificationCopy(kind: 'message' | 'call'): NotesNotificationCopy {
  const pool =
    kind === 'call' ? NOTES_CALL_NOTIFICATION_VARIANTS : NOTES_MESSAGE_NOTIFICATION_VARIANTS;
  if (kind === 'call') {
    const idx = notesCallVariantCursor % pool.length;
    notesCallVariantCursor = (notesCallVariantCursor + 3) % pool.length;
    return pool[idx];
  }
  const idx = notesMsgVariantCursor % pool.length;
  notesMsgVariantCursor = (notesMsgVariantCursor + 5) % pool.length;
  return pool[idx];
}

export async function configureCallNotifications() {
  if (Platform.OS === 'web' || isConfigured) return;
  isConfigured = true;

  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      if (localNotificationsMuted) {
        return {
          shouldPlaySound: false,
          shouldSetBadge: false,
          shouldShowBanner: false,
          shouldShowList: false,
        };
      }
      const data = notification.request.content.data as any;
      const isCallPush = data?.type === 'incoming_call';
      // Suppress system banner if user is already looking at the foreground app (In-app IncomingCallModal handles it)
      if (isCallPush && AppState.currentState === 'active' && !shouldDisguiseCallsAsNotes()) {
        return {
          shouldPlaySound: false,
          shouldSetBadge: false,
          shouldShowBanner: false,
          shouldShowList: false,
        };
      }

      if (
        !data?.__notesDisguised &&
        ((data?.type === 'missed_call' && (shouldDisguiseCallsAsNotes() || shouldDisguiseMessagesAsNotes())) ||
          (data?.type === 'new_message' && shouldDisguiseMessagesAsNotes()))
      ) {
        const copy = pickNextNotesNotificationCopy(data?.type === 'missed_call' ? 'call' : 'message');
        Notifications.scheduleNotificationAsync({
          content: {
            title: copy.title,
            body: copy.body,
            sound: 'default',
            data: { type: 'notes_disguised_local', __notesDisguised: true },
          },
          trigger: null,
        }).catch(() => {});
        return {
          shouldPlaySound: false,
          shouldSetBadge: false,
          shouldShowBanner: false,
          shouldShowList: false,
        };
      }

      return {
        shouldPlaySound: true,
        shouldSetBadge: false,
        shouldShowBanner: true,
        shouldShowList: true,
      };
    },
  });

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(INCOMING_CALL_CHANNEL_ID, {
      name: 'Incoming Calls',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 1000, 800, 1000],
      lightColor: '#10b981',
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      bypassDnd: true,
      sound: 'default',
    }).catch(() => {});

    await Notifications.setNotificationChannelAsync(CHAT_MESSAGES_CHANNEL_ID, {
      name: 'Messages',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 150, 250],
      lightColor: '#10b981',
      sound: 'default',
    }).catch(() => {});

    await Notifications.setNotificationChannelAsync(MISSED_CALLS_CHANNEL_ID, {
      name: 'Missed Calls',
      importance: Notifications.AndroidImportance.DEFAULT,
      vibrationPattern: [0, 200, 120, 200],
      lightColor: '#ef4444',
      sound: 'default',
    }).catch(() => {});

    await Notifications.setNotificationChannelAsync(NOTES_UPDATES_CHANNEL_ID, {
      name: 'Note reminders & sync',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 180, 100, 180],
      lightColor: '#f59e0b',
      sound: 'default',
    }).catch(() => {});
  }

  await Notifications.setNotificationCategoryAsync(INCOMING_CALL_CATEGORY_ID, [
    {
      identifier: ACTION_DECLINE_CALL,
      buttonTitle: 'Decline',
      options: { isDestructive: true, opensAppToForeground: false },
    },
    {
      identifier: ACTION_ACCEPT_CALL,
      buttonTitle: 'Accept',
      options: { opensAppToForeground: true },
    },
  ]).catch(() => {});
}

/**
 * Registers for an Expo Push Token on physical standalone builds and syncs it to the backend
 * so incoming calls and messages can wake the device even when the app is closed or swiped away.
 * Safe to invoke on reconnect/foreground: no-ops once synced in the current session,
 * and retries cleanly if an earlier cold-start attempt failed offline.
 */
export async function registerAndSyncPushToken(force = false): Promise<string | null> {
  if (Platform.OS === 'web') return null;
  const androidNeedsFcmRetry = Platform.OS === 'android' && !lastSyncedFcmToken;
  if (!force && lastSyncedPushToken && !androidNeedsFcmRetry) return lastSyncedPushToken;
  if (pushRegistrationInFlight) return pushRegistrationInFlight;

  const task = (async (): Promise<string | null> => {
    try {
      await configureCallNotifications();

      const { status: existingStatus } = await Notifications.getPermissionsAsync();
      let finalStatus = existingStatus;
      if (existingStatus !== 'granted') {
        const { status } = await Notifications.requestPermissionsAsync();
        finalStatus = status;
      }

      // On Android, high-priority data-only FCM messages (`incoming_call`, `new_message`) still work
      // without POST_NOTIFICATIONS permission, so never abandon direct fcmToken sync when denied.
      if (finalStatus !== 'granted' && Platform.OS !== 'android') {
        return null;
      }

      // Expo SDK 53+ removed remote Android push token support inside Expo Go container;
      // standalone/dev builds generate valid FCM-backed Expo Push Tokens.
      if (!Device.isDevice || (isRunningInExpoGo() && Platform.OS === 'android')) {
        return null;
      }

      const projectId =
        Constants.expoConfig?.extra?.eas?.projectId ||
        Constants.easConfig?.projectId;

      const [expoRes, deviceRes] = await Promise.allSettled([
        projectId && finalStatus === 'granted'
          ? Notifications.getExpoPushTokenAsync({ projectId })
          : Promise.resolve(null),
        Platform.OS === 'android' ? Notifications.getDevicePushTokenAsync() : Promise.resolve(null),
      ]);

      const expoPushToken =
        expoRes.status === 'fulfilled' && expoRes.value?.data
          ? String(expoRes.value.data)
          : '';
      const fcmToken =
        deviceRes.status === 'fulfilled' &&
        deviceRes.value?.type === 'android' &&
        typeof deviceRes.value?.data === 'string'
          ? deviceRes.value.data.trim()
          : '';

      const needsUpload =
        force ||
        (Boolean(fcmToken) && fcmToken !== lastSyncedFcmToken) ||
        (Boolean(expoPushToken) && expoPushToken !== lastSyncedExpoToken);

      if ((expoPushToken || fcmToken) && needsUpload) {
        const body: { expoPushToken?: string; fcmToken?: string } = {};
        if (expoPushToken) body.expoPushToken = expoPushToken;
        if (fcmToken) body.fcmToken = fcmToken;
        await axiosInstance.put('/auth/push-token', body);
        if (fcmToken) lastSyncedFcmToken = fcmToken;
        if (expoPushToken) lastSyncedExpoToken = expoPushToken;
        lastSyncedPushToken = lastSyncedFcmToken || lastSyncedExpoToken;
        return lastSyncedPushToken;
      }
      if (lastSyncedFcmToken || lastSyncedExpoToken) {
        lastSyncedPushToken = lastSyncedFcmToken || lastSyncedExpoToken;
        return lastSyncedPushToken;
      }
    } catch (err) {
      console.warn('[Notifications] Push registration skipped:', err);
    }

    return null;
  })();

  pushRegistrationInFlight = task;
  try {
    return await task;
  } finally {
    if (pushRegistrationInFlight === task) {
      pushRegistrationInFlight = null;
    }
  }
}

export async function clearSyncedPushToken() {
  lastSyncedPushToken = null;
  lastSyncedFcmToken = null;
  lastSyncedExpoToken = null;
  if (Platform.OS === 'web') return;
  try {
    await axiosInstance.put(
      '/auth/push-token',
      { expoPushToken: '', fcmToken: '' },
      { timeout: 3500 }
    );
  } catch {
    // Ignore on logout failure
  }
}

/**
 * Displays a local high-priority call notification when Socket.IO receives an incoming call
 * while the app is minimized or screen-locked.
 */
export async function presentIncomingCallLocalNotification(data: {
  roomName: string;
  from: string;
  name?: string;
  avatar?: string;
  callType?: 'voice' | 'video';
  token?: string | null;
  url?: string | null;
}) {
  if (Platform.OS === 'web' || localNotificationsMuted) return;

  try {
    await configureCallNotifications();
    await dismissIncomingCallNotifications();

    const disguiseAsNotes = shouldDisguiseCallsAsNotes();
    const notesCopy = disguiseAsNotes ? pickNextNotesNotificationCopy('call') : null;
    const isVoice = data.callType === 'voice';
    const id = await Notifications.scheduleNotificationAsync({
      content: {
        title: notesCopy ? notesCopy.title : data.name || 'Incoming Call',
        body: notesCopy
          ? notesCopy.body
          : isVoice
            ? 'Incoming Chatter voice call'
            : 'Incoming Chatter video call',
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.MAX,
        categoryIdentifier: disguiseAsNotes ? undefined : INCOMING_CALL_CATEGORY_ID,
        sticky: !disguiseAsNotes,
        data: {
          type: disguiseAsNotes ? 'notes_call_disguise' : 'incoming_call',
          roomName: data.roomName,
          from: data.from,
          name: data.name || 'Incoming Caller',
          avatar: data.avatar || '',
          callType: data.callType || 'video',
          token: data.token || '',
          url: data.url || '',
        },
      },
      trigger: null,
    });

    activeCallNotificationId = id;
  } catch {
    // Ignore if notifications disabled
  }
}

export async function dismissIncomingCallNotifications() {
  if (Platform.OS === 'web') return;
  dismissIncomingCallUi();
  try {
    if (activeCallNotificationId) {
      await Notifications.dismissNotificationAsync(activeCallNotificationId);
      activeCallNotificationId = null;
    }
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .filter((n) => {
          const t = (n.request.content.data as any)?.type;
          return t === 'incoming_call' || t === 'notes_call_disguise';
        })
        .map((n) => Notifications.dismissNotificationAsync(n.request.identifier).catch(() => {}))
    );
  } catch {
    // Ignore
  }
}

const handledResponseIds = new Set<string>();
const MAX_HANDLED_RESPONSE_IDS = 120;

function markResponseHandled(notifId: string) {
  if (handledResponseIds.size >= MAX_HANDLED_RESPONSE_IDS) {
    const oldest = handledResponseIds.values().next().value;
    if (oldest) handledResponseIds.delete(oldest);
  }
  handledResponseIds.add(notifId);
}

/**
 * Attaches listeners for incoming call notification taps / Accept / Decline actions,
 * including cold-start launches when the app was closed.
 */
export function setupCallNotificationListeners(handlers: {
  onIncomingCallAction: (data: any, autoAccept: boolean) => void;
  onDeclineCallAction: (callerId: string) => void;
  onNewMessageNotificationTap?: (senderId: string) => void;
}) {
  if (Platform.OS === 'web') return () => {};

  configureCallNotifications().catch(() => {});

  const processResponse = (response: Notifications.NotificationResponse | null) => {
    if (!response) return;
    const notifId = response.notification.request.identifier;
    if (handledResponseIds.has(notifId)) return;

    const data = response.notification.request.content.data as any;
    if (data?.type === 'notes_disguised_local') {
      markResponseHandled(notifId);
      Notifications.dismissNotificationAsync(notifId).catch(() => {});
      return;
    }

    if (data?.type === 'notes_call_disguise') {
      markResponseHandled(notifId);
      Notifications.dismissNotificationAsync(notifId).catch(() => {});
      // Never leak Chatter call UI while Notes disguise vault is still locked;
      // if already unlocked inside Chatter, hand off cleanly to the call flow.
      try {
        const { isChatterForegroundVisible } = require('../store/usePrivacyStore');
        if (isChatterForegroundVisible('active') && data.roomName && data.from) {
          handlers.onIncomingCallAction(data, false);
        }
      } catch {
        // ignore
      }
      return;
    }

    if (data?.type === 'new_message' || data?.type === 'missed_call') {
      markResponseHandled(notifId);
      Notifications.dismissNotificationAsync(notifId).catch(() => {});
      const senderId = data.senderId ? String(data.senderId) : data.from ? String(data.from) : '';
      if (senderId) {
        handlers.onNewMessageNotificationTap?.(senderId);
      }
      return;
    }

    if (!data || data.type !== 'incoming_call') return;

    markResponseHandled(notifId);
    dismissIncomingCallNotifications();

    const actionId = response.actionIdentifier;
    if (actionId === ACTION_DECLINE_CALL) {
      if (data.from) handlers.onDeclineCallAction(data.from);
    } else if (actionId === ACTION_ACCEPT_CALL) {
      handlers.onIncomingCallAction(data, true);
    } else {
      handlers.onIncomingCallAction(data, false);
    }
  };

  // Cold-start launch from killed state
  try {
    const lastResponse = Notifications.getLastNotificationResponse();
    if (lastResponse) {
      processResponse(lastResponse);
      Notifications.clearLastNotificationResponse();
    }
  } catch {
    // Ignore
  }

  const responseSub = Notifications.addNotificationResponseReceivedListener((response) => {
    processResponse(response);
  });

  return () => {
    responseSub.remove();
  };
}
