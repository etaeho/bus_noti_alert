import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { ensureMonitoring, registerBackgroundTask, type MonitoringStatus } from './background';
import { migrateLegacyAlarms } from './legacy';
import { runMonitorTick } from './monitor';
import { ensureNotificationPermission, setupNotificationChannels } from './notify';
import { dismissArmPrompts, syncServiceArms } from './serviceArm';
import { logError } from './storage';
import { syncTripGeofences } from './trips';

type Listener = (s: MonitoringStatus) => void;
const listeners = new Set<Listener>();
let lastStatus: MonitoringStatus = { mode: 'off', running: false };

/**
 * 출퇴근 경로 · 하차 설정이 바뀐 뒤 · 앱이 화면에 올 때 호출: 서비스 재구성 + "안내 켜기" 예약 다시 걸기 + 즉시 1틱
 * (앱이 화면에 있을 때만 위치 포그라운드 서비스를 시작할 수 있다 — background.ts 참고)
 */
export async function applyMonitoringChanges(): Promise<MonitoringStatus> {
  const status = await ensureMonitoring({ allowStart: true });
  lastStatus = status;
  listeners.forEach((l) => l(status));
  if (status.running && status.mode === 'trip') void dismissArmPrompts();
  void syncServiceArms();
  void foregroundTick();
  return status;
}

/** 앱이 열려 있을 때 1틱 (출발 알림은 시간대가 열린 경로가 있을 때만 마지막으로 알려진 위치 ≤3분을 구해 씀) */
function foregroundTick(): Promise<void> {
  return runMonitorTick({ source: 'foreground' });
}

export function useMonitoringStatus(): MonitoringStatus {
  const [s, setS] = useState(lastStatus);
  useEffect(() => {
    listeners.add(setS);
    return () => {
      listeners.delete(setS);
    };
  }, []);
  return s;
}

/** 루트 레이아웃에서 1회 사용: 초기화 + 앱이 열려 있는 동안 10초마다 감시 틱 */
export function useMonitorRuntime(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    (async () => {
      await setupNotificationChannels().catch(() => {});
      await migrateLegacyAlarms().catch(() => {});
      await ensureNotificationPermission().catch(() => false);
      await registerBackgroundTask();
      await applyMonitoringChanges().catch((e) => logError('감시 시작', e));
      await syncTripGeofences();
    })();
    const start = () => {
      if (!timer) timer = setInterval(() => void foregroundTick(), 10_000);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    start();
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        start();
        void applyMonitoringChanges().catch(() => {});
      } else {
        stop();
      }
    });
    return () => {
      stop();
      sub.remove();
    };
  }, []);
}
