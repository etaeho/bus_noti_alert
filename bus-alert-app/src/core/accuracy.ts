/**
 * 도착 정확도 (B1) — 출발할 때 보여 준 예상 도착 시각과 실제 도착 시각 비교 · 보정 (순수 함수, React/Expo 의존 없음)
 *
 *  - Journey: 출발 안내(출발 알림 · 출발지 이탈 알림 · 출발 후 처음 계산한 계획) 1번 = 기록 1개
 *  - 도착: 도착지 반경에 들어온 시각 → errorSec = 실제 − 예상 (양수 = 늦게 도착)
 *  - 보정: 경로 · 이동 방식 · 시간대(timeBucket)별 최근 오차의 중앙값. 표본 5개 이상이고 |중앙값| > 60초일 때만
 *    계획의 도착 시각을 그만큼 옮긴다. 보정은 "보정 전 예상" 기준 오차(rawErrorSec)로 계산해서
 *    보정이 다음 보정을 지워 버리는 되먹임이 없다.
 *  - 요약: 최근 14일 중앙 |오차|, ±2분 안 비율, 이동 방식별
 */
import { hhmm } from './commute';
import { timeBucket, type TravelMode, type TripPlan } from './trip.types';

export const JOURNEY_MAX = 200;
/** 출발 뒤 이 시간 안에 도착하지 않으면 기록 종료 (도착 못 잼) */
export const JOURNEY_EXPIRE_MS = 3 * 3600_000;
/** 출발 뒤 이보다 빨리 "도착"하면 무시 (지오펜스 등록 직후 잘못 온 이벤트 등) */
export const JOURNEY_MIN_TRAVEL_MS = 2 * 60_000;
/** 도착 반경 기본값 m (Trip.originRadiusM 이 없을 때) */
export const DEST_RADIUS_M = 150;
/** 보정에 필요한 최소 표본 수 */
export const BIAS_MIN_SAMPLES = 5;
/** 이보다 작은 중앙 오차는 보정하지 않음 (초) */
export const BIAS_MIN_ABS_SEC = 60;
/** 보정에 쓰는 최근 표본 수 */
export const BIAS_RECENT = 20;
/** 이보다 큰 오차는 중간에 들른 것으로 보고 보정·통계에서 뺀다 (초) */
export const ERROR_OUTLIER_SEC = 45 * 60;
/** 이만큼 오래된 기록은 보정에 쓰지 않음 */
export const BIAS_MAX_AGE_MS = 60 * 24 * 3600_000;
/** 정확하다고 보는 범위 (± 초) */
export const WITHIN_SEC = 120;

export type JourneySource = 'depart' | 'exit' | 'app';
export type JourneyStatus = 'active' | 'arrived' | 'expired';

export interface JourneyStep {
  kind: string;
  title: string;
  startAt: number;
  endAt: number;
}

/** 내 버스 추적 결과 (B2) */
export interface JourneyBus {
  routeNo: string;
  vehicleno: string;
  boardedAt: number;
  alightedAt?: number;
  rideSec?: number;
  stops?: number;
}

export interface Journey {
  id: string;
  tripId: string;
  label: string;
  /** 'YYYY-MM-DD' (출발한 날, 기기 시간대) */
  day: string;
  departedAt: number;
  mode: TravelMode;
  /** 사용자에게 보여 준 예상 도착 시각 (보정 포함) */
  predictedArriveAt: number;
  uncertaintySec: number;
  /** 예상에 더한 보정 (초, 없으면 0) */
  biasSec?: number;
  lines: string[];
  steps: JourneyStep[];
  source: JourneySource;
  status: JourneyStatus;
  actualArriveAt?: number;
  /** 실제 − 예상 (초, 양수 = 늦음) */
  errorSec?: number;
  arrivalBy?: 'geofence' | 'location';
  bus?: JourneyBus;
}

/** 예상에서 보정을 뺀 계획 자체의 오차 (보정 계산용) */
export function rawErrorSec(j: Journey): number | null {
  if (j.status !== 'arrived' || j.errorSec == null || !Number.isFinite(j.errorSec)) return null;
  return j.errorSec + (j.biasSec ?? 0);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface JourneyInput {
  tripId: string;
  label: string;
  mode: TravelMode;
  departedAt: number;
  predictedArriveAt: number;
  uncertaintySec: number;
  biasSec?: number;
  lines: string[];
  steps: JourneyStep[];
  source: JourneySource;
}

/** 'YYYY-MM-DD' (기기 시간대) */
export function journeyDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 진행 중인(도착 전 · 3시간 안) 그 경로의 기록 */
export function activeJourneyFor(list: Journey[], tripId: string, now: number): Journey | null {
  return list.find((j) => j.tripId === tripId && j.status === 'active' && now - j.departedAt < JOURNEY_EXPIRE_MS) ?? null;
}

/**
 * 기록 추가/갱신 (새 배열, 최신이 앞, 최대 200개).
 *  - 같은 경로의 진행 중 기록이 있으면:
 *     'app' 은 아무것도 하지 않음 (이미 출발 안내를 기록함)
 *     'exit' 는 출발 시각·예상을 이탈 시점 것으로 갱신 (출발 알림 뒤 실제로 나간 때)
 *     'depart' 는 새 출발 알림이므로 교체
 *  - 없으면 새로 만든다.
 */
export function upsertJourney(list: Journey[], input: JourneyInput, id: string): { list: Journey[]; journey: Journey | null; created: boolean } {
  const cur = activeJourneyFor(list, input.tripId, input.departedAt);
  if (cur && input.source === 'app') return { list, journey: null, created: false };
  const steps = input.steps.slice(0, 12).map((s) => ({ kind: s.kind, title: s.title, startAt: s.startAt, endAt: s.endAt }));
  if (cur) {
    const next: Journey = {
      ...cur,
      label: input.label,
      mode: input.mode,
      departedAt: input.departedAt,
      day: journeyDay(input.departedAt),
      predictedArriveAt: input.predictedArriveAt,
      uncertaintySec: input.uncertaintySec,
      biasSec: input.biasSec ?? 0,
      lines: input.lines,
      steps,
      source: input.source,
    };
    return { list: list.map((j) => (j.id === cur.id ? next : j)), journey: next, created: false };
  }
  const j: Journey = {
    id,
    tripId: input.tripId,
    label: input.label,
    day: journeyDay(input.departedAt),
    departedAt: input.departedAt,
    mode: input.mode,
    predictedArriveAt: input.predictedArriveAt,
    uncertaintySec: input.uncertaintySec,
    biasSec: input.biasSec ?? 0,
    lines: input.lines,
    steps,
    source: input.source,
    status: 'active',
  };
  return { list: [j, ...list].slice(0, JOURNEY_MAX), journey: j, created: true };
}

/** 도착 처리. 진행 중이 아니거나 출발 2분 안이면 그대로(null) */
export function markArrived(j: Journey, at: number, by: 'geofence' | 'location'): Journey | null {
  if (j.status !== 'active' || at - j.departedAt < JOURNEY_MIN_TRAVEL_MS) return null;
  if (at - j.departedAt > JOURNEY_EXPIRE_MS) return null;
  return { ...j, status: 'arrived', actualArriveAt: at, errorSec: Math.round((at - j.predictedArriveAt) / 1000), arrivalBy: by };
}

/** 3시간 넘게 도착하지 않은 기록 → expired. 바뀐 것이 없으면 같은 배열 */
export function expireJourneys(list: Journey[], now: number): { list: Journey[]; expired: Journey[] } {
  const expired: Journey[] = [];
  const next = list.map((j) => {
    if (j.status === 'active' && now - j.departedAt >= JOURNEY_EXPIRE_MS) {
      const e = { ...j, status: 'expired' as const };
      expired.push(e);
      return e;
    }
    return j;
  });
  return { list: expired.length ? next : list, expired };
}

// ───────────────────────── 보정 ─────────────────────────

export interface ArrivalBias {
  /** 예상 도착에 더할 초 (보정 안 하면 0) */
  biasSec: number;
  /** 쓸 수 있는 표본 수 */
  n: number;
  /** 표본의 중앙 오차 (보정 여부와 상관없이) */
  medianSec: number | null;
}

/** 경로 · 방식 · 시간대(출발 시각 기준) 같은 최근 도착 기록 20개의 보정 전 오차 중앙값 → 보정 */
export function arrivalBias(list: Journey[], tripId: string, mode: TravelMode, at: number): ArrivalBias {
  const bucket = timeBucket(at);
  const errs: number[] = [];
  for (const j of list) {
    if (j.tripId !== tripId || j.mode !== mode || at - j.departedAt > BIAS_MAX_AGE_MS) continue;
    if (timeBucket(j.departedAt) !== bucket) continue;
    const e = rawErrorSec(j);
    if (e == null || Math.abs(e) > ERROR_OUTLIER_SEC) continue;
    errs.push(e);
  }
  // list 는 최신이 앞
  const use = errs.slice(0, BIAS_RECENT);
  if (!use.length) return { biasSec: 0, n: 0, medianSec: null };
  const med = median(use);
  const apply = use.length >= BIAS_MIN_SAMPLES && Math.abs(med) > BIAS_MIN_ABS_SEC;
  return { biasSec: apply ? Math.round(med) : 0, n: use.length, medianSec: Math.round(med) };
}

/** '보정 +2분' / '보정 −3분' */
export function biasText(biasSec: number): string {
  const m = Math.round(biasSec / 60);
  if (!m) return '';
  return `보정 ${m > 0 ? '+' : '−'}${Math.abs(m)}분`;
}

/**
 * 계획의 도착 시각을 biasSec 만큼 옮긴 새 계획 (차 비교 car 는 그대로).
 * 선택지 arriveAt · 마지막 단계 endAt · headline/detail 안의 "HH:MM 도착" 을 고치고,
 * detail 끝에 "보정 +2분 (지난 도착 기록 기준)" 을 붙인다. arriveBiasSec 에 기록.
 */
export function applyArriveBias<P extends TripPlan>(plan: P, biasSec: number): P {
  if (!biasSec || !Number.isFinite(biasSec)) return plan;
  const ms = biasSec * 1000;
  const map = new Map<string, string>();
  const shift = <O extends TripPlan['options'][number]>(o: O): O => {
    const arriveAt = o.arriveAt + ms;
    map.set(hhmm(o.arriveAt), hhmm(arriveAt));
    const steps = o.steps.map((s, i) => (i === o.steps.length - 1 ? { ...s, endAt: s.endAt + ms } : s));
    return { ...o, arriveAt, steps };
  };
  const options = plan.options.map(shift);
  const bestIdx = plan.best ? plan.options.indexOf(plan.best) : -1;
  const best = bestIdx >= 0 ? options[bestIdx] : plan.best ? shift(plan.best) : null;
  const fix = (text: string) => text.replace(/(\d{2}:\d{2}) 도착/g, (all, t: string) => (map.has(t) ? `${map.get(t)} 도착` : all));
  const hint = biasText(biasSec);
  const detail = fix(plan.detail) + (hint && plan.detail ? `\n${hint} (지난 도착 기록 기준)` : '');
  return { ...plan, options, best, headline: fix(plan.headline), detail, arriveBiasSec: biasSec };
}

// ───────────────────────── 요약 ─────────────────────────

export interface AccuracyStats {
  n: number;
  /** 중앙 |오차| 초 */
  medianAbsSec: number | null;
  /** 중앙 오차 초 (양수 = 보통 늦게 도착) */
  medianSec: number | null;
  /** ±2분 안 비율 0~100 */
  withinPct: number | null;
}

function statsOf(errs: number[]): AccuracyStats {
  if (!errs.length) return { n: 0, medianAbsSec: null, medianSec: null, withinPct: null };
  return {
    n: errs.length,
    medianAbsSec: Math.round(median(errs.map(Math.abs))),
    medianSec: Math.round(median(errs)),
    withinPct: Math.round((errs.filter((e) => Math.abs(e) <= WITHIN_SEC).length / errs.length) * 100),
  };
}

export interface AccuracySummary extends AccuracyStats {
  byMode: Partial<Record<TravelMode, AccuracyStats>>;
  /** 기간 안 기록 중 도착을 못 잰 수 */
  expired: number;
}

/** 최근 days 일 도착한 기록의 오차 요약 (사용자가 본 예상 기준, 45분 넘는 오차 제외) */
export function accuracySummary(list: Journey[], now: number, days = 14): AccuracySummary {
  const from = now - days * 24 * 3600_000;
  const recent = list.filter((j) => j.departedAt >= from);
  const ok = recent.filter((j) => j.status === 'arrived' && j.errorSec != null && Math.abs(j.errorSec) <= ERROR_OUTLIER_SEC);
  const byMode: Partial<Record<TravelMode, AccuracyStats>> = {};
  for (const m of ['transit', 'car', 'park-ride'] as TravelMode[]) {
    const e = ok.filter((j) => j.mode === m).map((j) => j.errorSec!);
    if (e.length) byMode[m] = statsOf(e);
  }
  return { ...statsOf(ok.map((j) => j.errorSec!)), byMode, expired: recent.filter((j) => j.status === 'expired').length };
}

/** '+3분 늦게' / '2분 일찍' / '정시' */
export function errorText(errorSec: number): string {
  const m = Math.round(errorSec / 60);
  if (!m) return '정시';
  return m > 0 ? `${m}분 늦게` : `${-m}분 일찍`;
}
