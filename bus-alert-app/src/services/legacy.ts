/**
 * 예전 "시간대 버스 알림" → 출퇴근 안내 이전 (앱 시작 시 1번, 깃발로 다시 하지 않음)
 *  - 저장된 버스 알림(busalert:alarms:v1)과 회차 상태(busalert:alarmState:v1)를 지운다
 *  - 예전 코드가 걸어 둔 주간 예약 알림(identifier 'reminder_…')을 취소한다 — 알림이 있었든 없었든
 *  - 예전 'watch' 모드로 돌던 위치 서비스를 멈춘다 (하차 알림 중이면 그대로)
 *  - 알림이 있었으면 받은 알림에 한 줄 남긴다
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { stopLegacyWatchService } from './background';
import { cancelLegacyReminders } from './notify';
import { LEGACY_KEYS, appendHistory, appendLog } from './storage';

const MIGRATED_FLAG = 'busalert:legacyAlarmsMigrated:v1';

export const LEGACY_MIGRATION_MESSAGE = '예전 버스 시간 알림을 새 출퇴근 안내로 바꿨습니다';

export async function migrateLegacyAlarms(): Promise<void> {
  if ((await AsyncStorage.getItem(MIGRATED_FLAG).catch(() => null)) === '1') return;

  let count = 0;
  try {
    const raw = await AsyncStorage.getItem(LEGACY_KEYS.alarms);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    count = Array.isArray(list) ? list.length : 0;
  } catch {
    count = 0;
  }

  const cancelled = await cancelLegacyReminders().catch(() => 0);
  await stopLegacyWatchService().catch(() => false);
  await AsyncStorage.multiRemove([LEGACY_KEYS.alarms, LEGACY_KEYS.alarmState]).catch(() => {});

  if (count > 0) {
    await appendHistory({
      kind: 'start',
      title: LEGACY_MIGRATION_MESSAGE,
      body: '정류장·시간대 버스 알림은 더 이상 오지 않아요. 알림 탭에서 출근길·퇴근길을 만들면 나가야 할 때 "지금 출발하세요"라고 알려 드려요.',
    }).catch(() => {});
  }
  if (count > 0 || cancelled > 0) {
    await appendLog(`예전 버스 알림 ${count}개 삭제 · 예약 안내 ${cancelled}건 취소`).catch(() => {});
  }
  await AsyncStorage.setItem(MIGRATED_FLAG, '1').catch(() => {});
}
