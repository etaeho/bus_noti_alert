/**
 * 내 버스 추적 (B2) — 버스위치정보(차량 위치)와 내 위치로 탑승·하차를 사용자 조작 없이 감지 (순수 함수)
 *
 *  탑승: 탑승 정류장 근처에 있었던 뒤, 내가 15km/h 넘게 움직이는데 어떤 차량이 내 곁(80m 안)에 있고,
 *        60초 이상 떨어진 두 번의 조회에서 같은 차량이 계속 곁에 있으면 그 차량에 탄 것으로 본다.
 *        → 정류장에 서 있는데 지나간 버스 · 옆 차로의 다른 버스는 두 번째 조회에서 걸러진다.
 *  하차: (a) 그 차량이 하차 정류장(nodeid)에 와 있거나 지났고 내가 하차 정류장 근처 → 지금
 *        (b) 차량과 150m 넘게 떨어졌고 내가 걷는 속도 → 마지막으로 함께 있던 뒤 처음 걸음으로 바뀐 때
 *        (c) 차량이 5분 넘게 목록에서 사라졌고 내가 하차 정류장 근처에서 걷는 속도 → 지금
 *
 * 버스 위치는 수십 초 늦게 올 수 있어서 "곁에 있다"는 최근 25초 동안의 내 이동 경로(위치 사이 선분, 앞 끝은 보간)까지 거리로 잰다
 * (늦게 온 버스 위치는 내가 조금 전 지나온 자리에 찍힌다).
 */
import { distanceM } from './decide';
import type { LatLng } from './trip.types';

/** 차량이 내 곁에 있다고 보는 거리 m */
export const MATCH_M = 80;
/**
 * 버스 위치 지연을 감안해 비교하는 내 위치 기록 범위 — 이 안의 내 이동 경로(위치 사이 선분)까지 거리로 잰다.
 * 탑승 확정 간격(60초)보다 짧아야 내가 지나쳐 온 자리에 서 있는 다른 버스가 두 번 다 맞지 않는다.
 */
export const MATCH_WINDOW_MS = 25_000;
/** 탑승 정류장 근처로 보는 거리 m */
export const NEAR_BOARD_M = 120;
/** 탑승으로 보는 내 속도 km/h (초과) */
export const BOARD_KMH = 15;
/** 같은 차량이 이만큼 떨어진 두 조회에서 곁에 있어야 탑승 확정 */
export const CONFIRM_MS = 60_000;
/** 탑승 후보가 이보다 오래 확정되지 않으면 버림 */
export const CANDIDATE_TTL_MS = 3 * 60_000;
/** 차량과 이만큼 떨어지면 하차 후보 m */
export const ALIGHT_FAR_M = 150;
/** 걷는 속도로 보는 최대 km/h */
export const WALK_MAX_KMH = 8;
/** 하차 정류장 근처로 보는 거리 m */
export const NEAR_ALIGHT_M = 120;
/** 탑승 전 · 하차 정류장 근처의 조회 간격 */
export const POLL_MS = 30_000;
/** 타고 가는 중 (하차 정류장에서 멀 때) 조회 간격 */
export const RIDE_POLL_MS = 60_000;
/** 하차 정류장 이 거리 안이면 POLL_MS 로 자주 */
export const NEAR_ALIGHT_POLL_M = 800;
/** 차량이 목록에서 이만큼 사라지면 (c) 규칙 */
export const VEHICLE_LOST_MS = 5 * 60_000;
/** 출발 뒤 이 시간 안에 타지 않으면 포기 */
export const BOARD_GIVEUP_MS = 45 * 60_000;
/** 탄 뒤 이 시간 안에 내리지 않으면 포기 */
export const MAX_RIDE_MS = 2 * 3600_000;
/** 이보다 오래된 내 위치는 쓰지 않음 */
export const FIX_MAX_AGE_MS = 90_000;

export interface BusFix extends LatLng {
  at: number;
  accuracy?: number | null;
}

export interface VehiclePos extends LatLng {
  routeNo: string;
  vehicleno: string;
  nodeId: string;
  nodeOrd?: number;
}

export type BusTrackPhase = 'approach' | 'boarded' | 'alighted' | 'gaveup';

export interface BusTrackState {
  phase: BusTrackPhase;
  /** 추적 시작 (출발) 시각 */
  startedAt: number;
  /** 마지막으로 탑승 정류장 근처에 있던 시각 */
  nearBoardAt?: number;
  candidate?: { vehicleno: string; routeNo: string; firstAt: number; nodeOrd?: number };
  vehicleno?: string;
  routeNo?: string;
  boardedAt?: number;
  boardOrd?: number;
  /** 마지막으로 차량 곁에 있던 조회 시각 · 그때 차량의 정류소 순번 */
  lastTogetherAt?: number;
  lastTogetherOrd?: number;
  /** 마지막으로 차량이 목록에 보인 시각 */
  vehicleSeenAt?: number;
  alightedAt?: number;
  alightOrd?: number;
  /** 하차 판단 근거 */
  alightBy?: 'stop' | 'apart' | 'lost';
}

export interface BusTrackInput {
  now: number;
  /** 최근 내 위치 (오래된 것부터) */
  fixes: BusFix[];
  /** 이번에 조회한 차량 위치 (조회하지 않았으면 null) */
  vehicles: VehiclePos[] | null;
  /** 탑승 정류장 좌표 (모르면 null — 근처 조건 생략) */
  board: LatLng | null;
  /** 하차 정류장 */
  alight: { stationId: string; point: LatLng | null; ord?: number };
}

export type BusTrackEvent = 'boarded' | 'alighted' | 'gaveup' | null;

export function newBusTrack(startedAt: number): BusTrackState {
  return { phase: 'approach', startedAt };
}

const dist = (a: LatLng, b: LatLng) => distanceM(a.latitude, a.longitude, b.latitude, b.longitude);

function sorted(fixes: BusFix[]): BusFix[] {
  return fixes
    .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && (p.accuracy == null || p.accuracy <= 100))
    .sort((a, b) => a.at - b.at);
}

/** 최근 내 속도 km/h: 마지막 위치와, 그보다 20초 이상 앞선 가장 가까운 위치(2분 안) 사이. 모르면 null */
export function userSpeedKmh(fixes: BusFix[], now: number): number | null {
  const pts = sorted(fixes);
  const last = pts[pts.length - 1];
  if (!last || now - last.at > FIX_MAX_AGE_MS) return null;
  for (let i = pts.length - 2; i >= 0; i--) {
    const dt = last.at - pts[i].at;
    if (dt < 20_000) continue;
    if (dt > 120_000) return null;
    return (dist(pts[i], last) / (dt / 1000)) * 3.6;
  }
  return null;
}

/** 점 p 에서 선분 a-b 까지 거리 m (짧은 거리라 평면 근사) */
function segmentDistM(p: LatLng, a: LatLng, b: LatLng): number {
  const kx = 111_320 * Math.cos((p.latitude * Math.PI) / 180);
  const ky = 110_574;
  const ax = (a.longitude - p.longitude) * kx;
  const ay = (a.latitude - p.latitude) * ky;
  const bx = (b.longitude - p.longitude) * kx;
  const by = (b.latitude - p.latitude) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** 차량 위치와 최근 25초 동안의 내 이동 경로 사이 가장 가까운 거리 m (위치가 없으면 Infinity) */
export function vehicleGapM(v: LatLng, fixes: BusFix[], now: number): number {
  const all = sorted(fixes).filter((p) => p.at <= now + 5_000);
  const ws = now - MATCH_WINDOW_MS;
  const w = all.filter((p) => p.at >= ws);
  if (!w.length) return Infinity;
  // 창 시작 시각의 위치 (바로 앞 위치와 창 안 첫 위치 사이 보간) — 버스 위치 지연만큼만 뒤를 본다
  const before = all.filter((p) => p.at < ws).pop();
  if (before && w[0].at > before.at) {
    const t = (ws - before.at) / (w[0].at - before.at);
    w.unshift({
      latitude: before.latitude + t * (w[0].latitude - before.latitude),
      longitude: before.longitude + t * (w[0].longitude - before.longitude),
      at: ws,
    });
  }
  let best = dist(v, w[0]);
  for (let i = 1; i < w.length; i++) best = Math.min(best, segmentDistM(v, w[i - 1], w[i]));
  return best;
}

/** 이번 틱에 버스 위치를 조회해야 하는지 (조회 1번 = 노선마다 API 1회) */
export function needsBusPoll(state: BusTrackState, input: { now: number; fixes: BusFix[]; lastPollAt: number; alight: LatLng | null }): boolean {
  const { now, fixes, lastPollAt, alight } = input;
  const since = now - lastPollAt;
  if (state.phase === 'approach') {
    if (since < POLL_MS - 3_000) return false;
    if (state.candidate) return true;
    if (state.nearBoardAt == null) return false;
    const v = userSpeedKmh(fixes, now);
    return v != null && v > BOARD_KMH;
  }
  if (state.phase === 'boarded') {
    const pts = sorted(fixes);
    const last = pts[pts.length - 1];
    const nearAlight = !!(alight && last && dist(last, alight) <= NEAR_ALIGHT_POLL_M);
    return since >= (nearAlight ? POLL_MS : RIDE_POLL_MS) - 3_000;
  }
  return false;
}

/** 마지막으로 함께 있던 뒤 처음으로 걷는 속도가 된 위치 시각 (없으면 함께 있던 시각) */
function alightTimeFromTrack(pts: BusFix[], togetherAt: number, fallback: number): number {
  const after = pts.filter((p) => p.at >= togetherAt);
  for (let i = 1; i < after.length; i++) {
    const dt = (after[i].at - after[i - 1].at) / 1000;
    if (dt <= 0) continue;
    if ((dist(after[i - 1], after[i]) / dt) * 3.6 <= WALK_MAX_KMH) return after[i - 1].at;
  }
  return Math.min(fallback, togetherAt || fallback);
}

/** 한 틱 진행. 상태는 복사본으로 돌려준다 */
export function stepBusTrack(prev: BusTrackState, input: BusTrackInput): { state: BusTrackState; event: BusTrackEvent } {
  const s: BusTrackState = { ...prev, candidate: prev.candidate ? { ...prev.candidate } : undefined };
  const { now, vehicles, board, alight } = input;
  const pts = sorted(input.fixes);
  const lastRaw = pts[pts.length - 1];
  const last = lastRaw && now - lastRaw.at <= FIX_MAX_AGE_MS ? lastRaw : null;
  const speed = userSpeedKmh(pts, now);
  const nearAlight = !!(last && alight.point && dist(last, alight.point) <= NEAR_ALIGHT_M);
  const walking = speed != null && speed <= WALK_MAX_KMH;

  if (s.phase === 'approach') {
    // 탑승 정류장 근처에 있던 마지막 시각
    if (board) {
      for (const p of pts) if (p.at >= s.startedAt && dist(p, board) <= NEAR_BOARD_M && p.at > (s.nearBoardAt ?? 0)) s.nearBoardAt = p.at;
    } else if (s.nearBoardAt == null) s.nearBoardAt = s.startedAt;

    if (s.candidate && now - s.candidate.firstAt > CANDIDATE_TTL_MS) s.candidate = undefined;
    if (!s.candidate && now - s.startedAt > BOARD_GIVEUP_MS) {
      s.phase = 'gaveup';
      return { state: s, event: 'gaveup' };
    }
    if (!vehicles || s.nearBoardAt == null || !last) return { state: s, event: null };

    const near = vehicles
      .map((v) => ({ v, gap: vehicleGapM(v, pts, now) }))
      .filter((x) => x.gap <= MATCH_M)
      .sort((a, b) => a.gap - b.gap);
    const moving = speed != null && speed > BOARD_KMH;
    const c = s.candidate;
    const same = c ? near.find((x) => x.v.vehicleno === c.vehicleno && x.v.routeNo === c.routeNo) : undefined;
    if (c && !same) {
      // 후보 차량이 곁에 없음 → 다른 버스였다 (정류장에서 지나간 버스, 옆 차로의 버스)
      s.candidate = undefined;
    } else if (c && same) {
      if (moving && now - c.firstAt >= CONFIRM_MS) {
        s.phase = 'boarded';
        s.vehicleno = c.vehicleno;
        s.routeNo = c.routeNo;
        s.boardedAt = Math.min(s.nearBoardAt, c.firstAt);
        s.boardOrd = c.nodeOrd;
        s.lastTogetherAt = now;
        s.lastTogetherOrd = same.v.nodeOrd;
        s.vehicleSeenAt = now;
        s.candidate = undefined;
        return { state: s, event: 'boarded' };
      }
      return { state: s, event: null };
    }
    if (!s.candidate && moving && near.length) {
      const v = near[0].v;
      s.candidate = { vehicleno: v.vehicleno, routeNo: v.routeNo, firstAt: now, nodeOrd: v.nodeOrd };
    }
    return { state: s, event: null };
  }

  if (s.phase === 'boarded') {
    if (now - (s.boardedAt ?? now) > MAX_RIDE_MS) {
      s.phase = 'gaveup';
      return { state: s, event: 'gaveup' };
    }
    const done = (at: number, by: BusTrackState['alightBy'], ord?: number) => {
      s.phase = 'alighted';
      s.alightedAt = Math.max(at, s.boardedAt ?? at);
      s.alightBy = by;
      if (ord != null) s.alightOrd = ord;
      return { state: s, event: 'alighted' as const };
    };
    const v = vehicles?.find((x) => x.vehicleno === s.vehicleno && x.routeNo === s.routeNo);
    if (v) {
      s.vehicleSeenAt = now;
      const together = vehicleGapM(v, pts, now) <= MATCH_M;
      if (together) {
        s.lastTogetherAt = now;
        s.lastTogetherOrd = v.nodeOrd;
      }
      const atAlight = v.nodeId === alight.stationId || (alight.ord != null && v.nodeOrd != null && v.nodeOrd >= alight.ord);
      // (a) 차량이 하차 정류장에 왔거나 지났고 나도 하차 정류장 근처
      if (atAlight && (nearAlight || (!alight.point && walking))) {
        const ord = v.nodeId === alight.stationId ? v.nodeOrd : alight.ord;
        const lastAt = last?.at ?? now;
        return done(alightTimeFromTrack(pts, s.lastTogetherAt ?? lastAt, lastAt), 'stop', ord);
      }
      // (b) 차량과 떨어졌고 걷는 중
      if (last && !together && dist(last, v) >= ALIGHT_FAR_M && walking) {
        return done(alightTimeFromTrack(pts, s.lastTogetherAt ?? s.boardedAt ?? now, last.at), 'apart', s.lastTogetherOrd);
      }
      return { state: s, event: null };
    }
    // (c) 차량이 목록에서 오래 사라짐 (종점 · 데이터 공백) → 하차 정류장 근처에서 걷고 있으면 내림
    if (vehicles && s.vehicleSeenAt != null && now - s.vehicleSeenAt > VEHICLE_LOST_MS && nearAlight && walking && last) {
      return done(last.at, 'lost');
    }
    return { state: s, event: null };
  }

  return { state: s, event: null };
}

/** 지나는 정거장 수: 하차·탑승 정류소 순번 차이 (둘 다 알고 양수일 때만) */
export function stopsFromOrd(state: BusTrackState): number | undefined {
  const a = state.alightOrd;
  const b = state.boardOrd;
  if (a == null || b == null) return undefined;
  const d = a - b;
  return d > 0 && d < 200 ? d : undefined;
}
