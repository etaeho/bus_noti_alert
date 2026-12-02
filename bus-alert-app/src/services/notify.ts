import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import type { OutgoingNotification } from '../core/decide';
import { appendHistory, type HistoryKind } from './storage';

/** 출발 알림 · 출발지 이탈 안내 (채널 ID 는 예전 버전과 같게 유지 — 사용자가 바꾼 소리·진동 설정 보존) */
export const CHANNEL_BUS = 'bus-arrival';
export const CHANNEL_RIDE = 'ride-alight';
/** 출퇴근 시간대 직전 "눌러서 안내 켜기" 예약 알림 (serviceArm.ts) */
export const CHANNEL_ARM = 'trip-arm';
/** 예전 "감시 시작 안내" 예약 알림 채널 — 새로 만들지 않고 이전 때 지운다 */
const LEGACY_CHANNEL_REMINDER = 'monitor-reminder';

/** 앱이 열려 있을 때도 배너/소리 표시 */
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

export async function setupNotificationChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(CHANNEL_BUS, {
    name: '출퇴근 안내',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 300, 200, 300],
    sound: 'default',
  });
  await Notifications.setNotificationChannelAsync(CHANNEL_RIDE, {
    name: '하차 알림',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 600, 300, 600, 300, 600],
    sound: 'default',
  });
  await Notifications.setNotificationChannelAsync(CHANNEL_ARM, {
    name: '출퇴근 안내 시작',
    description: '출퇴근 시간대 직전에 눌러서 출발 알림을 켜는 안내',
    importance: Notifications.AndroidImportance.DEFAULT,
    sound: 'default',
  });
}

export async function ensureNotificationPermission(): Promise<boolean> {
  const cur = await Notifications.getPermissionsAsync();
  if (cur.granted) return true;
  const req = await Notifications.requestPermissionsAsync();
  return req.granted;
}

export async function deliver(n: OutgoingNotification, channelId = CHANNEL_BUS): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    identifier: n.key.replace(/[^a-zA-Z0-9:_-]/g, '_'),
    content: {
      title: n.title,
      body: n.body,
      sound: 'default',
      priority: Notifications.AndroidNotificationPriority.MAX,
      data: { key: n.key },
    },
    trigger: Platform.OS === 'android' ? { channelId } : null,
  });
  await appendHistory({ kind: historyKind(n), title: n.title, body: n.body }).catch(() => {});
}

function historyKind(n: OutgoingNotification): HistoryKind {
  if (n.key.startsWith('commute-') || n.key.startsWith('depart-')) return 'commute';
  if (n.key === 'ride' || n.key.startsWith('ride:')) return 'ride';
  return 'start';
}

/**
 * 예전 버전이 감시 시작 시각마다 걸어 둔 주간 예약 알림 ("🕖 … 감시 시간입니다") 을 모두 취소한다.
 * 예전 코드(rescheduleReminders)는 identifier `reminder_<알림 id>_<요일>` · data `{ alarmId, reminder: true }` 로 예약했다.
 * 그 밖의 예약 알림은 건드리지 않는다. 취소한 개수를 돌려준다.
 */
export async function cancelLegacyReminders(): Promise<number> {
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const legacy = scheduled.filter((s) => {
    const data = (s.content?.data ?? {}) as { reminder?: unknown; alarmId?: unknown };
    return s.identifier.startsWith('reminder_') || (data.reminder === true && typeof data.alarmId === 'string');
  });
  await Promise.all(legacy.map((s) => Notifications.cancelScheduledNotificationAsync(s.identifier).catch(() => {})));
  if (Platform.OS === 'android') await Notifications.deleteNotificationChannelAsync(LEGACY_CHANNEL_REMINDER).catch(() => {});
  return legacy.length;
}
