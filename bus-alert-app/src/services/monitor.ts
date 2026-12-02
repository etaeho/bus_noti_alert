/**
 * 감시 엔진: 위치 업데이트 태스크 / 백그라운드 태스크 / 포그라운드 타이머 어디서 호출돼도
 * 한 번에 하나만 돌며 다음을 확인한다.
 *  - 하차 알림 (도착정보 조회 간격 pollIntervalSec 지킴) — 가장 우선
 *  - 출발 알림 (출퇴근 경로 시간대 안 · 출발지에 있을 때, 경로마다 60초에 1번까지 계획 계산)
 *  - 진행 중인 출발 기록 (도착 정확도 · 내 버스 추적, services/journeyTrack)
 */
import * as Location from 'expo-location';

import { fetchArrivals } from '../core/busApi';
import { decideRide } from '../core/decide';
import { departAlertOn } from '../core/depart';
import type { TrackPoint } from '../core/learn';
import { isTripWindowActive } from '../core/tripData';
import { CHANNEL_RIDE, deliver } from './notify';
import {
  appendLog,
  getApiKey,
  logError,
  getRide,
  getRideState,
  releaseLock,
  saveRide,
  saveRideState,
  tryAcquireLock,
} from './storage';
import { tickJourneys } from './journeyTrack';
import { checkDepartAlerts, getTrips } from './trips';

let running: Promise<void> | null = null;

export interface TickOptions {
  source: 'location' | 'background' | 'foreground';
  /** 위치 태스크가 받은 가장 최근 위치 (없으면 마지막으로 알려진 위치 ≤3분) */
  here?: TrackPoint | null;
}

export function runMonitorTick(opts: TickOptions): Promise<void> {
  if (running) return running;
  running = (async () => {
    // 위치 서비스 없이 도는 백그라운드 태스크: 출발 알림 시간대 안이면 지금 위치를 직접 구한다 (잠금 잡기 전에)
    const here = opts.here ?? (opts.source === 'background' ? await backgroundPosition() : null);
    if (!(await tryAcquireLock(25_000))) return;
    try {
      const rideActive = await tickRide();
      // 버스에 타고 있으면 출발 알림은 보지 않음
      if (!rideActive) await checkDepartAlerts(here);
      // 진행 중인 출발 기록: 정리 · 내 버스 추적 (기록이 없으면 저장소만 읽고 끝)
      await tickJourneys(here).catch((e) => logError(`도착 기록 (${opts.source})`, e));
    } catch (e) {
      await logError(`감시 (${opts.source})`, e);
    } finally {
      await releaseLock();
    }
  })().finally(() => {
    running = null;
  });
  return running;
}

/** 출발 알림을 켠 경로의 시간대 안일 때만 현재 위치 1회 (최대 20초). 위치 서비스가 꺼진 시간대의 보조 */
async function backgroundPosition(): Promise<TrackPoint | null> {
  try {
    const now = Date.now();
    const trips = await getTrips();
    if (!trips.some((t) => departAlertOn(t) && isTripWindowActive(t, now))) return null;
    if (!(await Location.getBackgroundPermissionsAsync()).granted) return null;
    const pos = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
    ]);
    if (!pos) return null;
    return { latitude: pos.coords.latitude, longitude: pos.coords.longitude, at: pos.timestamp || now, accuracy: pos.coords.accuracy };
  } catch {
    return null;
  }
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
    const msg = (e as Error).message;
    // 같은 오류가 계속되면 한 번만 기록 (장애 중 30초마다 쌓이지 않도록)
    if (msg !== prev.lastError) await logError(`하차 알림 도착정보 (${ride.routeNo}번)`, e);
    await saveRideState({ ...prev, lastPolledAt: now, lastError: msg });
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
