/**
 * 출퇴근 경로 안내 v2 — 다구간 경로 계산 (순수 함수)
 *
 *  출발지 → [걷기] → 구간1(버스/지하철) → [환승 걷기] → 구간2 … → [걷기] → 도착지
 *
 *  - 첫 구간: 차편마다 지금 걸어가서 탈 수 있는지(ok / hurry / miss) — v1 planCommute 와 같은 규칙
 *  - 다음 구간: 앞 차편 하차 + 환승 걷기 + 여유 이후의 가장 이른 차편.
 *    실시간 목록(보통 다음 1~2대)에 맞는 차편이 없으면 배차 간격으로 기다림을 추정하고 "추정"으로 표시
 *  - 도착 시각 오차 범위: 단계별 오차(아래 UNCERTAINTY 상수)를 독립으로 보고 제곱합의 제곱근으로 합친다 (learn.ts combineUncertainty)
 *  - 차로 가는 것과 비교 (v1 carSec)
 *
 * 계약: core/trip.types.ts. 반환 타입은 계약 타입을 확장(추정 여부·단계별 오차)할 뿐 바꾸지 않는다.
 */
import { combineUncertainty } from './learn';
import {
  BOARD_MARGIN_SEC,
  CAR_OVERHEAD_SEC,
  CAR_PREFERENCE_SEC,
  HURRY_FACTOR,
  ROAD_DETOUR,
  carSec,
  hhmm,
  minText,
  rideSec as busRideSecV1,
  walkSec,
  type CommuteProfile,
  type RouteLeg,
} from './commute';
import { distanceM } from './decide';
import type {
  BusLeg,
  BusSegment,
  CatchState,
  Departure,
  LatLng,
  PlanStep,
  RideStats,
  SegmentData,
  TransitSegment,
  Trip,
  TripOption,
  TripPlan,
} from './trip.types';
import type { UnifiedArrival } from './types';

// ── 상수 (v1 에서 재사용: 걷기 우회 1.3, 탑승 여유 30초, 빠른 걸음 1.35배, 차 선호 15분) ──
export { BOARD_MARGIN_SEC, CAR_PREFERENCE_SEC, HURRY_FACTOR };

/** 배차 간격 추정 — 버스 (실시간 목록으로 알 수 없을 때) */
export const BUS_HEADWAY_SEC = 12 * 60;
/** 배차 간격 추정 — 지하철 (목록에 차편이 2개 이상이면 그 간격을 씀) */
export const SUBWAY_HEADWAY_SEC = 8 * 60;
/** 역 입구 ↔ 승강장 (계단·개찰구) 초 — 역에서 타고 내릴 때 각각 더함 */
export const STATION_ACCESS_SEC = 60;
/** 지하철 평균 속도 (정차 포함) km/h — 대전 1호선 22.7km 약 39분 */
export const SUBWAY_KMH = 34;
/** 지하철 역 간 평균 초 (정차 포함) — 대전 1호선 21구간 약 39분. 역 순서를 알면 이것으로 추정 */
export const SUBWAY_SEC_PER_STATION = 110;
/** 지하철 선로 거리 대비 직선거리 */
export const SUBWAY_DETOUR = 1.15;
/** best 고를 때: 여유 있게 타는 차편이 이 안쪽으로 늦으면 그쪽을 고름 */
export const PREFER_OK_WITHIN_SEC = 3 * 60;

/**
 * 도착 시각 오차 (± 초) — 단계별로 더한다 (보수적으로 단순 합).
 *  - 차편 도착: 실시간 60초, 시간표 90초, 출처가 'estimate' 인 차편 120초,
 *    목록에 맞는 차편이 없어 배차 간격으로 추정한 기다림 = 배차 간격의 절반
 *  - 탑승 시간: 직접 잰 값(measured) 60초, 학습값(learned) 90초, 시간표 60초,
 *    노선 정류소 목록으로 계산한 구간(정거장 수·도로 거리) 추정 = 탑승 시간의 15%, 직선거리 추정 = 25%
 *  - 걷기: 걷는 시간의 15% — 단, 첫 걷기는 정해진 차편 시각을 기다리므로 도착 시각에 영향이 없어 제외
 */
export const UNCERTAINTY = {
  departure: { realtime: 60, timetable: 90, estimate: 120 } as Record<Departure['source'], number>,
  ride: { measured: 60, learned: 90, timetable: 60 } as Record<'measured' | 'learned' | 'timetable', number>,
  rideEstimateRatio: 0.25,
  rideLegRatio: 0.15,
  walkRatio: 0.15,
} as const;

export type RideBasis = 'measured' | 'learned' | 'timetable' | 'estimate';

/** 계약 PlanStep + 추정 여부·이 단계의 오차 (UI 에서 "추정" 표시용) */
export interface TripStep extends PlanStep {
  estimated: boolean;
  uncertaintySec: number;
}

export interface PlannedOption extends TripOption {
  steps: TripStep[];
  /** 배차 간격·거리로 추정한 단계가 하나라도 있으면 true */
  estimated: boolean;
}

export interface PlannedTrip extends TripPlan {
  options: PlannedOption[];
  best: PlannedOption | null;
}

export interface PlanTripInput {
  now: number;
  /** 지금 위치 */
  from: LatLng;
  trip: Trip;
  /** trip.segments 와 같은 순서로 하나씩 */
  data: SegmentData[];
  /**
   * 실시간 교통 운전 시간 (초, TMAP 등 — 출발 준비·주차 미포함). 있으면 추정 대신 씀.
   *  car: 출발지(from) → 도착지, parkRide: 출발지 → 역까지 차 탑승지 (parkRideIndex)
   */
  driveSecOverride?: { car?: number | null; parkRide?: number | null };
}

// ── 작은 도우미 ──

function pt(lat: number | undefined, lng: number | undefined, fallback: LatLng): LatLng {
  return lat != null && lng != null ? { latitude: lat, longitude: lng } : { latitude: fallback.latitude, longitude: fallback.longitude };
}

/** 구간 탑승 위치 (버스 정류장 / 역). 버스 정류장 좌표가 없으면 fallback */
export function boardPoint(seg: TransitSegment, fallback?: LatLng): LatLng {
  const b = seg.board;
  return pt(b.latitude, b.longitude, fallback ?? { latitude: 0, longitude: 0 });
}

/** 구간 하차 위치 (버스 정류장 / 역). 버스 정류장 좌표가 없으면 fallback */
export function alightPoint(seg: TransitSegment, fallback?: LatLng): LatLng {
  const a = seg.alight;
  return pt(a.latitude, a.longitude, fallback ?? { latitude: 0, longitude: 0 });
}

/** 두 지점 사이 걷는 시간 (초) — 직선거리 × 1.3 (v1 walkSec) */
export function walkSecBetween(a: LatLng, b: LatLng, speedKmh: number): number {
  return walkSec(a, b, speedKmh);
}

/** 구간 이름: 버스 '311번', 지하철 '1호선' */
export function lineLabel(seg: TransitSegment, line: string): string {
  if (seg.mode === 'bus') return `${line}번`;
  const m = /-(\d+)$/.exec(seg.lineId);
  return m ? `${m[1]}호선` : seg.lineId;
}

function placeName(seg: TransitSegment, which: 'board' | 'alight'): string {
  return seg.mode === 'bus' ? seg[which].stopName : `${seg[which].name}역`.replace(/역역$/, '역');
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** 학습한 탑승 시간 (최근 표본 중앙값) — learn.ts 가 시간대별 값을 주면 서비스가 rideSec 로 넘긴다 */
export function learnedRideSec(stats?: RideStats): number | null {
  const xs = (stats?.samples ?? []).map((s) => s.sec).filter((s) => s > 0);
  return xs.length ? Math.round(median(xs)) : null;
}

function learnedStats(seg: TransitSegment, line: string): RideStats | undefined {
  return seg.mode === 'bus' ? seg.learned?.[line] : seg.learned;
}

/**
 * 거리로 추정한 탑승 시간 (초) — 버스는 v1 rideSec(18km/h, 도로 1.35배).
 * 지하철은 같은 노선에서 역 순서를 알면 역 수 × 110초, 아니면 직선거리 × 1.15 를 34km/h 로.
 */
export function estimateRideSec(seg: TransitSegment): number {
  const b = boardPoint(seg);
  const a = alightPoint(seg);
  if (seg.mode === 'bus') return busRideSecV1(b, a);
  const n = Math.abs(seg.alight.order - seg.board.order);
  if (seg.board.lineId === seg.alight.lineId && n > 0) return n * SUBWAY_SEC_PER_STATION;
  const m = distanceM(b.latitude, b.longitude, a.latitude, a.longitude) * SUBWAY_DETOUR;
  return Math.round(m / ((SUBWAY_KMH * 1000) / 3600));
}

/** 버스 구간에 저장된 노선 구간 (노선번호 대소문자 무시) */
export function busLegFor(seg: TransitSegment, line: string): BusLeg | undefined {
  if (seg.mode !== 'bus' || !seg.legs) return undefined;
  const direct = seg.legs[line];
  if (direct) return direct;
  const k = Object.keys(seg.legs).find((x) => x.toUpperCase() === line.toUpperCase());
  return k ? seg.legs[k] : undefined;
}

/** 노선 구간(정거장 수 · 도로 거리)으로 추정한 버스 탑승 시간 — 정거장 × 25초 + 도로 거리 ÷ 24km/h (v1 rideSec) */
export function legRideSec(seg: BusSegment, leg: BusLeg): number {
  return busRideSecV1(boardPoint(seg), alightPoint(seg), { stops: leg.stops, roadM: leg.roadM });
}

/**
 * 차편 하나의 탑승 시간과 근거: data.rideSec → 학습 표본 중앙값 → 노선 구간(정거장·도로 거리) 추정 → 직선거리 추정.
 * fromLeg: 노선 구간으로 추정했는지 (오차 15%, 직선거리 추정은 25%)
 */
export function resolveRide(
  seg: TransitSegment,
  data: SegmentData | undefined,
  line: string,
): { sec: number; basis: RideBasis; fromLeg?: boolean } {
  const given = data?.rideSec?.[line];
  if (given != null && given > 0) return { sec: Math.round(given), basis: data?.rideBasis?.[line] ?? 'learned' };
  const learned = learnedRideSec(learnedStats(seg, line));
  if (learned != null) return { sec: learned, basis: 'learned' };
  const leg = busLegFor(seg, line);
  if (seg.mode === 'bus' && leg && !leg.reverse && leg.stops > 0) return { sec: legRideSec(seg, leg), basis: 'estimate', fromLeg: true };
  return { sec: estimateRideSec(seg), basis: 'estimate' };
}

function rideUncertainty(sec: number, basis: RideBasis, fromLeg?: boolean): number {
  if (basis !== 'estimate') return UNCERTAINTY.ride[basis];
  return sec * (fromLeg ? UNCERTAINTY.rideLegRatio : UNCERTAINTY.rideEstimateRatio);
}

/**
 * 이 구간에서 탈 차편만 (버스는 routes 로 거름, 노선 정류소 순서로 반대 방향인 노선은 뺌), 빠른 순
 */
export function eligibleDepartures(seg: TransitSegment, data: SegmentData | undefined): Departure[] {
  const deps = data?.departures ?? [];
  const wanted = seg.mode === 'bus' ? new Set(seg.routes.map((r) => r.toUpperCase())) : new Set<string>();
  return deps
    .filter((d) => (wanted.size ? wanted.has(d.line.toUpperCase()) : true))
    .filter((d) => !busLegFor(seg, d.line)?.reverse)
    .sort((a, b) => a.inSec - b.inSec);
}

/** 배차 간격 추정 (초): 버스 12분, 지하철은 목록 차편 간격(2개 이상) 아니면 8분 */
export function headwaySec(seg: TransitSegment, deps: Departure[]): number {
  if (seg.mode === 'bus') return BUS_HEADWAY_SEC;
  if (deps.length >= 2) {
    const s = deps.map((d) => d.inSec).sort((a, b) => a - b);
    const gaps = s.slice(1).map((x, i) => x - s[i]).filter((g) => g >= 60);
    if (gaps.length) return Math.round(median(gaps));
  }
  return SUBWAY_HEADWAY_SEC;
}

function walkIntoSec(seg: TransitSegment): number {
  return seg.mode === 'subway' ? STATION_ACCESS_SEC : 0;
}

function walkTitle(to: 'board' | 'transfer' | 'dest', seg: TransitSegment | null, destName: string): string {
  if (to === 'dest') return `${destName}까지 걷기`;
  const where = seg!.mode === 'bus' ? `${placeName(seg!, 'board')} 정류장` : placeName(seg!, 'board');
  return to === 'transfer' ? `환승: ${where}까지 걷기` : `${where}까지 걷기`;
}

function rideTitle(seg: TransitSegment, line: string): string {
  if (seg.mode === 'bus') {
    const stops = learnedStats(seg, line)?.samples.find((s) => s.stops)?.stops ?? (busLegFor(seg, line)?.reverse ? undefined : busLegFor(seg, line)?.stops || undefined);
    return `${line}번 타고 ${stops ? `${stops}정거장 · ` : ''}${placeName(seg, 'alight')} 하차`;
  }
  return `${lineLabel(seg, line)}(${line}) 타고 ${placeName(seg, 'alight')} 하차`;
}

interface Chosen {
  line: string;
  boardAt: number;
  estimated: boolean;
  depUnc: number;
}

/** 다음 구간: 준비된 시각(needAt) 이후 가장 이른 차편, 없으면 배차 간격으로 추정 */
function chooseNext(now: number, seg: TransitSegment, data: SegmentData | undefined, needAt: number): Chosen {
  const deps = eligibleDepartures(seg, data);
  const fit = deps.find((d) => now + d.inSec * 1000 >= needAt);
  if (fit) {
    return { line: fit.line, boardAt: now + fit.inSec * 1000, estimated: fit.source === 'estimate', depUnc: UNCERTAINTY.departure[fit.source] };
  }
  const h = headwaySec(seg, deps);
  const last = deps[deps.length - 1];
  const line =
    last?.line ??
    (seg.mode === 'bus' ? (seg.routes.find((r) => !busLegFor(seg, r)?.reverse) ?? seg.routes[0] ?? '버스') : `${placeName(seg, 'alight')} 방면`);
  let boardAt: number;
  if (last) {
    // 마지막으로 보이는 차편 뒤로 배차 간격만큼 이어서 처음 맞는 차편
    const lastAt = now + last.inSec * 1000;
    const k = Math.max(1, Math.ceil((needAt - lastAt) / (h * 1000)));
    boardAt = lastAt + k * h * 1000;
  } else {
    // 아무 정보가 없으면 평균 기다림 = 배차 간격의 절반
    boardAt = needAt + (h / 2) * 1000;
  }
  return { line, boardAt, estimated: true, depUnc: h / 2 };
}

/** 첫 차편 하나에서 시작해 끝까지 이어 붙인 선택지 */
function chainOption(input: PlanTripInput, first: Departure, walkFirst: number): PlannedOption {
  const { now, trip } = input;
  const steps: TripStep[] = [];
  const estimated = first.source === 'estimate';
  const uncParts: number[] = [];

  const seg0 = trip.segments[0];
  const slack = first.inSec - walkFirst - BOARD_MARGIN_SEC;
  const hurryWalk = Math.round(walkFirst / HURRY_FACTOR);
  const state: CatchState = slack >= 0 ? 'ok' : first.inSec - hurryWalk - BOARD_MARGIN_SEC >= 0 ? 'hurry' : 'miss';
  const walkUsed = state === 'ok' ? walkFirst : hurryWalk;
  const leaveBy = now + Math.max(0, slack) * 1000;

  // 첫 걷기 — 정해진 차편 시각을 기다리므로 도착 오차에는 넣지 않음
  if (walkUsed > 0) {
    steps.push({ kind: 'walk', title: walkTitle('board', seg0, trip.destination.name), startAt: now, endAt: now + walkUsed * 1000, estimated: false, uncertaintySec: 0 });
  }
  const chosen: Chosen = { line: first.line, boardAt: now + first.inSec * 1000, estimated: first.source === 'estimate', depUnc: UNCERTAINTY.departure[first.source] };
  const rest = chainRest(input, { startIdx: 0, t: now + walkUsed * 1000, chosen, steps, uncParts, estimated });
  return { lines: rest.lines, steps, leaveBy, slackSec: slack, state, arriveAt: rest.arriveAt, uncertaintySec: combineUncertainty(uncParts), estimated: rest.estimated };
}

interface ChainStart {
  /** 이 구간부터 탄다 (앞 구간은 건너뜀 — 역까지 차) */
  startIdx: number;
  /** 첫 탑승지에 도착한 시각 */
  t: number;
  /** 첫 탑승 구간에서 고른 차편 */
  chosen: Chosen;
  /** 앞에 쌓인 단계·오차 (이어서 채움) */
  steps: TripStep[];
  uncParts: number[];
  estimated: boolean;
}

/** startIdx 구간의 차편(chosen)부터 끝까지: 기다림 → 탑승 → 환승 걷기 → 다음 차편 … → 도착지까지 걷기 */
function chainRest(input: PlanTripInput, start: ChainStart): { lines: string[]; arriveAt: number; estimated: boolean } {
  const { now, trip, data } = input;
  const segs = trip.segments;
  const speed = trip.walkSpeedKmh;
  const { steps, uncParts } = start;
  const lines: string[] = [];
  let estimated = start.estimated;
  let t = start.t;
  let chosen = start.chosen;

  for (let i = start.startIdx; i < segs.length; i++) {
    const seg = segs[i];
    if (i > start.startIdx) {
      const prev = segs[i - 1];
      const w = walkSecBetween(alightPoint(prev, trip.destination), boardPoint(seg, trip.destination), speed) + walkIntoSec(prev) + walkIntoSec(seg);
      const wUnc = w * UNCERTAINTY.walkRatio;
      if (w > 0) steps.push({ kind: 'walk', title: walkTitle('transfer', seg, trip.destination.name), startAt: t, endAt: t + w * 1000, estimated: false, uncertaintySec: Math.round(wUnc) });
      t += w * 1000;
      uncParts.push(wUnc);
      chosen = chooseNext(now, seg, data[i], t + BOARD_MARGIN_SEC * 1000);
    }
    lines.push(chosen.line);
    estimated ||= chosen.estimated;
    if (chosen.boardAt > t) {
      steps.push({
        kind: 'wait',
        title: `${lineLabel(seg, chosen.line)} 기다리기${chosen.estimated ? ' (추정)' : ''}`,
        startAt: t,
        endAt: chosen.boardAt,
        segmentIndex: i,
        line: chosen.line,
        mode: seg.mode,
        estimated: chosen.estimated,
        uncertaintySec: Math.round(chosen.depUnc),
      });
    }
    uncParts.push(chosen.depUnc);
    const ride = resolveRide(seg, data[i], chosen.line);
    const rUnc = rideUncertainty(ride.sec, ride.basis, ride.fromLeg);
    estimated ||= ride.basis === 'estimate';
    steps.push({
      kind: 'ride',
      title: rideTitle(seg, chosen.line) + (ride.basis === 'estimate' ? ' (추정)' : ''),
      startAt: chosen.boardAt,
      endAt: chosen.boardAt + ride.sec * 1000,
      segmentIndex: i,
      line: chosen.line,
      mode: seg.mode,
      estimated: ride.basis === 'estimate',
      uncertaintySec: Math.round(rUnc),
    });
    uncParts.push(rUnc);
    t = chosen.boardAt + ride.sec * 1000;
  }

  const last = segs[segs.length - 1];
  const wEnd = walkSecBetween(alightPoint(last, trip.destination), trip.destination, speed) + walkIntoSec(last);
  const wEndUnc = wEnd * UNCERTAINTY.walkRatio;
  if (wEnd > 0) steps.push({ kind: 'walk', title: walkTitle('dest', null, trip.destination.name), startAt: t, endAt: t + wEnd * 1000, estimated: false, uncertaintySec: Math.round(wEndUnc) });
  t += wEnd * 1000;
  uncParts.push(wEndUnc);

  return { lines, arriveAt: t, estimated };
}

/** 단일 버스 구간이면 버스 탑승 시간으로 차 시간을 더 정확히 (v1 carSec 와 같은 방식) */
function carLegs(trip: Trip, data: SegmentData[]): RouteLeg[] {
  if (trip.segments.length !== 1 || trip.segments[0].mode !== 'bus') return [];
  const seg = trip.segments[0];
  const d = data[0];
  const legs: RouteLeg[] = [];
  for (const [line, sec] of Object.entries(d?.rideSec ?? {})) {
    if (!(sec > 0)) continue;
    const basis = d?.rideBasis?.[line];
    if (basis === 'estimate') continue;
    const stops = seg.learned?.[line]?.samples.find((s) => s.stops)?.stops ?? 0;
    legs.push({ stops, roadM: 0, rideSec: sec });
  }
  return legs;
}

/**
 * 출발지 → (구간 0..upto-1 의 길을 따라) → to 까지 도로 거리 근사 (m).
 * 노선 구간(roadM)을 아는 버스 구간이 하나라도 있을 때만 값을 준다 (나머지 길은 직선 × 1.35).
 */
export function pathRoadM(from: LatLng, trip: Trip, upto: number, to: LatLng): number | null {
  const road = (a: LatLng, b: LatLng) => distanceM(a.latitude, a.longitude, b.latitude, b.longitude) * ROAD_DETOUR;
  let used = false;
  let m = 0;
  let at = from;
  for (let i = 0; i < Math.min(upto, trip.segments.length); i++) {
    const seg = trip.segments[i];
    const b = boardPoint(seg, at);
    const a = alightPoint(seg, b);
    m += road(at, b);
    const known =
      seg.mode === 'bus'
        ? Object.values(seg.legs ?? {})
            .filter((l) => !l.reverse && l.roadM > 0)
            .map((l) => l.roadM)
        : [];
    if (known.length) {
      m += Math.min(...known);
      used = true;
    } else m += road(b, a);
    at = a;
  }
  m += road(at, to);
  return used ? Math.round(m) : null;
}

/**
 * 차로 from → to (초, 출발 준비·주차 6분 포함). upto = 지나는 구간 수 (도착지까지면 segments.length).
 * 직선거리 추정, 버스로 잰 시간(단일 버스 구간), 노선 도로 거리 중 가장 짧은 값 (v1 carSec).
 */
export function carEstimateSec(from: LatLng, to: LatLng, trip: Trip, data: SegmentData[], upto = trip.segments.length): number {
  const legs: RouteLeg[] = upto >= trip.segments.length ? carLegs(trip, data) : [];
  const road = pathRoadM(from, trip, upto, to);
  if (road != null) legs.push({ stops: 0, roadM: road });
  return carSec(from, to, legs);
}

/** 차 이동 시간 오차 (± 초): 운전 시간의 20% (교통 상황 · 추정), 최소 2분 */
export const DRIVE_UNCERTAINTY_RATIO = 0.2;
/** 역까지 차: 주차(또는 내려 주기) 후 탑승지까지 초 */
export const PARK_RIDE_SEC = 4 * 60;

function driveUnc(sec: number): number {
  return Math.max(120, Math.max(0, sec - CAR_OVERHEAD_SEC) * DRIVE_UNCERTAINTY_RATIO);
}

/** 실시간 교통 운전 시간의 오차 비율 (TMAP) — 최소 1분 */
export const LIVE_DRIVE_UNCERTAINTY_RATIO = 0.1;

function validOverride(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

/**
 * 차 이동 시간 (초, 출발 준비·주차 포함) + 오차. override(실시간 운전 초)가 있으면 그것 + 준비 6분, 오차 ±10%.
 * 없으면 carEstimateSec 와 오차 ±20%.
 */
export function driveTime(
  override: number | null | undefined,
  estimate: () => number,
): { sec: number; unc: number; live: boolean } {
  const o = validOverride(override);
  if (o != null) return { sec: o + CAR_OVERHEAD_SEC, unc: Math.max(60, o * LIVE_DRIVE_UNCERTAINTY_RATIO), live: true };
  const sec = estimate();
  return { sec, unc: driveUnc(sec), live: false };
}

/** 차로 출발지(지금 위치) → 도착지 */
export function planCar(input: PlanTripInput): PlannedTrip {
  const { now, from, trip, data } = input;
  const dt = driveTime(input.driveSecOverride?.car, () => carEstimateSec(from, trip.destination, trip, data));
  const sec = dt.sec;
  const arriveAt = now + sec * 1000;
  const unc = Math.round(dt.unc);
  const step: TripStep = {
    kind: 'drive',
    title: `차로 ${trip.destination.name}까지 (${dt.live ? '실시간 교통' : '추정'})`,
    startAt: now,
    endAt: arriveAt,
    estimated: !dt.live,
    uncertaintySec: unc,
  };
  const option: PlannedOption = {
    lines: [],
    steps: [step],
    leaveBy: now,
    slackSec: 0,
    state: 'ok',
    arriveAt,
    uncertaintySec: unc,
    estimated: !dt.live,
  };
  return {
    at: now,
    tripId: trip.id,
    options: [option],
    best: option,
    car: { sec, arriveAt },
    recommend: 'car',
    headline: `차로 가세요 · ${hhmm(arriveAt)} 도착 (${plusMinus(unc)})`,
    detail: dt.live
      ? `차로 ${minText(sec)} (출발 준비·주차 포함, TMAP 실시간 교통 기준)`
      : `차로 ${minText(sec)} (출발 준비·주차 포함, 교통 상황에 따라 달라요)`,
  };
}

/** 역까지 차로 갈 구간 번호: parkRideSegment → 첫 지하철 구간 → 마지막 구간. 구간이 없으면 -1 */
export function parkRideIndex(trip: Trip): number {
  const n = trip.segments.length;
  if (!n) return -1;
  const k = trip.parkRideSegment;
  if (k != null && Number.isInteger(k) && k >= 0 && k < n) return k;
  const sub = trip.segments.findIndex((s) => s.mode === 'subway');
  return sub >= 0 ? sub : n - 1;
}

/**
 * 역까지 차: 지금 위치 → (차) → k 구간 탑승지 + 주차 4분 → k 구간부터 대중교통 (앞 구간은 건너뜀).
 * 구간이 없으면 null.
 */
export function planParkRide(input: PlanTripInput): PlannedTrip | null {
  const { now, from, trip, data } = input;
  const k = parkRideIndex(trip);
  if (k < 0) return null;
  const segs = trip.segments;
  const seg = segs[k];
  const board = boardPoint(seg, from);
  const dt = driveTime(input.driveSecOverride?.parkRide, () => carEstimateSec(from, board, trip, data, k));
  const drive = dt.sec;
  const dUnc = dt.unc;
  const park = PARK_RIDE_SEC + walkIntoSec(seg);
  const readyAt = now + (drive + park) * 1000;
  const needAt = readyAt + BOARD_MARGIN_SEC * 1000;
  const where = seg.mode === 'bus' ? `${placeName(seg, 'board')} 정류장` : placeName(seg, 'board');

  // 탈 수 있는 차편 최대 2개 + 맞는 차편이 없으면 배차 간격 추정
  const deps = eligibleDepartures(seg, data[k]).filter((d) => now + d.inSec * 1000 >= needAt);
  const starts: Chosen[] = deps.slice(0, 2).map((d) => ({
    line: d.line,
    boardAt: now + d.inSec * 1000,
    estimated: d.source === 'estimate',
    depUnc: UNCERTAINTY.departure[d.source],
  }));
  if (!starts.length) starts.push(chooseNext(now, seg, data[k], needAt));

  const options: PlannedOption[] = starts.map((chosen) => {
    const slack = (chosen.boardAt - needAt) / 1000;
    const steps: TripStep[] = [
      { kind: 'drive', title: `차로 ${where}까지 (${dt.live ? '실시간 교통' : '추정'})`, startAt: now, endAt: now + drive * 1000, estimated: !dt.live, uncertaintySec: Math.round(dUnc) },
      { kind: 'walk', title: `주차 후 ${where}로`, startAt: now + drive * 1000, endAt: readyAt, estimated: false, uncertaintySec: 0 },
    ];
    // 운전이 늦어져 차편을 놓칠 수 있을 때만 운전 오차를 도착 오차에 넣음
    const uncParts: number[] = slack < dUnc ? [dUnc] : [];
    const rest = chainRest(input, { startIdx: k, t: readyAt, chosen, steps, uncParts, estimated: true });
    const lines = [...segs.slice(0, k).map(() => ''), ...rest.lines];
    return {
      lines,
      steps,
      leaveBy: now + Math.max(0, slack) * 1000,
      slackSec: Math.round(slack),
      state: 'ok' as const,
      arriveAt: rest.arriveAt,
      uncertaintySec: combineUncertainty(uncParts),
      estimated: true,
    };
  });
  options.sort((a, b) => a.arriveAt - b.arriveAt);
  const best = options[0] ?? null;
  const label = best
    ? best.lines
        .map((l, i) => (i < k ? '' : lineLabel(segs[i], l)))
        .filter(Boolean)
        .join(' → ')
    : '';
  const headline = best ? `${where}까지 차로 · ${label} · ${hhmm(best.arriveAt)} 도착 (${plusMinus(best.uncertaintySec)})` : '';
  const detail = best
    ? [`${where}까지 차로 ${minText(drive)} + 주차 ${minText(PARK_RIDE_SEC)}`, ...best.steps.map(stepLine), dt.live ? '※ 운전 시간은 TMAP 실시간 교통 기준이에요' : '※ 운전 시간은 추정이에요'].join('\n')
    : '';
  return { at: now, tripId: trip.id, options, best, car: null, recommend: 'transit', headline, detail };
}

function plusMinus(sec: number): string {
  return `±${Math.max(1, Math.round(sec / 60))}분`;
}

function stepLine(s: TripStep): string {
  return `${hhmm(s.startAt)} ${s.title}`;
}

/**
 * 지금 출발하면 무엇을 타고, 어디서 갈아타고, 언제 도착하는지.
 * departures 의 inSec 은 모두 now 기준.
 */
export function planTrip(input: PlanTripInput): PlannedTrip {
  const { now, from, trip, data } = input;
  const segs = trip.segments;
  const modeWord = segs[0]?.mode === 'subway' ? '열차' : '버스';

  let options: PlannedOption[] = [];
  let walkFirst = 0;
  if (segs.length) {
    walkFirst = walkSecBetween(from, boardPoint(segs[0], from), trip.walkSpeedKmh) + walkIntoSec(segs[0]);
    options = eligibleDepartures(segs[0], data[0])
      .map((d) => chainOption(input, d, walkFirst))
      .sort((a, b) => a.arriveAt - b.arriveAt || b.slackSec - a.slackSec);
  }

  const catchable = options.filter((o) => o.state !== 'miss');
  const best =
    catchable.find((o) => o.state === 'ok' && o.arriveAt <= (catchable[0]?.arriveAt ?? 0) + PREFER_OK_WITHIN_SEC * 1000) ??
    catchable[0] ??
    null;

  const car = trip.hasCar
    ? (() => {
        const { sec } = driveTime(input.driveSecOverride?.car, () => carEstimateSec(from, trip.destination, trip, data));
        return { sec, arriveAt: now + sec * 1000 };
      })()
    : null;

  let recommend: TripPlan['recommend'] = best ? 'transit' : car ? 'car' : 'none';
  if (best && car && best.arriveAt - car.arriveAt >= CAR_PREFERENCE_SEC * 1000) recommend = 'car';

  const label = (o: PlannedOption) => o.lines.map((l, i) => lineLabel(segs[i], l)).join(' → ');
  let headline: string;
  let detail: string;
  if (recommend === 'car' && car) {
    headline = `차로 가세요 · ${hhmm(car.arriveAt)} 도착 예상`;
    detail = best
      ? `대중교통은 ${label(best)} 타면 ${hhmm(best.arriveAt)} 도착 (${plusMinus(best.uncertaintySec)}, 차보다 ${minText((best.arriveAt - car.arriveAt) / 1000)} 늦음)`
      : `지금 출발해서 탈 수 있는 ${modeWord}가 없습니다`;
  } else if (best) {
    const arrive = `${hhmm(best.arriveAt)} 도착 (${plusMinus(best.uncertaintySec)})`;
    headline = best.state === 'hurry' ? `${label(best)} · 서두르면 탈 수 있어요 · ${arrive}` : `${label(best)} 타세요 · ${arrive}`;
    const firstRide = best.steps.find((s) => s.kind === 'ride');
    const inSec = firstRide ? (firstRide.startAt - now) / 1000 : 0;
    const walkTxt = `${segs[0].mode === 'bus' ? '정류장' : '역'}까지 걸어서 ${minText(walkFirst)}`;
    const first =
      best.state === 'hurry'
        ? `${walkTxt}인데 ${modeWord}가 ${minText(inSec)} 뒤 도착 — 빠른 걸음이면 탈 수 있어요`
        : `${walkTxt} · ${modeWord} ${minText(inSec)} 뒤 도착 (${minText(best.slackSec)} 여유, ${hhmm(best.leaveBy)}까지 출발)`;
    const lines = [first, ...best.steps.map(stepLine)];
    if (best.estimated) lines.push('※ 일부 시각은 배차 간격·거리로 추정했어요');
    const next = catchable.find((o) => o !== best);
    if (next) lines.push(`다음: ${label(next)} → ${hhmm(next.arriveAt)} 도착`);
    if (car) lines.push(`차로 가면 ${hhmm(car.arriveAt)} 도착`);
    detail = lines.join('\n');
  } else {
    headline = `지금 출발해서 탈 수 있는 ${modeWord}가 없어요`;
    detail = options.length
      ? `가장 빠른 ${lineLabel(segs[0], options[0].lines[0])}은 놓쳐요 (걸어서 ${minText(walkFirst)})`
      : `도착 예정 ${modeWord} 정보가 없습니다`;
  }

  return { at: now, tripId: trip.id, options, best, car, recommend, headline, detail };
}

// ── v1 이전 ──

/** v1 CommuteProfile → v2 Trip (버스 한 구간, 잰 탑승 시간은 학습 표본으로) */
export function tripFromCommuteProfile(p: CommuteProfile): Trip {
  const learned: Record<string, RideStats> = {};
  for (const [route, leg] of Object.entries(p.legs ?? {})) {
    if (!leg.rideSec || leg.rideSec <= 0) continue;
    learned[route] = { samples: [{ sec: Math.round(leg.rideSec), at: leg.measuredAt ?? p.createdAt, ...(leg.stops > 0 ? { stops: leg.stops } : {}) }] };
  }
  const seg: BusSegment = {
    mode: 'bus',
    board: p.board,
    alight: p.alight,
    routes: [...p.routes],
    ...(Object.keys(learned).length ? { learned } : {}),
  };
  return {
    id: p.id,
    kind: p.label.includes('출근') ? 'work' : 'home',
    label: p.label,
    enabled: p.enabled,
    origin: { ...p.home },
    destination: { ...p.work },
    segments: [seg],
    walkSpeedKmh: p.walkSpeedKmh,
    hasCar: p.hasCar,
    windowStart: p.windowStart,
    windowEnd: p.windowEnd,
    days: [...p.days],
    originRadiusM: p.homeRadiusM,
    createdAt: p.createdAt,
  };
}

/** 버스 실시간 도착정보 → Departure (서비스에서 SegmentData 만들 때) */
export function departuresFromArrivals(arrivals: UnifiedArrival[]): Departure[] {
  return arrivals.map((a) => {
    const n = parseInt(a.prevStationCnt, 10);
    return {
      line: a.routeNo,
      inSec: a.arrSec,
      ...(Number.isFinite(n) ? { prevStops: n } : {}),
      ...(a.routeType ? { routeType: a.routeType } : {}),
      source: 'realtime' as const,
    };
  });
}
