/**
 * 출퇴근 판단 실행부
 *  - computePlan: 두 정류장 도착정보를 불러와 판단 (탑승 정류장 + 하차 정류장, API 2번)
 *  - syncCommuteGeofences: 켜진 출퇴근의 "집" 반경을 OS 지오펜스로 등록
 *  - handleGeofenceEvent: 집 반경을 벗어나면(시간대·요일이 맞을 때 하루 1번) 판단 알림
 */
import * as Location from 'expo-location';

import { fetchArrivals } from '../core/busApi';
import { planCommute, type CommutePlan, type CommuteProfile, type LatLng } from '../core/commute';
import { getActiveWindow } from '../core/schedule';
import type { StopCandidate, UnifiedArrival } from '../core/types';
import { CHANNEL_BUS, deliver } from './notify';
import {
  appendLog,
  getApiKey,
  getCommutes,
  markCommuteNotified,
  saveCommuteLegs,
  wasCommuteNotified,
} from './storage';

export const COMMUTE_GEOFENCE_TASK = 'bus-alert-commute-geofence';

async function arrivalsAt(key: string, s: StopCandidate): Promise<UnifiedArrival[]> {
  return fetchArrivals(key, {
    region: s.region,
    stopNo: s.stopNo,
    stationId: s.stationId,
    cityCode: s.cityCode,
    stopName: s.stopName,
    routes: [],
  });
}

/** 지금 판단 (from 이 없으면 집에서 출발한다고 보고 계산) */
export async function computePlan(profile: CommuteProfile, from?: LatLng | null): Promise<CommutePlan> {
  const key = await getApiKey();
  const [board, alight] = await Promise.all([
    arrivalsAt(key, profile.board),
    arrivalsAt(key, profile.alight).catch(() => [] as UnifiedArrival[]),
  ]);
  const plan = planCommute({ now: Date.now(), from: from ?? profile.home, profile, arrivals: board, alightArrivals: alight });
  await saveCommuteLegs(profile.id, plan.measured).catch(() => {});
  return plan;
}

function dayKey(d = new Date()): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 켜진 출퇴근의 집 반경을 지오펜스로 (위치 "항상 허용"이 있어야 동작) */
export async function syncCommuteGeofences(): Promise<void> {
  try {
    const list = (await getCommutes()).filter((c) => c.enabled && c.home.latitude && c.home.longitude);
    const started = await Location.hasStartedGeofencingAsync(COMMUTE_GEOFENCE_TASK).catch(() => false);
    if (!list.length) {
      if (started) await Location.stopGeofencingAsync(COMMUTE_GEOFENCE_TASK);
      return;
    }
    const bg = await Location.getBackgroundPermissionsAsync();
    if (!bg.granted) return;
    await Location.startGeofencingAsync(
      COMMUTE_GEOFENCE_TASK,
      list.map((c) => ({
        identifier: c.id,
        latitude: c.home.latitude,
        longitude: c.home.longitude,
        radius: Math.max(100, c.homeRadiusM || 150),
        notifyOnEnter: false,
        notifyOnExit: true,
      })),
    );
  } catch (e) {
    await appendLog(`지오펜스 등록 실패: ${(e as Error).message}`).catch(() => {});
  }
}

/** 집 반경을 벗어났을 때 */
export async function handleCommuteExit(regionId: string): Promise<void> {
  const profile = (await getCommutes()).find((c) => c.id === regionId);
  if (!profile?.enabled) return;
  const now = new Date();
  if (!getActiveWindow(profile, now)) return;
  const day = dayKey(now);
  if (await wasCommuteNotified(profile.id, day)) return;
  await markCommuteNotified(profile.id, day);
  let from: LatLng | null = null;
  try {
    const pos = await Location.getLastKnownPositionAsync({ maxAge: 3 * 60_000 });
    if (pos) from = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
  } catch {
    // 집 좌표로
  }
  try {
    const plan = await computePlan(profile, from);
    await deliver({ key: `commute-${profile.id}-${day}`, title: `${profile.label} · ${plan.headline}`, body: plan.detail }, CHANNEL_BUS);
  } catch (e) {
    await appendLog(`출근길 판단 실패: ${(e as Error).message}`).catch(() => {});
  }
}
