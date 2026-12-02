/**
 * 알림 판단 로직 (네트워크/OS 의존성 없는 순수 함수): 하차 알림(도착정보 기반) · 거리 계산.
 */
import { formatRideMessage } from './format';
import type { RideAlert, RideRuntimeState, UnifiedArrival } from './types';

export interface OutgoingNotification {
  title: string;
  body: string;
  /** 같은 키의 알림은 OS 알림센터에서 교체된다 */
  key: string;
}

/** "2", "0 (곧도착)", "?" → 2, 0, null */
export function parseStopCount(raw: string): number | null {
  const m = String(raw ?? '').match(/\d+/);
  return m ? Number(m[0]) : null;
}

/** 두 좌표 사이 거리(m) - haversine */
export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function emptyRideState(): RideRuntimeState {
  return {
    lastPolledAt: 0,
    trackedPlate: '',
    skipBuses: 0,
    notifiedStages: [],
    arrivedNotified: false,
    lastCnt: null,
    lastArrSec: null,
    lastError: '',
  };
}

export interface RideDecision {
  notifications: OutgoingNotification[];
  state: RideRuntimeState;
  /** 도착 알림을 보냈거나 버스가 지나가서 하차 알림 종료 */
  finished: boolean;
}

/**
 * 하차 알림: 내릴 정류장의 도착정보에서 내가 탄 노선의 버스를 추적한다.
 *  - 차량번호가 제공되면 처음 잡힌 버스의 번호로 고정 추적
 *  - N정거장 전마다 알림, 곧 도착(0정거장 또는 1분 이내)이면 "지금 내리세요"
 *  - 추적하던 버스가 목록에서 사라지거나(지나감) 남은 정거장이 크게 늘면(다음 버스) 종료
 */
export function decideRide(
  ride: RideAlert,
  prev: RideRuntimeState,
  arrivals: UnifiedArrival[],
  now: number,
): RideDecision {
  const state: RideRuntimeState = { ...prev, notifiedStages: [...prev.notifiedStages], lastPolledAt: now, lastError: '' };
  const out: OutgoingNotification[] = [];
  const mine = arrivals
    .filter((a) => a.routeNo.toUpperCase() === ride.routeNo.toUpperCase())
    .sort((a, b) => a.arrSec - b.arrSec);

  const cntOf = (a: UnifiedArrival) => parseStopCount(a.prevStationCnt);
  let bus: UnifiedArrival | undefined;
  if (state.trackedPlate) {
    bus = mine.find((a) => a.vehicleIdOrPlate === state.trackedPlate);
  } else if (state.lastCnt !== null) {
    // 차량번호가 없으면 직전 위치와 이어지는 버스(남은 정거장이 같거나 줄어든 버스)를 계속 추적
    const last = state.lastCnt;
    bus = mine
      .filter((a) => {
        const c = cntOf(a);
        return c !== null && c <= last + 1;
      })
      .sort((a, b) => Math.abs(cntOf(a)! - last) - Math.abs(cntOf(b)! - last))[0];
  } else {
    bus = mine[state.skipBuses ?? 0];
  }

  if (!bus) {
    // 추적하던 버스가 사라짐 = 정류장을 지나감 (가까이 왔던 경우)
    const wasClose = state.lastCnt !== null && state.lastCnt <= 1;
    if ((state.trackedPlate && state.lastCnt !== null) || wasClose) {
      return { notifications: finishMessage(ride, state, out), state, finished: true };
    }
    return { notifications: out, state, finished: false };
  }

  const cnt = cntOf(bus);
  if (!state.trackedPlate && bus.vehicleIdOrPlate) state.trackedPlate = bus.vehicleIdOrPlate;

  const stages = [...ride.stopAlerts].sort((a, b) => b - a);
  const due = cnt === null ? [] : stages.filter((s) => cnt <= s && s > 0 && !state.notifiedStages.includes(s));
  const arriving = (cnt !== null && cnt === 0) || bus.arrSec <= 60;

  if (arriving && ride.arriveAlert && !state.arrivedNotified) {
    state.arrivedNotified = true;
    out.push({ key: 'ride', ...formatRideMessage(ride, bus, 0) });
  } else if (due.length && cnt !== null) {
    out.push({ key: 'ride', ...formatRideMessage(ride, bus, cnt) });
  }
  state.notifiedStages.push(...due);
  state.lastCnt = cnt;
  state.lastArrSec = bus.arrSec;

  const allStagesDone = stages.every((s) => state.notifiedStages.includes(s));
  const finished = ride.arriveAlert ? state.arrivedNotified : allStagesDone && arriving;
  return { notifications: out, state, finished };
}

function finishMessage(ride: RideAlert, state: RideRuntimeState, out: OutgoingNotification[]): OutgoingNotification[] {
  if (ride.arriveAlert && !state.arrivedNotified) {
    state.arrivedNotified = true;
    out.push({
      key: 'ride',
      title: '🚏 내릴 정류장입니다',
      body: `${ride.routeNo}번 버스가 ${ride.stopName || ride.stopNo} 정류장에 도착했거나 지나갔습니다.`,
    });
  }
  return out;
}
