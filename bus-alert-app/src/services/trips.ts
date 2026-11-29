/**
 * 출퇴근 경로 v2 — 서비스 계약 (2단계)
 *  services 작업자가 구현하고, ui 작업자는 이 시그니처만 보고 화면을 만든다.
 *  시그니처를 바꿔야 하면 이유를 보고할 것.
 */
import type { PlannedTrip } from '../core/trip';
import type { LatLng, Trip } from '../core/trip.types';

/** 저장된 경로 전부 (처음 호출 시 v1 출퇴근 설정을 Trip 으로 옮겨 저장) */
export async function getTrips(): Promise<Trip[]> {
  throw new Error('TODO(services): getTrips');
}

export async function upsertTrip(_trip: Trip): Promise<void> {
  throw new Error('TODO(services): upsertTrip');
}

export async function deleteTrip(_id: string): Promise<void> {
  throw new Error('TODO(services): deleteTrip');
}

/** 빈 Trip (편집 화면 새로 만들기용) */
export function newTrip(_kind: Trip['kind'], _label?: string): Trip {
  throw new Error('TODO(services): newTrip');
}

/**
 * 지금 보여 줄 경로 고르기
 *  - 시간대가 맞는 켜진 경로 중 출발지 반경 안이거나 가장 가까운(3km 이내) 것 → 퇴근 후 학원/헬스장에서도 맞는 경로
 *  - 없으면 다음에 시작하는 경로
 */
export function pickTripsForNow(_trips: Trip[], _here: LatLng | null, _now: number): Trip[] {
  throw new Error('TODO(services): pickTripsForNow');
}

/** 지금 판단 (버스·지하철 데이터 수집 → planTrip, 잰 탑승 시간 학습 저장). from 없으면 출발지 기준 */
export async function computeTripPlan(_trip: Trip, _from?: LatLng | null): Promise<PlannedTrip> {
  throw new Error('TODO(services): computeTripPlan');
}

/** 켜진 경로의 출발지들을 지오펜스로 등록 (앱 시작·저장 시 호출) */
export async function syncTripGeofences(): Promise<void> {
  throw new Error('TODO(services): syncTripGeofences');
}
