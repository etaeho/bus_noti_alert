/**
 * 출퇴근 경로 v2 — 서비스 (2단계)
 *  - 저장소 'busalert:trips:v2' (처음 읽을 때 v1 출퇴근 설정을 Trip 으로 옮김, v1 데이터는 그대로 둠)
 *  - computeTripPlan: 구간별 버스 실시간/지하철 모델 → planTrip, 잰 탑승 시간 학습
 *  - 출발지마다 지오펜스 (퇴근 후 학원/헬스장 출발도 각각 Trip) → 벗어나면 하루 1번 안내 알림
 *  - 걷는 속도 보정: 출발지 이탈 위치·시각 → 첫 탑승지 도착 시각 (core/tripData walkSpeedFromExit)
 *
 * 순수 로직은 core/tripData.ts (테스트 대상). 시그니처는 ui 작업자와의 계약.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';

import { fetchArrivals } from '../core/busApi';
import { distanceM } from '../core/decide';
import { updateWalkSpeed, type TrackPoint } from '../core/learn';
import { subwaySegmentData } from '../core/subway';
import { boardPoint, planTrip, tripFromCommuteProfile, type PlannedTrip } from '../core/trip';
import {
  WALK_ARRIVE_M,
  WALK_TRACK_MAX_MS,
  busSegmentData,
  hasPlace,
  isTripWindowActive,
  learnFromMeasured,
  subwayLearnedOverride,
  walkSpeedFromExit,
  type BusSegmentData,
  type WalkTrack,
} from '../core/tripData';
import type { LatLng, SegmentData, Trip } from '../core/trip.types';
import type { StopCandidate, UnifiedArrival } from '../core/types';
import { CHANNEL_BUS, deliver } from './notify';
import { appendLog, getApiKey, getCommutes } from './storage';

export { newTrip, pickTripsForNow } from '../core/tripData';

export const TRIP_GEOFENCE_TASK = 'bus-alert-trip-geofence';
/** v1 출퇴근 지오펜스 태스크 이름 (등록돼 있으면 멈춤) */
const V1_COMMUTE_GEOFENCE_TASK = 'bus-alert-commute-geofence';

const TRIPS_KEY = 'busalert:trips:v2';
const NOTIFIED_KEY = 'busalert:tripNotified:v2';
const WALK_KEY = 'busalert:tripWalk:v2';

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  await AsyncStorage.setItem(key, JSON.stringify(value));
}

async function saveTrips(list: Trip[]): Promise<void> {
  await writeJson(TRIPS_KEY, list);
}

// ───────────────────────── 저장소 ─────────────────────────

/** 저장된 경로 전부 (처음 호출 시 v1 출퇴근 설정을 Trip 으로 옮겨 저장) */
export async function getTrips(): Promise<Trip[]> {
  const raw = await AsyncStorage.getItem(TRIPS_KEY).catch(() => null);
  if (raw != null) {
    try {
      const list = JSON.parse(raw) as Trip[];
      if (Array.isArray(list)) return list;
    } catch {
      // 깨진 값 → 아래에서 다시 이전
    }
  }
  const v1 = await getCommutes().catch(() => []);
  const migrated = v1.map((p) => tripFromCommuteProfile(p));
  await saveTrips(migrated).catch(() => {});
  if (migrated.length) await appendLog(`출퇴근 설정 ${migrated.length}개를 v2 경로로 옮겼습니다`).catch(() => {});
  return migrated;
}

export async function upsertTrip(trip: Trip): Promise<void> {
  const list = await getTrips();
  const i = list.findIndex((t) => t.id === trip.id);
  if (i >= 0) list[i] = trip;
  else list.push(trip);
  await saveTrips(list);
}

export async function deleteTrip(id: string): Promise<void> {
  await saveTrips((await getTrips()).filter((t) => t.id !== id));
  const n = await readJson<Record<string, string>>(NOTIFIED_KEY, {});
  if (id in n) {
    delete n[id];
    await writeJson(NOTIFIED_KEY, n);
  }
  const w = await readJson<Record<string, WalkTrack>>(WALK_KEY, {});
  if (id in w) {
    delete w[id];
    await writeJson(WALK_KEY, w);
  }
}

/** 저장된 Trip 일부만 고쳐 쓰기 (화면에서 동시에 편집해도 학습값만 덮어쓰도록 최신 값을 다시 읽음) */
async function patchTrip(id: string, fn: (t: Trip) => boolean): Promise<void> {
  const list = await getTrips();
  const t = list.find((x) => x.id === id);
  if (t && fn(t)) await saveTrips(list);
}

// ───────────────────────── 판단 ─────────────────────────

function arrivalsAt(key: string, s: StopCandidate): Promise<UnifiedArrival[]> {
  return fetchArrivals(key, {
    region: s.region,
    stopNo: s.stopNo,
    stationId: s.stationId,
    cityCode: s.cityCode,
    stopName: s.stopName,
    routes: [],
  });
}

/** 지금 판단 (버스·지하철 데이터 수집 → planTrip, 잰 탑승 시간 학습 저장). from 없으면 출발지 기준 */
export async function computeTripPlan(trip: Trip, from?: LatLng | null): Promise<PlannedTrip> {
  const now = Date.now();
  const segs = trip.segments;
  const key = segs.length ? await getApiKey() : '';
  const data: SegmentData[] = new Array(segs.length);

  const one = async (i: number): Promise<void> => {
    const seg = segs[i];
    if (seg.mode === 'bus') {
      const [boardRes, alight] = await Promise.all([
        arrivalsAt(key, seg.board).then(
          (v) => ({ ok: true as const, v }),
          (e: Error) => ({ ok: false as const, e }),
        ),
        arrivalsAt(key, seg.alight).catch(() => [] as UnifiedArrival[]),
      ]);
      let board: UnifiedArrival[] = [];
      if (boardRes.ok) board = boardRes.v;
      else {
        // 첫 구간 실패는 화면에 보여 줌, 뒤 구간은 배차 간격 추정으로
        if (i === 0) throw boardRes.e;
        await appendLog(`${trip.label} 구간${i + 1} 도착정보 실패: ${boardRes.e.message}`).catch(() => {});
      }
      data[i] = busSegmentData(seg, board, alight, now);
    } else {
      const d = await subwaySegmentData(key, seg, now, { useApi: false }).catch(
        () => ({ departures: [], rideSec: {} }) as SegmentData,
      );
      data[i] = subwayLearnedOverride(seg, d, now);
    }
  };
  // TAGO 요청 큐가 있지만 한 번에 몰리지 않게: 최대 2구간씩 (구간마다 정류장 2곳)
  for (let i = 0; i < segs.length; i += 2) {
    await Promise.all([one(i), ...(i + 1 < segs.length ? [one(i + 1)] : [])]);
  }

  const plan = planTrip({ now, from: from ?? trip.origin, trip, data });

  // 학습: 실시간으로 잰 버스 탑승 시간 → 노선별 표본 (10분에 1개)
  const learnedPatch = new Map<number, NonNullable<ReturnType<typeof learnFromMeasured>>>();
  segs.forEach((seg, i) => {
    if (seg.mode !== 'bus') return;
    const d = data[i] as BusSegmentData;
    if (!d || !Object.keys(d.measured).length) return;
    const next = learnFromMeasured(seg.learned, d.measured, d.measuredBoardAt, now);
    if (next) learnedPatch.set(i, next);
  });
  if (learnedPatch.size) {
    await patchTrip(trip.id, (t) => {
      let changed = false;
      for (const [i, learned] of learnedPatch) {
        const s = t.segments[i];
        const orig = segs[i];
        // 편집으로 구간이 바뀌었으면 저장하지 않음
        if (s?.mode !== 'bus' || orig.mode !== 'bus' || s.board.stationId !== orig.board.stationId || s.alight.stationId !== orig.alight.stationId) continue;
        s.learned = { ...(s.learned ?? {}), ...learned };
        changed = true;
      }
      return changed;
    }).catch(() => {});
  }

  // 걷는 속도: 출발지를 벗어난 뒤 앱을 열어 탑승지 근처에서 보는 경우
  if (from && hasPlace(from)) await noteTripWalkPositions([{ latitude: from.latitude, longitude: from.longitude, at: now }]).catch(() => {});

  return plan;
}

// ───────────────────────── 지오펜스 ─────────────────────────

/** 켜진 경로의 출발지들을 지오펜스로 등록 (앱 시작·저장 시 호출) */
export async function syncTripGeofences(): Promise<void> {
  try {
    const v1Started = await Location.hasStartedGeofencingAsync(V1_COMMUTE_GEOFENCE_TASK).catch(() => false);
    if (v1Started) await Location.stopGeofencingAsync(V1_COMMUTE_GEOFENCE_TASK).catch(() => {});

    const list = (await getTrips()).filter((t) => t.enabled && hasPlace(t.origin));
    const started = await Location.hasStartedGeofencingAsync(TRIP_GEOFENCE_TASK).catch(() => false);
    if (!list.length) {
      if (started) await Location.stopGeofencingAsync(TRIP_GEOFENCE_TASK);
      return;
    }
    const bg = await Location.getBackgroundPermissionsAsync();
    if (!bg.granted) return;
    // 다시 시작하면 지역 목록이 통째로 바뀐다
    await Location.startGeofencingAsync(
      TRIP_GEOFENCE_TASK,
      list.map((t) => ({
        identifier: t.id,
        latitude: t.origin.latitude,
        longitude: t.origin.longitude,
        radius: Math.max(100, t.originRadiusM || 150),
        notifyOnEnter: false,
        notifyOnExit: true,
      })),
    );
  } catch (e) {
    await appendLog(`경로 지오펜스 등록 실패: ${(e as Error).message}`).catch(() => {});
  }
}

function dayKey(d = new Date()): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 출발지 반경을 벗어났을 때 (지오펜스 태스크에서 호출) — 시간대 안이면 경로별 하루 1번 안내 */
export async function handleTripExit(tripId: string): Promise<void> {
  const trip = (await getTrips()).find((t) => t.id === tripId);
  if (!trip?.enabled || !trip.segments.length) return;
  const now = new Date();
  if (!isTripWindowActive(trip, now.getTime())) return;
  const day = dayKey(now);
  const notified = await readJson<Record<string, string>>(NOTIFIED_KEY, {});
  if (notified[trip.id] === day) return;
  notified[trip.id] = day;
  await writeJson(NOTIFIED_KEY, notified);

  let from: LatLng | null = null;
  try {
    const pos = await Location.getLastKnownPositionAsync({ maxAge: 3 * 60_000 });
    if (pos) {
      from = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
      await startWalkTrack(trip, { ...from, at: pos.timestamp || now.getTime(), accuracy: pos.coords.accuracy });
    }
  } catch {
    // 출발지 기준
  }
  try {
    const plan = await computeTripPlan(trip, from);
    await deliver({ key: `commute-${trip.id}-${day}`, title: `${trip.label} · ${plan.headline}`, body: plan.detail }, CHANNEL_BUS);
  } catch (e) {
    await appendLog(`${trip.label} 판단 실패: ${(e as Error).message}`).catch(() => {});
  }
}

// ───────────────────────── 걷는 속도 보정 ─────────────────────────

async function startWalkTrack(trip: Trip, p: TrackPoint): Promise<void> {
  if (!trip.segments.length) return;
  const all = await readJson<Record<string, WalkTrack>>(WALK_KEY, {});
  all[trip.id] = { tripId: trip.id, startedAt: p.at, points: [p] };
  await writeJson(WALK_KEY, all);
}

/**
 * 출발지 이탈 뒤 들어온 위치들 (백그라운드 위치 태스크 · 앱 화면 갱신). 첫 탑승지 40m 안에 들어오면
 * 걷는 속도를 재서 Trip.walkSpeedKmh 를 지수평활로 갱신하고 기록을 지운다. 20분이 지나면 포기.
 *
 * TODO(services): 백그라운드 위치 태스크는 버스 알림 감시가 켜져 있을 때만 돈다. 출퇴근만 쓰는 사용자는
 *  앱을 열어 탑승지에서 화면을 볼 때만 보정된다. 이탈 후 20분간 저전력 위치 업데이트를 따로 켜는 것은
 *  Android 포그라운드 서비스를 백그라운드에서 시작할 수 없어 보류.
 */
export async function noteTripWalkPositions(points: TrackPoint[]): Promise<void> {
  if (!points.length) return;
  const all = await readJson<Record<string, WalkTrack>>(WALK_KEY, {});
  const ids = Object.keys(all);
  if (!ids.length) return;
  const trips = await getTrips();
  const now = Math.max(...points.map((p) => p.at));
  let dirty = false;
  for (const id of ids) {
    const w = all[id];
    const trip = trips.find((t) => t.id === id);
    const seg = trip?.segments[0];
    if (!trip || !seg || now - w.startedAt > WALK_TRACK_MAX_MS) {
      delete all[id];
      dirty = true;
      continue;
    }
    const fresh = points.filter((p) => p.at > w.startedAt);
    if (!fresh.length) continue;
    w.points = [...w.points, ...fresh].slice(-60);
    dirty = true;
    const board = boardPoint(seg);
    if (!hasPlace(board)) continue;
    const last = fresh[fresh.length - 1];
    if (distanceM(last.latitude, last.longitude, board.latitude, board.longitude) > WALK_ARRIVE_M) continue;
    // 탑승지 도착 → 측정 후 기록 종료
    const kmh = walkSpeedFromExit(w.points, board);
    delete all[id];
    if (kmh != null) {
      await patchTrip(id, (t) => {
        t.walkSpeedKmh = Math.round(updateWalkSpeed(t.walkSpeedKmh, kmh) * 100) / 100;
        return true;
      });
      await appendLog(`${trip.label}: 걷는 속도 ${kmh.toFixed(1)}km/h 측정 → 보정`).catch(() => {});
    }
  }
  if (dirty) await writeJson(WALK_KEY, all);
}
