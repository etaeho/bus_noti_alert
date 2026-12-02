/**
 * 도착 정확도 기록 저장소 (B1) — 'busalert:journeys:v1' (최신이 앞, 최대 200개)
 *
 * 이 모듈은 저장과 기록 만들기만 한다 (services/trips.ts 가 import → trips.ts 를 import 하지 않음).
 * 도착 감지 · 내 버스 추적은 services/journeyTrack.ts.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  DEST_RADIUS_M,
  activeJourneyFor,
  applyArriveBias,
  arrivalBias,
  expireJourneys,
  upsertJourney,
  type Journey,
  type JourneySource,
} from '../core/accuracy';
import type { AllModePlans } from '../core/modes';
import type { PlannedTrip } from '../core/trip';
import type { ModeDecision, TravelMode, Trip } from '../core/trip.types';

export const JOURNEYS_KEY = 'busalert:journeys:v1';
/** 도착지 지오펜스 identifier 접두어 (경로 지오펜스 태스크를 같이 씀) */
export const DEST_REGION_PREFIX = 'dest:';

export async function getJourneys(): Promise<Journey[]> {
  try {
    const raw = await AsyncStorage.getItem(JOURNEYS_KEY);
    const list = raw ? (JSON.parse(raw) as Journey[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function saveJourneys(list: Journey[]): Promise<void> {
  await AsyncStorage.setItem(JOURNEYS_KEY, JSON.stringify(list));
}

export async function clearJourneys(): Promise<void> {
  await AsyncStorage.removeItem(JOURNEYS_KEY);
}

/** 기록 하나 고쳐 쓰기 (최신 목록을 다시 읽음). 바꿨으면 고친 기록 */
export async function patchJourney(id: string, fn: (j: Journey) => Journey | null): Promise<Journey | null> {
  const list = await getJourneys();
  const i = list.findIndex((j) => j.id === id);
  if (i < 0) return null;
  const next = fn(list[i]);
  if (!next) return null;
  list[i] = next;
  await saveJourneys(list);
  return next;
}

/** 3시간 넘은 진행 중 기록 정리. 정리한 게 있으면 true */
export async function expireOldJourneys(now = Date.now()): Promise<boolean> {
  const { list, expired } = expireJourneys(await getJourneys(), now);
  if (!expired.length) return false;
  await saveJourneys(list);
  return true;
}

/** 진행 중인 기록 (3시간 안 · 도착 전) */
export async function activeJourneys(now = Date.now()): Promise<Journey[]> {
  return (await getJourneys()).filter((j) => activeJourneyFor([j], j.tripId, now) != null);
}

export function destRadiusM(trip: Pick<Trip, 'originRadiusM'>): number {
  return Math.max(100, trip.originRadiusM || DEST_RADIUS_M);
}

/** 진행 중 기록의 도착지 지오펜스 지역 (syncTripGeofences 가 출발지 지역과 함께 등록) */
export async function journeyDestRegions(trips: Trip[], now = Date.now()) {
  const act = await activeJourneys(now);
  return act
    .map((j) => trips.find((t) => t.id === j.tripId))
    .filter((t): t is Trip => !!t && Number.isFinite(t.destination.latitude) && !(t.destination.latitude === 0 && t.destination.longitude === 0))
    .map((t) => ({
      identifier: `${DEST_REGION_PREFIX}${t.id}`,
      latitude: t.destination.latitude,
      longitude: t.destination.longitude,
      radius: destRadiusM(t),
      notifyOnEnter: true,
      notifyOnExit: false,
    }));
}

// ───────────────────────── 보정 ─────────────────────────

/** 이 경로 · 지금 시간대의 방식별 도착 보정 (초) */
export async function arrivalBiasFor(trip: Pick<Trip, 'id'>, at: number): Promise<Record<TravelMode, number>> {
  const list = await getJourneys();
  return {
    transit: arrivalBias(list, trip.id, 'transit', at).biasSec,
    car: arrivalBias(list, trip.id, 'car', at).biasSec,
    'park-ride': arrivalBias(list, trip.id, 'park-ride', at).biasSec,
  };
}

/** 세 방식 계획에 보정 적용 (새 객체) */
export function calibratePlans(plans: AllModePlans, bias: Record<TravelMode, number>): AllModePlans {
  return {
    transit: applyArriveBias(plans.transit, bias.transit),
    car: plans.car ? applyArriveBias(plans.car, bias.car) : null,
    parkRide: plans.parkRide ? applyArriveBias(plans.parkRide, bias['park-ride']) : null,
  };
}

// ───────────────────────── 기록 ─────────────────────────

/**
 * 출발 안내 → 기록 (core/accuracy upsertJourney 규칙). 새로 만들었으면 true (도착지 지오펜스를 다시 등록해야 함).
 * 계획에 탈 수 있는 선택지(best)가 없으면 기록하지 않는다.
 */
export async function recordJourney(
  trip: Trip,
  decision: ModeDecision,
  plans: AllModePlans,
  source: JourneySource,
  departedAt: number,
): Promise<boolean> {
  const plan: PlannedTrip = (decision.mode === 'car' ? plans.car : decision.mode === 'park-ride' ? plans.parkRide : plans.transit) ?? plans.transit;
  const best = plan.best;
  if (!best) return false;
  const mode: TravelMode = plan === plans.transit ? 'transit' : decision.mode;
  const id = `${departedAt.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const { list, created, journey } = upsertJourney(
    await getJourneys(),
    {
      tripId: trip.id,
      label: trip.label,
      mode,
      departedAt,
      predictedArriveAt: best.arriveAt,
      uncertaintySec: best.uncertaintySec,
      biasSec: plan.arriveBiasSec ?? 0,
      lines: best.lines,
      steps: best.steps,
      source,
    },
    id,
  );
  if (!journey) return false;
  await saveJourneys(list);
  return created;
}
