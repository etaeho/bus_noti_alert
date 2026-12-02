/**
 * 출퇴근 위치 서비스 "다시 켜기" 예약 알림 (C2)
 *
 * Android 12+ 는 앱이 백그라운드일 때 포그라운드 서비스를 새로 시작하지 못하고, expo-location 은
 * 앱 화면이 떠 있을 때만 위치 포그라운드 서비스를 시작한다. 그래서 시간대 밖에서 서비스를 끄면 다음
 * 시간대에는 사용자가 앱을 열어야 다시 켜진다 → 시간대 시작 15분 전에 정확한 시각(정확한 알람 권한
 * USE_EXACT_ALARM / SCHEDULE_EXACT_ALARM 이 있으면 setExactAndAllowWhileIdle) 로 알림을 띄우고,
 * 누르면 앱이 열리면서 서비스가 켜진다 (runtime.applyMonitoringChanges).
 *
 * 앞으로 7일치 구간 시작 시각을 'svc-arm-' 식별자로 예약해 두고, 앱을 열 때 · 경로를 바꿀 때 ·
 * 백그라운드 태스크(15분~) 가 돌 때 다시 맞춘다. 서비스가 켜지면 떠 있는 안내 알림은 지운다.
 */
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { hhmm } from '../core/commute';
import { nextArmTimes, SERVICE_LEAD_MS } from '../core/serviceSchedule';
import { CHANNEL_ARM, setupNotificationChannels } from './notify';
import { getServiceStyle, logError } from './storage';
import { getTrips } from './trips';

export const ARM_ID_PREFIX = 'svc-arm-';

/** 예약된 "안내 켜기" 알림을 지금 경로 설정에 맞게 다시 건다. 예약한 개수 */
export async function syncServiceArms(): Promise<number> {
  if (Platform.OS === 'web') return 0;
  try {
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    await Promise.all(
      scheduled
        .filter((s) => s.identifier.startsWith(ARM_ID_PREFIX))
        .map((s) => Notifications.cancelScheduledNotificationAsync(s.identifier).catch(() => {})),
    );
    const [np, bg] = await Promise.all([
      Notifications.getPermissionsAsync().catch(() => null),
      Location.getBackgroundPermissionsAsync().catch(() => null),
    ]);
    // 알림을 못 띄우거나 위치 "항상 허용"이 없으면 서비스도 못 켬 → 예약하지 않음
    if (!np?.granted || !bg?.granted) return 0;
    // 상시 방식이면 "안내 켜기" 예약 알림이 필요 없음
    if ((await getServiceStyle()) === 'always') return 0;

    if (Platform.OS === 'android') await setupNotificationChannels().catch(() => {});
    const trips = await getTrips();
    const arms = nextArmTimes(trips, Date.now());
    const label = (ids: string[]) =>
      ids
        .map((id) => trips.find((t) => t.id === id)?.label)
        .filter(Boolean)
        .join(' · ') || '출퇴근';
    for (const a of arms) {
      const windowStart = a.start + SERVICE_LEAD_MS;
      await Notifications.scheduleNotificationAsync({
        identifier: `${ARM_ID_PREFIX}${a.start}`,
        content: {
          title: `🚶 ${label(a.tripIds)} 안내를 켤까요?`,
          body: `눌러서 출발 알림 켜기 (${hhmm(windowStart)}~${hhmm(a.end)}). 안 눌러도 출발지를 벗어나면 경로를 알려 드려요.`,
          data: { svcArm: true },
          sound: 'default',
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: a.start,
          ...(Platform.OS === 'android' ? { channelId: CHANNEL_ARM } : {}),
        },
      });
    }
    return arms.length;
  } catch (e) {
    await logError('안내 켜기 예약', e);
    return 0;
  }
}

/** 서비스가 켜졌으면 떠 있는 "안내 켜기" 알림을 지운다 */
export async function dismissArmPrompts(): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const shown = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      shown
        .filter((n) => (n.request.content.data as { svcArm?: unknown } | undefined)?.svcArm)
        .map((n) => Notifications.dismissNotificationAsync(n.request.identifier).catch(() => {})),
    );
  } catch {
    // 무시
  }
}
