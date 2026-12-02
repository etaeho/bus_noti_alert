/**
 * 출발 알림 — 예전 "시간대 버스 알림"을 대신하는 출퇴근 경로 기능 (순수 로직, Expo/RN 의존 없음)
 *
 *  - 경로(Trip) 시간대 안에서 출발지 반경 안에 있으면, 오늘 방식의 첫 차편을 타려면 나가야 하는 시각
 *    (leaveBy) 이 departLeadMin 분 안으로 들어올 때 "지금 출발하세요" 를 하루 1번 보낸다.
 *  - 차로 가는 날은 시간대가 열린 뒤 처음 확인할 때 바로 (차 도착 예상 시각과 함께) 1번.
 *  - 계획 계산(버스 도착정보 조회)은 경로마다 60초에 1번까지만.
 */
import { hhmm, minText } from './commute';
import { distanceM } from './decide';
import { modeHeadline, planFor, type AllModePlans } from './modes';
import { lineLabel } from './trip';
import type { LatLng, ModeDecision, Trip } from './trip.types';
import { DEFAULT_ORIGIN_RADIUS_M, hasPlace, isTripWindowActive, nextWindowStart } from './tripData';

export const DEFAULT_DEPART_LEAD_MIN = 3;
export const DEPART_LEAD_CHOICES = [1, 3, 5, 10] as const;
/** 같은 경로의 출발 판단(도착정보 조회) 최소 간격 */
export const DEPART_CHECK_INTERVAL_MS = 60_000;
/** 시간대 시작 이만큼 전부터 위치 서비스를 켜 둔다 */
export const DEPART_SOON_MS = 10 * 60_000;
/** 위치가 이보다 오래됐으면 출발지에 있는지 판단하지 않는다 */
export const DEPART_LOCATION_MAX_AGE_MS = 3 * 60_000;
/** 출발 알림을 보낸 직후 출발지를 벗어나도 이 시간 안에는 이탈 안내를 또 보내지 않는다 */
export const DEPART_EXIT_QUIET_MS = 2 * 60_000;

/** 경로별 출발 알림 상태 (저장값) */
export interface DepartState {
  /** 마지막으로 출발 알림을 보낸 날 (localDateKey 형식이 아니어도 됨 — 서비스의 day 키와 같기만 하면) */
  day?: string;
  /** 보낸 시각 epoch ms */
  notifiedAt?: number;
  /** 마지막으로 계획을 계산한 시각 epoch ms */
  checkedAt?: number;
}

/** 이 경로가 출발 알림 대상인지 (켜짐 · 출발 알림 켬(기본) · 출발지 · 구간 있음) */
export function departAlertOn(trip: Trip): boolean {
  return trip.enabled && trip.departAlert !== false && hasPlace(trip.origin) && trip.segments.length > 0;
}

export function departLeadMin(trip: Pick<Trip, 'departLeadMin'>): number {
  const v = trip.departLeadMin;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DEFAULT_DEPART_LEAD_MIN;
}

/** 시간대가 열려 있거나 withinMs 안에 열리는지 */
export function isTripWindowActiveOrSoon(trip: Trip, now: number, withinMs = DEPART_SOON_MS): boolean {
  if (isTripWindowActive(trip, now)) return true;
  const next = nextWindowStart(trip, now);
  return next != null && next - now <= withinMs;
}

/** 출발 알림 때문에 위치 서비스가 지금 필요한지 */
export function tripServiceWanted(trips: Trip[], now: number): boolean {
  return trips.some((t) => departAlertOn(t) && isTripWindowActiveOrSoon(t, now));
}

/** 출발지 반경 안인지 */
export function isAtOrigin(trip: Trip, here: LatLng | null | undefined): boolean {
  if (!here || !hasPlace(here) || !hasPlace(trip.origin)) return false;
  const r = Math.max(50, trip.originRadiusM || DEFAULT_ORIGIN_RADIUS_M);
  return distanceM(here.latitude, here.longitude, trip.origin.latitude, trip.origin.longitude) <= r;
}

export interface DepartCheckInput {
  trip: Trip;
  now: number;
  /** 오늘 키 */
  day: string;
  here: (LatLng & { at?: number }) | null;
  state?: DepartState;
  /** 오늘 이미 출발지 이탈 안내를 보냈는지 (이미 나간 것) */
  exitNotifiedToday?: boolean;
}

/** 계획을 계산해 볼 차례인지 (조회 전 관문: 대상 · 시간대 · 오늘 안 보냄 · 출발지 안 · 60초 간격) */
export function departCheckDue(input: DepartCheckInput): boolean {
  const { trip, now, day, here, state, exitNotifiedToday } = input;
  if (!departAlertOn(trip)) return false;
  if (!isTripWindowActive(trip, now)) return false;
  if (exitNotifiedToday) return false;
  if (state?.day === day) return false;
  if (!here || (here.at != null && now - here.at > DEPART_LOCATION_MAX_AGE_MS)) return false;
  if (!isAtOrigin(trip, here)) return false;
  if (state?.checkedAt != null && now - state.checkedAt < DEPART_CHECK_INTERVAL_MS) return false;
  return true;
}

export interface DepartDecisionInput {
  decision: ModeDecision;
  /** 정한 방식의 가장 좋은 차편을 타려면 출발해야 하는 시각 (없으면 null) */
  leaveBy: number | null;
  now: number;
  leadMin: number;
}

/**
 * 계획을 본 뒤 지금 보낼지.
 *  - 차: 바로 (시간대 안 첫 확인)
 *  - 대중교통 · 역까지 차: leaveBy - now <= leadMin 분 (이미 지났어도 = 서둘러야 함 → 보냄)
 *  - 탈 차편이 없으면 보내지 않고 다음 확인을 기다림
 */
export function shouldDepartNotify({ decision, leaveBy, now, leadMin }: DepartDecisionInput): boolean {
  if (decision.mode === 'car') return true;
  if (leaveBy == null || !Number.isFinite(leaveBy)) return false;
  return leaveBy - now <= Math.max(0, leadMin) * 60_000;
}

/** 출발 알림 직후 이탈 안내를 건너뛸지 */
export function suppressExitAfterDepart(state: DepartState | undefined, now: number): boolean {
  return state?.notifiedAt != null && now - state.notifiedAt >= 0 && now - state.notifiedAt < DEPART_EXIT_QUIET_MS;
}

function plusMinus(sec: number): string {
  return `±${Math.max(1, Math.round(sec / 60))}분`;
}

/**
 * 알림 문구. 예) 제목 '출근길 · 지금 출발하세요', 본문 첫 줄 '311번 4분 뒤 · 08:42 도착 (±2분)'
 * 그 아래 정한 방식의 상세 (걷기 · 기다리기 · 타기 단계).
 */
export function departMessage(trip: Trip, decision: ModeDecision, plans: AllModePlans, now: number): { title: string; body: string } {
  const plan = planFor(plans, decision.mode) ?? plans.transit;
  const best = plan.best;
  let first = modeHeadline(decision, plans, trip);
  if (decision.mode === 'transit' && best) {
    const ride = best.steps.find((s) => s.kind === 'ride');
    const seg = ride?.segmentIndex != null ? trip.segments[ride.segmentIndex] : trip.segments[0];
    const line = ride?.line ?? best.lines[0];
    if (ride && seg && line) {
      first = `${lineLabel(seg, line)} ${minText((ride.startAt - now) / 1000)} 뒤 · ${hhmm(best.arriveAt)} 도착 (${plusMinus(best.uncertaintySec)})`;
    }
  }
  const hurry = best && best.leaveBy < now - 30_000 && decision.mode !== 'car';
  return {
    title: `${trip.label} · ${hurry ? '서둘러 출발하세요' : '지금 출발하세요'}`,
    body: plan.detail ? `${first}\n${plan.detail}` : first,
  };
}
