/**
 * 출퇴근 경로 v2 — 서비스용 순수 도우미 (Expo/RN 의존 없음, 테스트 대상)
 *
 *  - newTrip: 빈 Trip 기본값
 *  - pickTripsForNow: 지금 위치·시각으로 보여 줄 Trip 순서 (출발지별 Trip → 퇴근 후 학원/헬스장도 맞게)
 *  - busSegmentData / subwayLearnedOverride: planner 에 넘길 SegmentData 조립
 *  - learnFromMeasured: 실시간으로 잰 탑승 시간을 학습 표본으로 (노선별 10분에 1개)
 *  - walkSpeedFromExit: 출발지를 벗어난 위치·시각 → 첫 탑승지 도착까지로 걷는 속도 측정
 *  - busLegFromRouteStops / legsToFetch: 노선 정류소 목록 → 탑승~하차 구간 (방향 확인 포함)
 */
import { legFromRouteStops, measureRide, type RouteLeg } from './commute';
import { distanceM } from './decide';
import { addRideSample, analyzeWalkTrack, estimateRide, type TrackPoint } from './learn';
import { getActiveWindow } from './schedule';
import { departuresFromArrivals } from './trip';
import type { BusLeg, BusSegment, LatLng, RideStats, SegmentData, SubwaySegment, Trip } from './trip.types';
import type { TimeOfDay, UnifiedArrival, Weekday } from './types';

export const DEFAULT_WALK_KMH = 4.5;
export const DEFAULT_ORIGIN_RADIUS_M = 150;
/** 이 거리 안의 출발지만 "가까운 출발지"로 본다 */
export const NEAR_ORIGIN_M = 3000;
/** 같은 노선 탑승 시간 학습 표본 최소 간격 */
export const LEARN_THROTTLE_MS = 10 * 60_000;
/** 첫 탑승지 이 반경 안에 들어오면 "정류장에 도착"으로 본다 */
export const WALK_ARRIVE_M = 40;
/** 출발지를 벗어난 뒤 이 시간 안에 탑승지에 오지 않으면 측정 포기 */
export const WALK_TRACK_MAX_MS = 20 * 60_000;
/** 직선거리 대비 실제 걷는 길 (planner walkSec 과 같은 1.3 — 보정한 속도가 planner 계산과 맞도록) */
const WALK_DETOUR = 1.3;

const WEEKDAYS: Weekday[] = [1, 2, 3, 4, 5];
const tod = (hour: number, minute = 0): TimeOfDay => ({ hour, minute });

let seq = 0;
function makeId(): string {
  seq = (seq + 1) % 1296;
  return `trip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}${seq.toString(36)}`;
}

/** 빈 Trip — 출근 06:30–09:30, 퇴근 17:00–23:00 (평일), 기타 06:00–23:00 매일 */
export function newTrip(kind: Trip['kind'], label?: string): Trip {
  const preset =
    kind === 'work'
      ? { label: '출근길', from: '집', to: '회사', start: tod(6, 30), end: tod(9, 30), days: WEEKDAYS }
      : kind === 'home'
        ? { label: '퇴근길', from: '회사', to: '집', start: tod(17), end: tod(23), days: WEEKDAYS }
        : { label: '경로', from: '출발지', to: '도착지', start: tod(6), end: tod(23), days: [] as Weekday[] };
  return {
    id: makeId(),
    kind,
    label: label?.trim() || preset.label,
    enabled: true,
    origin: { name: preset.from, latitude: 0, longitude: 0 },
    destination: { name: preset.to, latitude: 0, longitude: 0 },
    segments: [],
    walkSpeedKmh: DEFAULT_WALK_KMH,
    hasCar: true,
    windowStart: { ...preset.start },
    windowEnd: { ...preset.end },
    days: [...preset.days],
    originRadiusM: DEFAULT_ORIGIN_RADIUS_M,
    createdAt: Date.now(),
  };
}

/** 좌표가 설정된 곳인지 (0,0 은 미설정) */
export function hasPlace(p: LatLng | null | undefined): p is LatLng {
  return !!p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && (p.latitude !== 0 || p.longitude !== 0);
}

/** 지금 이후 가장 가까운 시간대 시작 시각 (8일 이내). 없으면 null */
export function nextWindowStart(t: Pick<Trip, 'windowStart' | 'days'>, now: number): number | null {
  const d = new Date(now);
  const startMin = t.windowStart.hour * 60 + t.windowStart.minute;
  for (let i = 0; i <= 8; i++) {
    const base = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i);
    if (t.days.length && !t.days.includes(base.getDay() as Weekday)) continue;
    const start = base.getTime() + startMin * 60_000;
    if (start > now) return start;
  }
  return null;
}

export function isTripWindowActive(t: Trip, now: number): boolean {
  return getActiveWindow(t, new Date(now)) !== null;
}

/**
 * 지금 보여 줄 경로 순서.
 *  - 시간대가 열린 켜진 경로: 출발지 반경 안 → 3km 안에서 가까운 순 → 나머지(원래 순서)
 *  - 열린 게 없으면 켜진 경로를 다음 시작 시각 순으로
 */
export function pickTripsForNow(trips: Trip[], here: LatLng | null, now: number): Trip[] {
  const enabled = trips.filter((t) => t.enabled);
  const active = enabled.filter((t) => isTripWindowActive(t, now));
  if (!active.length) {
    const next = (t: Trip) => nextWindowStart(t, now) ?? Infinity;
    return enabled
      .map((t, i) => ({ t, i, at: next(t) }))
      .sort((a, b) => a.at - b.at || a.i - b.i)
      .map((x) => x.t);
  }
  if (!here) return active;
  const ranked = active.map((t, i) => {
    const dist = hasPlace(t.origin) ? distanceM(here.latitude, here.longitude, t.origin.latitude, t.origin.longitude) : Infinity;
    const tier = dist <= Math.max(0, t.originRadiusM || DEFAULT_ORIGIN_RADIUS_M) ? 0 : dist <= NEAR_ORIGIN_M ? 1 : 2;
    return { t, i, dist, tier };
  });
  ranked.sort((a, b) => a.tier - b.tier || (a.tier < 2 ? a.dist - b.dist : 0) || a.i - b.i);
  return ranked.map((x) => x.t);
}

// ───────────────────────── SegmentData 조립 ─────────────────────────

const up = (s: string) => s.trim().toUpperCase();

export interface BusSegmentData extends SegmentData {
  /** 이번에 두 정류장 실시간으로 잰 탑승 구간 (노선번호 → leg). 학습 표본으로 저장 */
  measured: Record<string, RouteLeg>;
  /** 잰 버스가 탑승 정류장에 오는 시각 (노선번호 → epoch ms) — 학습 표본의 at */
  measuredBoardAt: Record<string, number>;
}

/**
 * 버스 구간 데이터: 탑승 정류장 실시간 → Departure (노선 필터),
 * 탑승 시간은 노선별로 실시간 측정(measured) > 학습값 estimateRide(learned) > 없음(planner 가 거리로 추정).
 */
export function busSegmentData(
  seg: BusSegment,
  boardArrivals: UnifiedArrival[],
  alightArrivals: UnifiedArrival[],
  now: number,
): BusSegmentData {
  const wanted = new Set(seg.routes.map(up));
  const arrivals = boardArrivals
    .filter((a) => Number.isFinite(a.arrSec) && (!wanted.size || wanted.has(up(a.routeNo))))
    .sort((a, b) => a.arrSec - b.arrSec);
  const departures = departuresFromArrivals(arrivals);
  const rideSec: Record<string, number> = {};
  const rideBasis: NonNullable<SegmentData['rideBasis']> = {};
  const measured: Record<string, RouteLeg> = {};
  const measuredBoardAt: Record<string, number> = {};

  const lines = new Map<string, number>(); // 노선 → 가장 이른 탑승 시각
  for (const a of arrivals) if (!lines.has(a.routeNo)) lines.set(a.routeNo, now + a.arrSec * 1000);
  for (const r of seg.routes) if (![...lines.keys()].some((l) => up(l) === up(r))) lines.set(r, now);

  for (const [line, boardAt] of lines) {
    // 가까운 버스부터 하차 정류장 목록과 맞춰 본다
    let leg: RouteLeg | null = null;
    let legAt = boardAt;
    for (const a of arrivals) {
      if (a.routeNo !== line) continue;
      leg = measureRide(a, alightArrivals);
      if (leg) {
        legAt = now + a.arrSec * 1000;
        break;
      }
    }
    if (leg?.rideSec) {
      rideSec[line] = Math.round(leg.rideSec);
      rideBasis[line] = 'measured';
      measured[line] = leg;
      measuredBoardAt[line] = legAt;
      continue;
    }
    const learnedKey = Object.keys(seg.learned ?? {}).find((k) => up(k) === up(line));
    const est = learnedKey ? estimateRide(seg.learned![learnedKey], boardAt) : null;
    if (est) {
      rideSec[line] = est.sec;
      rideBasis[line] = 'learned';
    }
  }
  return { departures, rideSec, rideBasis, measured, measuredBoardAt };
}

/** 지하철 구간: 학습 표본이 있으면 시간대별 학습값(estimateRide)으로 모든 행선의 탑승 시간을 덮어쓴다 */
export function subwayLearnedOverride(seg: SubwaySegment, data: SegmentData, now: number): SegmentData {
  const est = estimateRide(seg.learned, now);
  if (!est) return data;
  const rideSec: Record<string, number> = { ...data.rideSec };
  const rideBasis: NonNullable<SegmentData['rideBasis']> = { ...(data.rideBasis ?? {}) };
  const lines = new Set([...Object.keys(rideSec), ...data.departures.map((d) => d.line)]);
  for (const l of lines) {
    rideSec[l] = est.sec;
    rideBasis[l] = 'learned';
  }
  return { ...data, rideSec, rideBasis };
}

/**
 * 잰 탑승 구간을 학습 표본으로 더한 learned. 같은 노선 마지막 표본이 10분 안이면 건너뜀
 * (20초마다 갱신해도 같은 버스를 여러 번 넣지 않게). 바뀐 게 없으면 null.
 */
export function learnFromMeasured(
  learned: Record<string, RideStats> | undefined,
  measured: Record<string, RouteLeg>,
  measuredAt: Record<string, number>,
  now: number,
): Record<string, RideStats> | null {
  const out: Record<string, RideStats> = { ...(learned ?? {}) };
  let changed = false;
  for (const [line, leg] of Object.entries(measured)) {
    if (!(leg.rideSec && leg.rideSec > 0)) continue;
    const prev = out[line];
    const last = prev?.samples.reduce((m, s) => Math.max(m, s.at), -Infinity) ?? -Infinity;
    const at = measuredAt[line] ?? now;
    if (Math.abs(at - last) < LEARN_THROTTLE_MS) continue;
    const sample = { sec: Math.round(leg.rideSec), at, ...(leg.stops > 0 ? { stops: leg.stops } : {}) };
    const next = addRideSample(prev, sample);
    if (next.samples.includes(sample)) {
      out[line] = next;
      changed = true;
    }
  }
  return changed ? out : null;
}

// ───────────────────────── 걷는 속도 ─────────────────────────

/** 출발지를 벗어난 뒤 모은 위치 (지오펜스 이탈 시각·위치에서 시작) */
export interface WalkTrack {
  tripId: string;
  startedAt: number;
  points: TrackPoint[];
}

/**
 * 출발지 이탈 위치 → 첫 탑승지 도착(≤40m)으로 걷는 속도 (km/h, planner 와 같은 '직선 × 1.3' 기준).
 *  - 마지막 점이 탑승지 40m 안이 아니면 null (아직 걷는 중)
 *  - 직선 100m 미만, 20분 초과, 결과가 2.5–7 km/h 밖이면 null (정류장에서 오래 기다린 경우 등)
 *  - 점이 3개 이상이면 analyzeWalkTrack 으로 긴 정지 시간(가게 들름 등)을 뺀다
 */
export function walkSpeedFromExit(track: TrackPoint[], board: LatLng): number | null {
  const pts = track.filter((p) => Number.isFinite(p.at) && (p.accuracy == null || p.accuracy <= 50)).sort((a, b) => a.at - b.at);
  if (pts.length < 2) return null;
  const first = pts[0];
  // 탑승지에 처음 들어온 점까지만 (그 뒤 기다린 시간은 걷는 시간이 아님)
  const arriveIdx = pts.findIndex((p, i) => i > 0 && distanceM(p.latitude, p.longitude, board.latitude, board.longitude) <= WALK_ARRIVE_M);
  if (arriveIdx < 0) return null;
  const end = pts[arriveIdx];
  let elapsedMs = end.at - first.at;
  if (elapsedMs <= 0 || elapsedMs > WALK_TRACK_MAX_MS) return null;
  const straight = distanceM(first.latitude, first.longitude, board.latitude, board.longitude);
  if (straight < 100) return null;
  if (arriveIdx >= 2) {
    const a = analyzeWalkTrack(pts.slice(0, arriveIdx + 1), { minPathM: 0, minKmh: 0, maxKmh: 99 });
    if (a) elapsedMs -= a.pausedSec * 1000;
    if (elapsedMs <= 0) return null;
  }
  const kmh = ((straight * WALK_DETOUR) / 1000) / (elapsedMs / 3_600_000);
  return kmh >= 2.5 && kmh <= 7 ? kmh : null;
}

// ───────────────────────── 노선 정류소 목록 → 구간 ─────────────────────────

export interface RouteStopPoint {
  nodeId: string;
  ord: number;
  latitude?: number;
  longitude?: number;
}

/**
 * 노선 정류소 목록으로 탑승~하차 구간. 두 정류장이 모두 있는데 하차가 탑승보다 앞에만 있으면
 * 이 정류장에서 반대 방향으로 가는 노선 → { reverse: true }. 탑승 정류장이 목록에 없으면 null (모름).
 */
export function busLegFromRouteStops(stops: RouteStopPoint[], boardId: string, alightId: string): BusLeg | null {
  if (!stops.length || !boardId || !alightId) return null;
  const leg = legFromRouteStops(stops, boardId, alightId);
  if (leg && leg.stops > 0) return { stops: leg.stops, roadM: leg.roadM };
  const hasBoard = stops.some((s) => s.nodeId === boardId);
  const hasAlight = stops.some((s) => s.nodeId === alightId);
  if (hasBoard && hasAlight) return { stops: 0, roadM: 0, reverse: true };
  return null;
}

/** 버스 구간에서 구간(legs)을 아직 모르는 노선: 지정 노선 + 지금 도착정보에 보이는 노선 (대소문자 무시, 중복 없음) */
export function legsToFetch(seg: BusSegment, data?: SegmentData): string[] {
  const known = new Set(Object.keys(seg.legs ?? {}).map(up));
  const out = new Map<string, string>();
  for (const r of [...seg.routes, ...(data?.departures ?? []).map((d) => d.line)]) {
    const k = up(r);
    if (k && !known.has(k) && !out.has(k)) out.set(k, r.trim());
  }
  return [...out.values()];
}
