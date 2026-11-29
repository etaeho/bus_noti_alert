/**
 * 이동 방식 (v2.1) — 대중교통 / 차 / 역까지 차 (순수 함수)
 *
 *  - planTripMode: 한 가지 방식으로 경로 계산 (transit = planTrip 그대로)
 *  - planAllModes: 세 방식 모두 (화면에서 비교 · 알림에서 결정한 방식 안내)
 *  - decideMode: 오늘 어떤 방식으로 갈지와 그 근거
 *      직접 고름 > 운전 중 감지 > 차로 가는 날짜 > 캘린더 일정(키워드) > 차로 가는 요일
 *      > 늦을 것 같음(목표 도착 시각 기준, 제안만) > 대중교통
 *  - detectDriving: 출발지를 벗어난 뒤 위치 기록으로 운전 중인지
 *  - modeHeadline: 결정에 맞는 알림 제목 한 줄
 */
import { hhmm, minText } from './commute';
import { distanceM } from './decide';
import { planCar, planParkRide, planTrip, type PlannedTrip, type PlanTripInput } from './trip';
import type { LatLng, ModeDecision, TravelMode, Trip } from './trip.types';

export type { ModeDecision, TravelMode };

/** 캘린더 일정 제목에 이 단어가 있으면 차로 가는 날 (trip.carKeywords 가 없을 때) */
export const DEFAULT_CAR_KEYWORDS = ['당직'];
/** 운전으로 보는 속도 km/h */
export const DRIVING_KMH = 20;
/** 이 속도가 이만큼 이어지면 운전 중 */
export const DRIVING_SUSTAIN_SEC = 60;
/** 첫 탑승지 이 반경에 들어온 뒤의 이동은 보지 않음 (버스·지하철을 탄 것) */
export const DRIVING_BOARD_RADIUS_M = 60;

const WEEKDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

export function planTripMode(input: PlanTripInput, mode: TravelMode): PlannedTrip {
  if (mode === 'car') return planCar(input);
  if (mode === 'park-ride') return planParkRide(input) ?? planCar(input);
  return planTrip(input);
}

export interface AllModePlans {
  transit: PlannedTrip;
  /** 차가 없으면 (trip.hasCar false) null */
  car: PlannedTrip | null;
  /** 차가 없거나 구간이 없으면 null */
  parkRide: PlannedTrip | null;
}

export function planAllModes(input: PlanTripInput): AllModePlans {
  const transit = planTrip(input);
  if (!input.trip.hasCar) return { transit, car: null, parkRide: null };
  return { transit, car: planCar(input), parkRide: planParkRide(input) };
}

/** 'YYYY-MM-DD' (기기 시간대) */
export function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 캘린더 일정 제목이 차로 가는 날 키워드를 포함하는지 */
export function matchesCarKeyword(title: string, keywords?: string[]): string | null {
  const list = (keywords?.length ? keywords : DEFAULT_CAR_KEYWORDS).map((k) => k.trim()).filter(Boolean);
  const t = title.toLowerCase();
  return list.find((k) => t.includes(k.toLowerCase())) ?? null;
}

/** 오늘(now 의 날짜) 목표 도착 시각 epoch ms, 없으면 null */
export function targetArriveAt(trip: Trip, now: number): number | null {
  const ta = trip.targetArrive;
  if (!ta) return null;
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), ta.hour, ta.minute, 0, 0).getTime();
}

export interface DecideModeInput {
  trip: Trip;
  now: number;
  /** 오늘 직접 고른 방식 */
  manual?: TravelMode | null;
  /** 캘린더에서 찾은 오늘 일정 (제목에 키워드가 있어야 함) */
  calendarCarDay?: { title: string } | null;
  /** 출발 후 운전 중으로 감지됨 */
  drivingDetected?: boolean;
  /** 늦음 판단용 — 대중교통 계산 결과 */
  transitPlan?: PlannedTrip | null;
  /** 늦음 판단용 — 없으면 transitPlan.car 를 씀 */
  carPlan?: PlannedTrip | null;
  parkRidePlan?: PlannedTrip | null;
}

export function decideMode(input: DecideModeInput): ModeDecision {
  const { trip, now, manual, calendarCarDay, drivingDetected, transitPlan } = input;
  if (manual) return { mode: manual, reason: 'manual', note: '오늘 직접 고름' };
  if (drivingDetected) return { mode: 'car', reason: 'detected-driving', note: '운전 중으로 보여요' };
  if (trip.carDates?.includes(localDateKey(now))) return { mode: 'car', reason: 'car-date', note: '오늘은 차로 가는 날' };
  if (calendarCarDay?.title) {
    const kw = matchesCarKeyword(calendarCarDay.title, trip.carKeywords);
    if (kw) return { mode: 'car', reason: 'calendar', note: `캘린더: ${calendarCarDay.title.trim()}` };
  }
  const wd = new Date(now).getDay();
  if (trip.carWeekdays?.some((d) => d === wd)) return { mode: 'car', reason: 'car-weekday', note: `${WEEKDAY_NAMES[wd]}요일은 차로` };

  // 늦을 것 같으면 제안: 대중교통 도착이 목표보다 늦고, 차 / 역까지 차가 제시간이면 그중 빠른 쪽
  const target = targetArriveAt(trip, now);
  const transitAt = transitPlan?.best?.arriveAt;
  if (target != null && transitAt != null && transitAt > target && trip.hasCar) {
    const carAt = input.carPlan?.best?.arriveAt ?? transitPlan?.car?.arriveAt ?? null;
    const prAt = input.parkRidePlan?.best?.arriveAt ?? null;
    const onTime: { mode: TravelMode; at: number }[] = [];
    if (carAt != null && carAt <= target) onTime.push({ mode: 'car', at: carAt });
    if (prAt != null && prAt <= target) onTime.push({ mode: 'park-ride', at: prAt });
    onTime.sort((a, b) => a.at - b.at);
    if (onTime.length) {
      const lateMin = Math.max(1, Math.round((transitAt - target) / 60_000));
      return { mode: onTime[0].mode, reason: 'late', note: `대중교통으로는 ${lateMin}분 늦음` };
    }
  }
  return { mode: 'transit', reason: 'default' };
}

export function planFor(plans: AllModePlans, mode: TravelMode): PlannedTrip | null {
  return mode === 'car' ? plans.car : mode === 'park-ride' ? plans.parkRide : plans.transit;
}

/**
 * 결정에 맞는 알림 제목.
 *  - 캘린더: '오늘은 당직 · 차로 가세요 · 08:35 도착'
 *  - 늦음: '역까지 차로 가면 08:51 (대중교통 09:07, 7분 늦음)'
 *  - 그 밖: 고른 방식의 headline (차 요일·날짜는 앞에 이유)
 */
export function modeHeadline(decision: ModeDecision, plans: AllModePlans, trip: Trip): string {
  const plan = planFor(plans, decision.mode) ?? plans.transit;
  const at = plan.best?.arriveAt;
  if (decision.reason === 'late' && at != null) {
    const tAt = plans.transit.best?.arriveAt;
    const target = targetArriveAt(trip, plan.at);
    const how = decision.mode === 'park-ride' ? '역까지 차로 가면' : '차로 가면';
    const late = tAt != null && target != null ? `, ${minText((tAt - target) / 1000)} 늦음` : '';
    return `${how} ${hhmm(at)} (대중교통 ${tAt != null ? hhmm(tAt) : '?'}${late})`;
  }
  if (decision.mode === 'transit' || at == null) return plan.headline;
  const how = decision.mode === 'park-ride' ? '역까지 차로 가세요' : '차로 가세요';
  const why =
    decision.reason === 'calendar' && decision.note
      ? `오늘은 ${decision.note.replace(/^캘린더:\s*/, '')} · `
      : decision.reason === 'car-weekday' || decision.reason === 'car-date'
        ? `${decision.note} · `
        : '';
  return `${why}${how} · ${hhmm(at)} 도착`;
}

export interface DrivePoint extends LatLng {
  at: number;
  accuracy?: number | null;
}

/**
 * 출발지를 벗어난 뒤 위치 기록으로 운전 중인지: 첫 탑승지 60m 안에 들어오기 전에
 * 이어지는 위치들이 20km/h 넘는 속도로 60초 이상 이어지면 true. 정확도 100m 넘는 점은 뺌.
 */
export function detectDriving(points: DrivePoint[], firstBoardPoint?: LatLng | null): boolean {
  const pts = points
    .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && (p.accuracy == null || p.accuracy <= 100))
    .sort((a, b) => a.at - b.at);
  let runSec = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (firstBoardPoint && distanceM(a.latitude, a.longitude, firstBoardPoint.latitude, firstBoardPoint.longitude) <= DRIVING_BOARD_RADIUS_M) break;
    const dt = (b.at - a.at) / 1000;
    if (dt <= 0) continue;
    const kmh = (distanceM(a.latitude, a.longitude, b.latitude, b.longitude) / dt) * 3.6;
    if (kmh > DRIVING_KMH) {
      runSec += dt;
      if (runSec >= DRIVING_SUSTAIN_SEC) return true;
    } else runSec = 0;
  }
  return false;
}
