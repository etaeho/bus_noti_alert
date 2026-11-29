/**
 * 학습·정확도 — 사용자의 실제 데이터로 추정치를 점점 정확하게 만든다. (순수 함수, React/Expo 의존 없음)
 *
 *  1. 탑승 시간 학습: 직접 잰 탑승~하차 시간(RideSample)을 모아 시간대(timeBucket)별 중앙값으로 추정
 *  2. 걷는 속도 보정: 출발지 → 첫 탑승지까지 실제로 걸은 위치 기록으로 km/h 를 재고 지수평활
 *  3. 오차 범위: 구간별 ± 초를 제곱합의 제곱근으로 합친다 (TripOption.uncertaintySec)
 *  4. 실시간 도착정보로 "버스가 정류장을 지나갔다" 감지 → 탑승/하차 시각을 사용자 입력 없이 기록
 *
 * ± 값의 의미 (모든 helper 공통): 대략 1σ — "보통 이 정도 틀린다"는 전형적 오차(초).
 * 서로 독립인 오차는 분산이 더해지므로 합칠 때 RSS(√Σσ²)를 쓴다. 그냥 더하면(Σσ) 모든 구간이
 * 동시에 최악으로 틀리는 경우를 가정하게 되어 범위가 과장된다.
 */
import { distanceM } from './decide';
import { timeBucket, type RideSample, type RideStats } from './trip.types';
import type { UnifiedArrival } from './types';

const DAY_MS = 24 * 3600 * 1000;

// ───────────────────────── 1. 탑승 시간 학습 ─────────────────────────

/** 표본 최대 개수 (계약: 오래된 것부터 버려 최대 40개) */
export const RIDE_MAX_SAMPLES = 40;
/** 이 개수 이상 모이면 이상값을 거른다 (그 전엔 기준 중앙값이 불안정) */
export const RIDE_OUTLIER_MIN_SAMPLES = 5;
/** 중앙값의 몇 배 이상/이하면 이상값 (예: 버스 고장·다른 노선을 잘못 잰 경우, 앱이 늦게 깨어난 경우) */
export const RIDE_OUTLIER_FACTOR = 3;
/** 같은 시간대 표본이 이 개수 미만이면 전체 표본으로 추정 */
export const RIDE_BUCKET_MIN = 3;
/** 이 기간 안의 표본은 가중치 1, 그 뒤로는 이 기간마다 절반 */
export const RIDE_RECENT_MS = 14 * DAY_MS;
/** 아무리 오래돼도 남는 최소 가중치 */
export const RIDE_MIN_WEIGHT = 0.1;
/** 표본으로 인정하는 탑승 시간 범위 (초) */
export const RIDE_MIN_SEC = 30;
export const RIDE_MAX_SEC = 3 * 3600;

function plainMedian(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * 표본 추가. 터무니없는 값과 (표본 ≥5개일 때) 중앙값의 3배 초과·1/3 미만은 버린다.
 * 버리면 stats 를 그대로(복사본) 돌려준다. 최신 40개만 유지.
 */
export function addRideSample(stats: RideStats | undefined, sample: RideSample): RideStats {
  const samples = [...(stats?.samples ?? [])];
  const ok =
    Number.isFinite(sample.sec) &&
    Number.isFinite(sample.at) &&
    sample.sec >= RIDE_MIN_SEC &&
    sample.sec <= RIDE_MAX_SEC;
  if (!ok) return { samples };
  if (samples.length >= RIDE_OUTLIER_MIN_SAMPLES) {
    const med = plainMedian(samples.map((s) => s.sec));
    if (sample.sec > med * RIDE_OUTLIER_FACTOR || sample.sec < med / RIDE_OUTLIER_FACTOR) return { samples };
  }
  samples.push(sample);
  samples.sort((a, b) => a.at - b.at);
  return { samples: samples.slice(-RIDE_MAX_SAMPLES) };
}

/** 최근 14일 안은 1, 그 뒤로 14일마다 절반 (최소 0.1). 미래 시각 표본도 1. */
export function recencyWeight(sampleAt: number, at: number): number {
  const age = at - sampleAt;
  if (age <= RIDE_RECENT_MS) return 1;
  return Math.max(RIDE_MIN_WEIGHT, 0.5 ** ((age - RIDE_RECENT_MS) / RIDE_RECENT_MS));
}

/** 가중 분위수 (q ∈ [0,1]) — 누적 가중치의 중점 기준 선형 보간 */
export function weightedQuantile(items: { v: number; w: number }[], q: number): number {
  const s = items.filter((x) => x.w > 0).sort((a, b) => a.v - b.v);
  if (!s.length) return NaN;
  if (s.length === 1) return s[0].v;
  const total = s.reduce((t, x) => t + x.w, 0);
  // 각 표본의 위치 = (앞까지 누적 + 자기 가중치/2) / 전체
  let acc = 0;
  const pos = s.map((x) => {
    const p = (acc + x.w / 2) / total;
    acc += x.w;
    return p;
  });
  if (q <= pos[0]) return s[0].v;
  if (q >= pos[pos.length - 1]) return s[s.length - 1].v;
  for (let i = 1; i < s.length; i++) {
    if (q <= pos[i]) {
      const t = (q - pos[i - 1]) / (pos[i] - pos[i - 1]);
      return s[i - 1].v + t * (s[i].v - s[i - 1].v);
    }
  }
  return s[s.length - 1].v;
}

export interface RideEstimate {
  /** 추정 탑승 시간 (초, 정수) */
  sec: number;
  basis: 'learned';
  /** ± 초 (≈1σ). 사분위 범위/1.35 (정규분포에서 IQR ≈ 1.35σ), 최소 30초·중앙값의 5%, 표본 적으면 넓게 */
  spreadSec: number;
  /** 추정에 쓴 표본 수 */
  n: number;
  /** 같은 시간대 표본만 썼는지 */
  bucketOnly: boolean;
}

/**
 * 학습한 탑승 시간 추정. 같은 시간대(timeBucket) 표본이 3개 이상이면 그것만, 아니면 전체.
 * 최근 표본에 가중치를 더 준 가중 중앙값. 표본이 없으면 null.
 */
export function estimateRide(stats: RideStats | undefined, at: number): RideEstimate | null {
  const all = (stats?.samples ?? []).filter((s) => Number.isFinite(s.sec) && s.sec > 0);
  if (!all.length) return null;
  const bucket = timeBucket(at);
  const same = all.filter((s) => timeBucket(s.at) === bucket);
  const bucketOnly = same.length >= RIDE_BUCKET_MIN;
  const use = bucketOnly ? same : all;
  const items = use.map((s) => ({ v: s.sec, w: recencyWeight(s.at, at) }));
  const med = weightedQuantile(items, 0.5);
  const q1 = weightedQuantile(items, 0.25);
  const q3 = weightedQuantile(items, 0.75);
  let spread = (q3 - q1) / 1.35;
  // 표본이 적으면 IQR 자체가 믿을 수 없으므로 중앙값의 비율로 하한을 높인다
  const minFrac = use.length < 3 ? 0.2 : use.length < 6 ? 0.1 : 0.05;
  // 다른 시간대 표본까지 섞었으면 그만큼 덜 확실
  if (!bucketOnly && new Set(use.map((s) => timeBucket(s.at))).size > 1) spread *= 1.25;
  spread = Math.max(spread, 30, med * minFrac);
  return { sec: Math.round(med), basis: 'learned', spreadSec: Math.round(spread), n: use.length, bucketOnly };
}

// ───────────────────────── 2. 걷는 속도 보정 ─────────────────────────

export interface TrackPoint {
  latitude: number;
  longitude: number;
  /** epoch ms */
  at: number;
  /** 위치 정확도 반경 m (expo-location coords.accuracy) */
  accuracy?: number | null;
}

export interface WalkTrackOptions {
  /** 이보다 정확도가 나쁜 점은 버린다 (m). 기본 50 */
  maxAccuracyM?: number;
  /** 이보다 오래 한자리에 있으면 그 시간은 뺀다 (s). 신호 대기 정도(≤90초)는 걷는 시간에 포함. 기본 90 */
  maxPauseSec?: number;
  /** 정지로 보는 반경 (m). 기본 15 (GPS 흔들림 흡수) */
  stillRadiusM?: number;
  /** 최소 이동 거리 (m). 기본 150 */
  minPathM?: number;
  /** 이보다 빠른 구간은 걸음이 아님(차량·GPS 튐) → 거리·시간 모두 제외 (km/h). 기본 12 */
  maxSegmentKmh?: number;
  /** 결과로 인정하는 범위 (km/h). 기본 2.5–7 */
  minKmh?: number;
  maxKmh?: number;
}

export interface WalkTrackResult {
  kmh: number;
  pathM: number;
  movingSec: number;
  /** 빼 버린 긴 정지 시간 */
  pausedSec: number;
}

/** walkSpeedFromTrack 의 자세한 결과 (디버그·표시용). 조건에 안 맞으면 null */
export function analyzeWalkTrack(track: TrackPoint[], opts: WalkTrackOptions = {}): WalkTrackResult | null {
  const maxAcc = opts.maxAccuracyM ?? 50;
  const maxPause = (opts.maxPauseSec ?? 90) * 1000;
  const stillR = opts.stillRadiusM ?? 15;
  const minPath = opts.minPathM ?? 150;
  const maxSegMps = (opts.maxSegmentKmh ?? 12) / 3.6;
  const minKmh = opts.minKmh ?? 2.5;
  const maxKmh = opts.maxKmh ?? 7;

  const pts = track
    .filter(
      (p) =>
        Number.isFinite(p.latitude) &&
        Number.isFinite(p.longitude) &&
        Number.isFinite(p.at) &&
        (p.accuracy == null || p.accuracy <= maxAcc),
    )
    .sort((a, b) => a.at - b.at);
  if (pts.length < 2) return null;

  const d = (a: TrackPoint, b: TrackPoint) => distanceM(a.latitude, a.longitude, b.latitude, b.longitude);

  // 정지 구간 찾기: 기준점 pts[i] 반경 stillR 안에 머문 점들 [i..j].
  //  - 시간 폭이 maxPause 초과면 그 시간은 걷는 시간에서 뺀다 (긴 대기·가게 들름)
  //  - 짧으면(신호 대기) 시간은 포함하되, 거리는 i→j 직선 하나로 접는다 (제자리 GPS 흔들림이 거리를 부풀리지 않게)
  let pathM = 0;
  let movingMs = 0;
  let pausedMs = 0;
  const addSeg = (m: number, dt: number) => {
    if (dt <= 0) return;
    if (m / (dt / 1000) > maxSegMps) return; // 차량 속도·GPS 튐 → 거리·시간 모두 제외
    pathM += m;
    movingMs += dt;
  };
  for (let i = 0; i < pts.length - 1; ) {
    let j = i;
    while (j + 1 < pts.length && d(pts[i], pts[j + 1]) <= stillR) j++;
    if (j > i + 1) {
      const dt = pts[j].at - pts[i].at;
      if (dt > maxPause) pausedMs += dt;
      else addSeg(d(pts[i], pts[j]), dt);
      i = j;
    } else {
      addSeg(d(pts[i], pts[i + 1]), pts[i + 1].at - pts[i].at);
      i++;
    }
  }
  if (pathM < minPath || movingMs <= 0) return null;
  const kmh = pathM / 1000 / (movingMs / 3_600_000);
  if (!(kmh >= minKmh && kmh <= maxKmh)) return null;
  return { kmh, pathM, movingSec: movingMs / 1000, pausedSec: pausedMs / 1000 };
}

/** 실제 걸은 위치 기록 → 걷는 속도 km/h. 기록이 부족하거나 걸음으로 보기 어려우면 null */
export function walkSpeedFromTrack(track: TrackPoint[], opts?: WalkTrackOptions): number | null {
  return analyzeWalkTrack(track, opts)?.kmh ?? null;
}

export const WALK_ALPHA = 0.3;
export const WALK_MIN_KMH = 3;
export const WALK_MAX_KMH = 6.5;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * 지수평활: new = cur + α·(measured − cur), α = 0.3 → 한 번 잰 값이 30% 반영, 대략 최근 5~6번이 주로 영향.
 * 하루 짐이 많거나 뛰어간 한 번에 크게 흔들리지 않게. 결과는 3–6.5 km/h 로 제한.
 */
export function updateWalkSpeed(currentKmh: number, measuredKmh: number | null | undefined, alpha = WALK_ALPHA): number {
  const cur = Number.isFinite(currentKmh) && currentKmh > 0 ? currentKmh : 4.5;
  if (measuredKmh == null || !Number.isFinite(measuredKmh) || measuredKmh <= 0) {
    return clamp(cur, WALK_MIN_KMH, WALK_MAX_KMH);
  }
  return clamp(cur + alpha * (measuredKmh - cur), WALK_MIN_KMH, WALK_MAX_KMH);
}

// ───────────────────────── 3. 오차 범위 ─────────────────────────

/**
 * 독립인 ± 오차들을 합친다: √(Σ pᵢ²).
 * 걷기·차편 도착·탑승 시간의 오차는 서로 거의 독립이라 분산이 더해진다. 단순 합(Σ|pᵢ|)은
 * 모든 구간이 같은 방향으로 최대로 틀리는 경우라서 범위가 과장되고, 가장 큰 오차 하나보다는 항상 크거나 같다.
 * 음수·NaN 은 무시(절댓값 사용). 결과는 정수 초.
 */
export function combineUncertainty(parts: number[]): number {
  let s = 0;
  for (const p of parts) if (Number.isFinite(p)) s += p * p;
  return Math.round(Math.sqrt(s));
}

/** 걷기 ± — 걸음 시간의 15% (보정된 속도면 10%), 최소 10초 */
export function walkUncertainty(sec: number, calibrated = false): number {
  if (!(sec > 0)) return 0;
  return Math.max(10, sec * (calibrated ? 0.1 : 0.15));
}

/**
 * 차편이 탑승 위치에 오는 시각의 ± 초.
 *  - 버스 실시간: 30초 + 남은 시간의 10% (멀리 있을수록 신호·정체로 예측이 틀림), 최대 5분
 *  - 지하철 실시간: 20초 (선로 위라 거의 정시)
 *  - 지하철 시간표: 60초 / 버스 시간표: 3분 (대전 시내버스 시간표는 출발지 기준이라 중간 정류장은 많이 틀림)
 *  - estimate (배차간격 추정 등): 5분 또는 남은 시간의 50% 중 큰 값
 */
export function departureUncertainty(
  source: 'realtime' | 'timetable' | 'estimate',
  inSec = 0,
  mode: 'bus' | 'subway' = 'bus',
): number {
  const t = Math.max(0, inSec);
  if (source === 'realtime') return mode === 'subway' ? 20 : Math.min(300, 30 + 0.1 * t);
  if (source === 'timetable') return mode === 'subway' ? 60 : 180;
  return Math.max(300, 0.5 * t);
}

/**
 * 탑승~하차 시간의 ± 초 (SegmentData.rideBasis 에 맞춤).
 *  - measured (지금 같은 노선의 두 정류장 실시간으로 잰 값): 10%, 최소 30초
 *  - learned: estimateRide 의 spreadSec (없으면 15%)
 *  - timetable: 지하철 5% / 버스 20%, 최소 30초
 *  - estimate (거리·정거장 수 추정): 25%, 최소 60초
 */
export function rideUncertainty(
  sec: number,
  basis: 'measured' | 'learned' | 'timetable' | 'estimate',
  opts: { spreadSec?: number; mode?: 'bus' | 'subway' } = {},
): number {
  if (!(sec > 0)) return 0;
  switch (basis) {
    case 'measured':
      return Math.max(30, 0.1 * sec);
    case 'learned':
      return opts.spreadSec != null && opts.spreadSec > 0 ? opts.spreadSec : Math.max(30, 0.15 * sec);
    case 'timetable':
      return Math.max(30, (opts.mode === 'subway' ? 0.05 : 0.2) * sec);
    default:
      return Math.max(60, 0.25 * sec);
  }
}

// ───────────────────────── 4. 실시간 데이터로 탑승/하차 감지 ─────────────────────────

/** 이 초 안에 도착 예정이던 버스만 "곧 지나갈 버스"로 본다 */
export const PASS_NEAR_SEC = 120;
/** 같은 차량 번호가 없을 때, 가장 가까운 버스 도착 시간이 이만큼 늘면 앞 버스가 지나간 것 */
export const PASS_JUMP_SEC = 120;

export interface BusPassed {
  routeNo: string;
  /** 지나간 차량 (번호판·ID, 알면) */
  vehicle?: string;
  /** 정류장을 지난 것으로 보는 시각 추정 (epoch ms): 직전 폴링 시각 + 그때 남은 시간, 단 현재 폴링 시각 이하 */
  passedAt: number;
}

/**
 * 한 정류장의 연속된 두 번의 실시간 도착정보로 "routeNo 버스가 방금 이 정류장을 지나갔는지" 판단.
 *  - 직전에 PASS_NEAR_SEC 안에 오던 가장 가까운 버스가
 *  - (차량 번호가 있으면) 이번 목록에서 사라졌거나, (없으면) 가장 가까운 도착이 PASS_JUMP_SEC 이상 늘었을 때
 * 지나간 것만 알려 준다. 탑승 여부는 사용자 위치(정류장에서 차량 속도로 멀어짐)로 서비스가 확정한다.
 */
export function detectBusPassed(
  prev: UnifiedArrival[],
  curr: UnifiedArrival[],
  routeNo: string,
  prevAt: number,
  currAt: number,
): BusPassed | null {
  const key = routeNo.trim().toUpperCase();
  const of = (xs: UnifiedArrival[]) =>
    xs.filter((a) => a.routeNo.trim().toUpperCase() === key && Number.isFinite(a.arrSec)).sort((a, b) => a.arrSec - b.arrSec);
  const p = of(prev)[0];
  if (!p || p.arrSec > PASS_NEAR_SEC) return null;
  const c = of(curr);
  const elapsedSec = Math.max(0, (currAt - prevAt) / 1000);
  const plate = p.vehicleIdOrPlate?.trim();
  let passed: boolean;
  if (plate) {
    passed = !c.some((a) => a.vehicleIdOrPlate?.trim() === plate);
  } else {
    // 남은 시간이 흐른 시간만큼 줄어든 기대값보다 PASS_JUMP_SEC 이상 크면 다음 버스
    const expected = Math.max(0, p.arrSec - elapsedSec);
    passed = !c.length || c[0].arrSec - expected >= PASS_JUMP_SEC;
  }
  if (!passed) return null;
  return {
    routeNo: p.routeNo,
    vehicle: plate || undefined,
    passedAt: Math.min(currAt, prevAt + p.arrSec * 1000),
  };
}
