/**
 * 출근길 판단 (순수 함수)
 *  집 → (걸어서) 탈 정류장 → (버스) 내릴 정류장 → (걸어서) 직장
 *  - 지금 걸어가면 탈 수 있는 버스, 그 버스를 타면 직장 도착 시각
 *  - 차로 가면 도착 시각 (버스 노선 도로 거리 또는 직선거리로 추정)
 *  - 버스/차 중 무엇이 나은지
 */
import { distanceM } from './decide';
import type { StopCandidate, TimeOfDay, UnifiedArrival, Weekday } from './types';

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface CommutePlace extends LatLng {
  name: string;
}

export interface CommuteProfile {
  id: string;
  /** 예: "출근길" */
  label: string;
  enabled: boolean;
  home: CommutePlace;
  work: CommutePlace;
  /** 타는 정류장 / 내리는 정류장 */
  board: StopCandidate;
  alight: StopCandidate;
  /** 탈 노선 (비우면 두 정류장을 모두 지나는 노선 전부) */
  routes: string[];
  /** 걷는 속도 km/h (보통 4.5) */
  walkSpeedKmh: number;
  /** 차로도 갈 수 있으면 비교 */
  hasCar: boolean;
  /** 집을 나설 때 자동 판단 시간대 · 요일 */
  windowStart: TimeOfDay;
  windowEnd: TimeOfDay;
  days: Weekday[];
  /** 집 반경 (m) - 벗어나면 "집을 나섰다"로 봄 */
  homeRadiusM: number;
  /** 노선별 탑승~하차 구간 (노선 정보 API 로 계산해 저장) */
  legs?: Record<string, RouteLeg>;
  createdAt: number;
}

/** 노선 하나의 탑승~하차 구간 */
export interface RouteLeg {
  /** 지나는 정거장 수 */
  stops: number;
  /** 정류장 좌표를 이은 도로 거리(근사) m (모르면 0) */
  roadM: number;
  /** 실제로 잰 탑승~하차 시간(초) - 두 정류장 도착정보로 계산, 최근 값 */
  rideSec?: number;
  /** 잰 시각 */
  measuredAt?: number;
}

// ── 추정 상수 ──
/** 걸을 때 직선거리 대비 실제 길 (골목·횡단보도) */
export const WALK_DETOUR = 1.3;
/** 차/버스 도로 거리 대비 직선거리 */
export const ROAD_DETOUR = 1.35;
/** 버스 평균 속도 (정차 포함) km/h */
export const BUS_KMH = 18;
/** 정거장당 정차 시간 (초) - 정거장 수를 알 때 */
export const BUS_DWELL_SEC = 25;
/** 버스 주행 속도 (정차 제외) km/h - 정거장 수를 알 때 */
export const BUS_RUN_KMH = 24;
/** 도심 출퇴근 차 평균 속도 km/h */
export const CAR_KMH = 27;
/** 차: 출발 준비·주차 (초) */
export const CAR_OVERHEAD_SEC = 6 * 60;
/** 정류장에 미리 와 있어야 하는 여유 (초) */
export const BOARD_MARGIN_SEC = 30;
/** 빨리 걸으면 (보통보다 약 1.35배) */
export const HURRY_FACTOR = 1.35;
/** 버스가 차보다 이만큼 이상 늦으면 차를 권함 (초) */
export const CAR_PREFERENCE_SEC = 15 * 60;

export function walkSec(from: LatLng, to: LatLng, speedKmh: number): number {
  const m = distanceM(from.latitude, from.longitude, to.latitude, to.longitude) * WALK_DETOUR;
  return Math.round(m / ((Math.max(2, speedKmh) * 1000) / 3600));
}

/**
 * 같은 버스의 두 정류장 도착정보로 실제 탑승~하차 시간 재기.
 * 탈 정류장에서 N정거장 전인 버스는 내릴 정류장에서 N+k정거장 전으로 보인다 (k = 타고 갈 정거장 수).
 * 내릴 정류장 목록에서 같은 노선 중 N보다 멀리 있는 가장 가까운 버스를 같은 차로 본다.
 */
export function measureRide(boardArr: UnifiedArrival, alightArrivals: UnifiedArrival[]): RouteLeg | null {
  const cb = parseInt(boardArr.prevStationCnt, 10);
  if (!Number.isFinite(cb)) return null;
  let best: { k: number; sec: number } | null = null;
  for (const a of alightArrivals) {
    if (a.routeNo !== boardArr.routeNo) continue;
    const ca = parseInt(a.prevStationCnt, 10);
    if (!Number.isFinite(ca) || ca <= cb) continue;
    const k = ca - cb;
    const sec = a.arrSec - boardArr.arrSec;
    // 한 정거장에 20초~5분, 전체 90분 이내일 때만 믿는다
    if (sec <= 0 || sec > 90 * 60 || sec / k < 20 || sec / k > 300) continue;
    if (!best || k < best.k) best = { k, sec };
  }
  return best ? { stops: best.k, roadM: 0, rideSec: best.sec } : null;
}

/** 탑승~하차 버스 이동 시간 (초) */
export function rideSec(board: LatLng, alight: LatLng, leg?: RouteLeg): number {
  if (leg?.rideSec && leg.rideSec > 0) return Math.round(leg.rideSec);
  if (leg && leg.stops > 0 && leg.roadM > 0) {
    return Math.round(leg.roadM / ((BUS_RUN_KMH * 1000) / 3600) + leg.stops * BUS_DWELL_SEC);
  }
  if (leg && leg.stops > 0) {
    // 정거장 수만 알면: 정거장당 약 1분 40초 (대전 시내 평균)
    return Math.round(leg.stops * 100);
  }
  const m = distanceM(board.latitude, board.longitude, alight.latitude, alight.longitude) * ROAD_DETOUR;
  return Math.round(m / ((BUS_KMH * 1000) / 3600));
}

/**
 * 집 → 직장 차 이동 시간 (초).
 * 버스로 잰 탑승~하차 시간이 있으면 정차 시간을 빼고 차 속도로 환산 (같은 길의 지금 교통 상황 반영),
 * 없으면 직선거리 기반 추정. 둘 다 있으면 짧은 쪽.
 */
export function carSec(home: LatLng, work: LatLng, legs?: RouteLeg[]): number {
  const straight = distanceM(home.latitude, home.longitude, work.latitude, work.longitude) * ROAD_DETOUR;
  const byStraight = straight / ((CAR_KMH * 1000) / 3600);
  const byBus = (legs ?? [])
    .map((l) => {
      if (l.rideSec && l.rideSec > 0) return Math.max(60, l.rideSec - l.stops * BUS_DWELL_SEC) * (BUS_RUN_KMH / 32);
      if (l.roadM > 0) return l.roadM / ((CAR_KMH * 1000) / 3600);
      return 0;
    })
    .filter((x) => x > 0);
  const drive = byBus.length ? Math.min(byStraight, ...byBus) : byStraight;
  return Math.round(drive + CAR_OVERHEAD_SEC);
}

export type CatchState = 'ok' | 'hurry' | 'miss';

export interface BusOption {
  routeNo: string;
  routeType?: string;
  /** 지금부터 버스가 탈 정류장에 오기까지 (초) */
  arrSec: number;
  prevStationCnt: string;
  /** 지금 출발하면 정류장에서 기다리는 시간(초). 음수면 늦음 */
  slackSec: number;
  state: CatchState;
  /** 직장 도착 예정 (epoch ms) */
  workArriveAt: number;
  /** 늦어도 이때 집(현재 위치)에서 출발 (epoch ms) */
  leaveBy: number;
  rideSec: number;
}

export interface CommutePlan {
  at: number;
  walkToStopSec: number;
  walkToWorkSec: number;
  options: BusOption[];
  best: BusOption | null;
  /** 이번에 잰 노선별 구간 (저장해 두면 다음 계산에 사용) */
  measured: Record<string, RouteLeg>;
  car: { sec: number; workArriveAt: number } | null;
  recommend: 'bus' | 'car' | 'none';
  /** 한 줄 요약 (알림 제목) */
  headline: string;
  /** 자세한 안내 (알림 본문) */
  detail: string;
}

export interface PlanInput {
  now: number;
  /** 지금 위치 (없으면 집) */
  from: LatLng;
  profile: CommuteProfile;
  arrivals: UnifiedArrival[];
  /** 내릴 정류장 도착정보 (있으면 실제 이동 시간을 잰다) */
  alightArrivals?: UnifiedArrival[];
}

export function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function minText(sec: number): string {
  const m = Math.max(0, Math.round(sec / 60));
  return m < 1 ? '1분 미만' : `${m}분`;
}

export function planCommute({ now, from, profile, arrivals, alightArrivals = [] }: PlanInput): CommutePlan {
  const { board, alight, work } = profile;
  const boardPt = { latitude: board.latitude ?? from.latitude, longitude: board.longitude ?? from.longitude };
  const alightPt = { latitude: alight.latitude ?? work.latitude, longitude: alight.longitude ?? work.longitude };
  const walkTo = walkSec(from, boardPt, profile.walkSpeedKmh);
  const walkWork = walkSec(alightPt, work, profile.walkSpeedKmh);
  const wanted = new Set(profile.routes.map((r) => r.toUpperCase()));
  const measured: Record<string, RouteLeg> = {};
  for (const a of arrivals) {
    if (measured[a.routeNo]) continue;
    const m = measureRide(a, alightArrivals);
    if (m) measured[a.routeNo] = { ...m, roadM: profile.legs?.[a.routeNo]?.roadM ?? 0, measuredAt: now };
  }

  const options: BusOption[] = arrivals
    .filter((a) => (wanted.size ? wanted.has(a.routeNo.toUpperCase()) : true))
    .map((a) => {
      const slack = a.arrSec - walkTo - BOARD_MARGIN_SEC;
      const hurryWalk = Math.round(walkTo / HURRY_FACTOR);
      const state: CatchState = slack >= 0 ? 'ok' : a.arrSec - hurryWalk - BOARD_MARGIN_SEC >= 0 ? 'hurry' : 'miss';
      const ride = rideSec(boardPt, alightPt, measured[a.routeNo] ?? profile.legs?.[a.routeNo]);
      return {
        routeNo: a.routeNo,
        routeType: a.routeType,
        arrSec: a.arrSec,
        prevStationCnt: a.prevStationCnt,
        slackSec: slack,
        state,
        rideSec: ride,
        workArriveAt: now + (a.arrSec + ride + walkWork) * 1000,
        leaveBy: now + Math.max(0, slack) * 1000,
      };
    })
    .sort((x, y) => x.workArriveAt - y.workArriveAt);

  const catchable = options.filter((o) => o.state !== 'miss');
  // 같은 시각에 도착하면 여유 있게 탈 수 있는 버스를 우선
  const best =
    catchable.find((o) => o.state === 'ok' && o.workArriveAt <= (catchable[0]?.workArriveAt ?? 0) + 3 * 60_000) ??
    catchable[0] ??
    null;

  const legs = Object.values({ ...(profile.legs ?? {}), ...measured });
  const car = profile.hasCar
    ? (() => {
        const sec = carSec(profile.home, work, legs);
        return { sec, workArriveAt: now + sec * 1000 };
      })()
    : null;

  let recommend: CommutePlan['recommend'] = best ? 'bus' : car ? 'car' : 'none';
  if (best && car && best.workArriveAt - car.workArriveAt >= CAR_PREFERENCE_SEC * 1000) recommend = 'car';

  let headline: string;
  let detail: string;
  if (recommend === 'car' && car) {
    headline = `차로 가세요 · ${hhmm(car.workArriveAt)} 도착 예상`;
    detail = best
      ? `버스는 ${best.routeNo}번 타면 ${hhmm(best.workArriveAt)} 도착 (차보다 ${minText((best.workArriveAt - car.workArriveAt) / 1000)} 늦음)`
      : '지금 걸어가서 탈 수 있는 버스가 없습니다';
  } else if (best) {
    const walkTxt = `정류장까지 걸어서 ${minText(walkTo)}`;
    headline =
      best.state === 'hurry'
        ? `${best.routeNo}번 · 서두르면 탈 수 있어요 · ${hhmm(best.workArriveAt)} 도착`
        : `${best.routeNo}번 타세요 · ${hhmm(best.workArriveAt)} 도착`;
    detail =
      best.state === 'hurry'
        ? `${walkTxt}인데 버스가 ${minText(best.arrSec)} 뒤 도착 — 빠른 걸음이면 탈 수 있어요`
        : `${walkTxt} · 버스 ${minText(best.arrSec)} 뒤 도착 (${minText(best.slackSec)} 여유, ${hhmm(best.leaveBy)}까지 출발)`;
    const next = catchable.find((o) => o !== best);
    if (next) detail += `\n다음: ${next.routeNo}번 → ${hhmm(next.workArriveAt)} 도착`;
    if (car) detail += `\n차로 가면 ${hhmm(car.workArriveAt)} 도착`;
  } else {
    headline = '지금 걸어가서 탈 수 있는 버스가 없어요';
    detail = options.length ? `가장 빠른 ${options[0].routeNo}번은 ${minText(options[0].arrSec)} 뒤 도착 (걸어서 ${minText(walkTo)})` : '도착 예정 버스 정보가 없습니다';
  }

  return { at: now, walkToStopSec: walkTo, walkToWorkSec: walkWork, options, best, measured, car, recommend, headline, detail };
}

/** 노선 경유 정류소 목록에서 탑승~하차 구간 (정거장 수 · 도로 거리) */
export function legFromRouteStops(
  stops: { nodeId: string; ord: number; latitude?: number; longitude?: number }[],
  boardId: string,
  alightId: string,
): RouteLeg | null {
  const list = [...stops].sort((a, b) => a.ord - b.ord);
  const i = list.findIndex((s) => s.nodeId === boardId);
  if (i < 0) return null;
  // 순환 노선은 같은 정류장이 두 번 나올 수 있으므로 탑승 이후 첫 하차 정류장
  const j = list.findIndex((s, k) => k > i && s.nodeId === alightId);
  if (j < 0) return null;
  let roadM = 0;
  for (let k = i; k < j; k++) {
    const a = list[k];
    const b = list[k + 1];
    if (a.latitude != null && a.longitude != null && b.latitude != null && b.longitude != null) {
      roadM += distanceM(a.latitude, a.longitude, b.latitude, b.longitude) * 1.1;
    }
  }
  return { stops: j - i, roadM: Math.round(roadM) };
}
