/**
 * 감시 엔진: 위치 업데이트 태스크 / 백그라운드 태스크 / 포그라운드 타이머 어디서 호출돼도
 * 한 번에 하나만 돌며 다음을 확인한다.
 *  - 하차 알림 (도착정보 조회 간격 pollIntervalSec 지킴) — 가장 우선
 *  - 출발 알림 (출퇴근 경로 시간대 안 · 출발지에 있을 때, 경로마다 60초에 1번까지 계획 계산)
 */
import { fetchArrivals } from '../core/busApi';
import { decideRide } from '../core/decide';
import type { TrackPoint } from '../core/learn';
import { CHANNEL_RIDE, deliver } from './notify';
import {
  appendLog,
  getApiKey,
  getRide,
  getRideState,
  releaseLock,
  saveRide,
  saveRideState,
  tryAcquireLock,
} from './storage';
import { checkDepartAlerts } from './trips';

let running: Promise<void> | null = null;

export interface TickOptions {
  source: 'location' | 'background' | 'foreground';
  /** 위치 태스크가 받은 가장 최근 위치 (없으면 마지막으로 알려진 위치 ≤3분) */
  here?: TrackPoint | null;
}

export function runMonitorTick(opts: TickOptions): Promise<void> {
  if (running) return running;
  running = (async () => {
    if (!(await tryAcquireLock(25_000))) return;
    try {
      const rideActive = await tickRide();
      // 버스에 타고 있으면 출발 알림은 보지 않음
      if (!rideActive) await checkDepartAlerts(opts.here ?? null);
    } catch (e) {
      await appendLog(`[${opts.source}] 감시 오류: ${(e as Error).message}`);
    } finally {
      await releaseLock();
    }
  })().finally(() => {
    running = null;
  });
  return running;
}

/** 하차 알림 1틱. 하차 알림이 진행 중이면 true */
async function tickRide(): Promise<boolean> {
  const ride = await getRide();
  if (!ride?.active) return false;
  const prev = await getRideState();
  const now = Date.now();
  if (now - prev.lastPolledAt < (ride.pollIntervalSec || 30) * 1000 - 3000) return true;
  let arrivals;
  try {
    arrivals = await fetchArrivals(await getApiKey(), {
      region: ride.region,
      stopNo: ride.stopNo,
      stationId: ride.stationId,
      cityCode: ride.cityCode,
      stopName: ride.stopName,
      routes: [ride.routeNo],
    });
  } catch (e) {
    await saveRideState({ ...prev, lastPolledAt: now, lastError: (e as Error).message });
    return true;
  }
  const { notifications, state, finished } = decideRide(ride, prev, arrivals, now);
  await saveRideState(state);
  for (const n of notifications) await deliver(n, CHANNEL_RIDE);
  if (finished) {
    await saveRide({ ...ride, active: false });
    await saveRideState(state);
    await appendLog(`하차 알림 완료: ${ride.routeNo}번 → ${ride.stopName || ride.stopNo}`);
    return false;
  }
  return true;
}
