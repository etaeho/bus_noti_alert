/**
 * 출퇴근 경로 v2 — 서비스 (2단계)
 *  - 저장소 'busalert:trips:v2' (처음 읽을 때 v1 출퇴근 설정을 Trip 으로 옮김, v1 데이터는 그대로 둠)
 *  - computeTripPlan: 구간별 버스 실시간/지하철 모델 → planTrip, 잰 탑승 시간 학습
 *  - computeTripPlans: 대중교통 · 차 · 역까지 차 세 방식 + 오늘 방식 결정 (직접 고름/운전 감지/날짜/캘린더/요일/늦음)
 *  - 버스 구간 노선별 정거장 수·도로 거리: 노선 정류소 목록으로 (구간, 노선)마다 한 번 계산해 Trip 에 저장
 *  - 출발지마다 지오펜스 (퇴근 후 학원/헬스장 출발도 각각 Trip) → 벗어나면 하루 1번 안내 알림
 *  - 걷는 속도 보정: 출발지 이탈 위치·시각 → 첫 탑승지 도착 시각 (core/tripData walkSpeedFromExit)
 *  - 출발 알림 (checkDepartAlerts): 시간대 안에 출발지에 있으면 나가야 할 때 "지금 출발하세요" 하루 1번 (core/depart)
 *
 * 순수 로직은 core/tripData.ts (테스트 대상). 시그니처는 ui 작업자와의 계약.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';

import { applyArriveBias } from '../core/accuracy';
import { fetchArrivals, routeStops } from '../core/busApi';
import { distanceM } from '../core/decide';
import { updateWalkSpeed, type TrackPoint } from '../core/learn';
import { DEFAULT_CAR_KEYWORDS, decideMode, detectDriving, modeHeadline, planAllModes, planFor, planTripMode, type AllModePlans } from '../core/modes';
import { subwaySegmentData } from '../core/subway';
import { skipForHoliday } from '../core/schedule';
import { boardPoint, parkRideIndex, planTrip, tripFromCommuteProfile, type PlannedTrip, type PlanTripInput } from '../core/trip';
import {
  WALK_ARRIVE_M,
  WALK_TRACK_MAX_MS,
  busLegFromRouteStops,
  busSegmentData,
  hasPlace,
  isTripWindowActive,
  learnFromMeasured,
  legsToFetch,
  subwayLearnedOverride,
  walkSpeedFromExit,
  type BusSegmentData,
  type WalkTrack,
} from '../core/tripData';
import type { BusLeg, BusSegment, LatLng, ModeDecision, SegmentData, TravelMode, Trip } from '../core/trip.types';
import type { StopCandidate, UnifiedArrival } from '../core/types';
import {
  DEPART_LOCATION_MAX_AGE_MS,
  departAlertOn,
  departCheckDue,
  departLeadMin,
  departMessage,
  shouldDepartNotify,
  suppressExitAfterDepart,
  type DepartState,
} from '../core/depart';
import { getCarDayEvent } from './calendar';
import { getHolidays } from './holidays';
import { arrivalBiasFor, calibratePlans, journeyDestRegions, recordJourney } from './journeys';
import { CHANNEL_BUS, deliver } from './notify';
import { appendLog, getApiKey, getCommutes } from './storage';
import { getTmapKey, tmapDriveSec } from './tmap';

export { newTrip, pickTripsForNow } from '../core/tripData';

export const TRIP_GEOFENCE_TASK = 'bus-alert-trip-geofence';
/** v1 출퇴근 지오펜스 태스크 이름 (등록돼 있으면 멈춤) */
const V1_COMMUTE_GEOFENCE_TASK = 'bus-alert-commute-geofence';

const TRIPS_KEY = 'busalert:trips:v2';
const NOTIFIED_KEY = 'busalert:tripNotified:v2';
const WALK_KEY = 'busalert:tripWalk:v2';
/** 오늘 직접 고른 이동 방식 { tripId: { day, mode } } */
const MODE_KEY = 'busalert:tripMode:v2';
/** 오늘 운전 중으로 감지한 경로 { tripId: day } */
const DRIVING_KEY = 'busalert:tripDriving:v2';
/** 출발 알림 상태 { tripId: DepartState } */
const DEPART_KEY = 'busalert:tripDepart:v1';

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
  const d = await readJson<Record<string, DepartState>>(DEPART_KEY, {});
  if (id in d) {
    delete d[id];
    await writeJson(DEPART_KEY, d);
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

// ── 노선 구간 (정거장 수 · 도로 거리 · 방향) ──

/** 노선 정류소 목록을 기다리는 최대 시간 — 넘으면 이번 판단은 기존 값으로, 결과는 저장돼 다음 판단부터 */
const LEG_WAIT_MS = 4000;
/** (탑승 정류장>하차 정류장:노선) → 계산한 구간, null 은 이번 실행에서 시도했지만 모름 */
const legMemo = new Map<string, BusLeg | null>();
const legInflight = new Map<string, Promise<BusLeg | null>>();

function legKey(seg: BusSegment, route: string): string {
  return `${seg.board.stationId}>${seg.alight.stationId}:${route.trim().toUpperCase()}`;
}

/** 저장된 legs + 이번 실행에서 계산한 legs (화면이 넘긴 Trip 이 저장소보다 오래됐어도 쓰도록) */
function withKnownLegs(trip: Trip): Trip {
  let changed = false;
  const segments = trip.segments.map((seg) => {
    if (seg.mode !== 'bus') return seg;
    const add: Record<string, BusLeg> = {};
    const prefix = `${seg.board.stationId}>${seg.alight.stationId}:`;
    const have = new Set(Object.keys(seg.legs ?? {}).map((k) => k.toUpperCase()));
    for (const [k, leg] of legMemo) {
      if (!leg || !k.startsWith(prefix)) continue;
      const route = k.slice(prefix.length);
      if (!have.has(route)) add[route] = leg;
    }
    if (!Object.keys(add).length) return seg;
    changed = true;
    return { ...seg, legs: { ...(seg.legs ?? {}), ...add } };
  });
  return changed ? { ...trip, segments } : trip;
}

/** 구간을 모르는 (버스 구간, 노선) 마다 노선 정류소 목록으로 한 번 계산해 Trip 에 저장 */
async function ensureLegs(trip: Trip, key: string, data: SegmentData[]): Promise<void> {
  if (!key) return;
  const jobs: { i: number; route: string; p: Promise<BusLeg | null> }[] = [];
  trip.segments.forEach((seg, i) => {
    if (seg.mode !== 'bus' || !seg.board.stationId || !seg.alight.stationId) return;
    for (const route of legsToFetch(seg, data[i])) {
      const k = legKey(seg, route);
      if (legMemo.has(k)) continue;
      let p = legInflight.get(k);
      if (!p) {
        p = routeStops(key, seg.board, route)
          .then((stops) => busLegFromRouteStops(stops, seg.board.stationId, seg.alight.stationId))
          .catch(() => null)
          .then((leg) => {
            legMemo.set(k, leg);
            legInflight.delete(k);
            return leg;
          });
        legInflight.set(k, p);
      }
      jobs.push({ i, route, p });
    }
  });
  if (!jobs.length) return;
  const found = (await Promise.all(jobs.map(async (j) => ({ i: j.i, route: j.route, leg: await j.p })))).filter(
    (j): j is { i: number; route: string; leg: BusLeg } => j.leg != null,
  );
  if (!found.length) return;
  await patchTrip(trip.id, (t) => {
    let changed = false;
    for (const { i, route, leg } of found) {
      const s = t.segments[i];
      const orig = trip.segments[i];
      if (s?.mode !== 'bus' || orig.mode !== 'bus' || s.board.stationId !== orig.board.stationId || s.alight.stationId !== orig.alight.stationId) continue;
      if (s.legs?.[route]) continue;
      s.legs = { ...(s.legs ?? {}), [route]: leg };
      changed = true;
    }
    return changed;
  }).catch(() => {});
  const rev = found.filter((j) => j.leg.reverse).map((j) => j.route);
  if (rev.length) await appendLog(`${trip.label}: ${rev.join(', ')}번은 이 정류장에서 반대 방향이라 제외`).catch(() => {});
}

// ── 판단 ──

/** 구간별 데이터 수집 + 노선 구간 + 학습 저장 → planner 입력 */
async function collectTripInput(trip: Trip, from?: LatLng | null): Promise<PlanTripInput> {
  const now = Date.now();
  const segs = trip.segments;
  const key = segs.length ? await getApiKey() : '';
  const data: SegmentData[] = new Array(segs.length);
  // 공휴일 (특일정보 승인 시) → 지하철 시간표 요일 구분
  const holidays = segs.some((s) => s.mode === 'subway') ? await getHolidays().catch(() => [] as string[]) : [];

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
      const d = await subwaySegmentData(key, seg, now, { useApi: false, holidays }).catch(
        () => ({ departures: [], rideSec: {} }) as SegmentData,
      );
      data[i] = subwayLearnedOverride(seg, d, now);
    }
  };
  // TAGO 요청 큐가 있지만 한 번에 몰리지 않게: 최대 2구간씩 (구간마다 정류장 2곳)
  for (let i = 0; i < segs.length; i += 2) {
    await Promise.all([one(i), ...(i + 1 < segs.length ? [one(i + 1)] : [])]);
  }

  // 노선 구간: (구간, 노선)마다 처음 한 번만 조회 (낮은 우선순위). 오래 걸리면 기다리지 않고 다음 판단부터 씀
  const legs = ensureLegs(withKnownLegs(trip), key, data).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([legs, new Promise<void>((r) => (timer = setTimeout(r, LEG_WAIT_MS)))]);
  if (timer) clearTimeout(timer);
  const planned = withKnownLegs(trip);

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

  return { now, from: from ?? trip.origin, trip: planned, data };
}

/** TMAP 운전 시간을 기다리는 최대 시간 — 넘으면 추정으로 */
const TMAP_WAIT_MS = 6000;

/**
 * TMAP 키가 있으면 실시간 교통 운전 시간을 input.driveSecOverride 에 채움 (차: 출발지 → 도착지, 역까지 차: 출발지 → 탑승지).
 * 실패·시간 초과면 그대로 (planner 가 추정으로). 오류는 던지지 않는다.
 */
async function addDriveOverrides(input: PlanTripInput, want: { car: boolean; parkRide: boolean }): Promise<void> {
  const { trip, from } = input;
  if (!hasPlace(from)) return;
  const key = await getTmapKey().catch(() => '');
  if (!key) return;
  const jobs: Promise<void>[] = [];
  const over = { ...(input.driveSecOverride ?? {}) };
  if (want.car && over.car == null && hasPlace(trip.destination)) {
    jobs.push(
      tmapDriveSec(key, from, trip.destination, input.now)
        .then((r) => void (over.car = r.sec))
        .catch(() => {}),
    );
  }
  const k = parkRideIndex(trip);
  if (want.parkRide && over.parkRide == null && k >= 0) {
    const board = boardPoint(trip.segments[k], from);
    if (hasPlace(board)) {
      jobs.push(
        tmapDriveSec(key, from, board, input.now)
          .then((r) => void (over.parkRide = r.sec))
          .catch(() => {}),
      );
    }
  }
  if (!jobs.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(jobs), new Promise<void>((r) => (timer = setTimeout(r, TMAP_WAIT_MS)))]);
  if (timer) clearTimeout(timer);
  input.driveSecOverride = { ...over };
}

/** 지금 판단 (버스·지하철 데이터 수집 → planTrip, 잰 탑승 시간 학습 저장). from 없으면 출발지 기준 */
export async function computeTripPlan(trip: Trip, from?: LatLng | null): Promise<PlannedTrip> {
  return planTrip(await collectTripInput(trip, from));
}

export interface TripPlans {
  decision: ModeDecision;
  plans: AllModePlans;
}

/**
 * 세 방식 모두 계산하고 오늘 방식을 정한다.
 *  opts.manual: 생략하면 저장된 오늘 선택(getTodayMode), null 이면 선택 없음으로
 *  opts.calendarCarDay: 생략하면 캘린더에서 찾음(getCarDayEvent), null 이면 일정 없음으로
 * 정한 방식의 계획이 없으면(차 없음 설정인데 직접 '차'를 고름 등) 그 방식으로 따로 계산해 채운다.
 */
export async function computeTripPlans(
  trip: Trip,
  from?: LatLng | null,
  opts?: { manual?: TravelMode | null; calendarCarDay?: { title: string } | null },
): Promise<TripPlans> {
  const input = await collectTripInput(trip, from);
  if (trip.hasCar) await addDriveOverrides(input, { car: true, parkRide: true });
  const now = input.now;
  // 지난 도착 기록으로 도착 시각 보정 (core/accuracy, 표본 5개 이상 · |중앙 오차| > 1분일 때만)
  const bias = await arrivalBiasFor(trip, now).catch(() => ({ transit: 0, car: 0, 'park-ride': 0 }));
  const plans = calibratePlans(planAllModes(input), bias);
  const manual = opts?.manual !== undefined ? opts.manual : await getTodayMode(trip.id).catch(() => null);
  const calendarCarDay =
    opts?.calendarCarDay !== undefined
      ? opts.calendarCarDay
      : await getCarDayEvent(new Date(now), trip.carKeywords?.length ? trip.carKeywords : DEFAULT_CAR_KEYWORDS).catch(() => null);
  const drivingDetected = await isDrivingDetected(trip, now).catch(() => false);
  const decision = decideMode({
    trip,
    now,
    manual,
    calendarCarDay,
    drivingDetected,
    transitPlan: plans.transit,
    carPlan: plans.car,
    parkRidePlan: plans.parkRide,
  });
  if (!planFor(plans, decision.mode)) {
    if (decision.mode !== 'transit') await addDriveOverrides(input, { car: true, parkRide: decision.mode === 'park-ride' });
    const p = applyArriveBias(planTripMode(input, decision.mode), bias[decision.mode]);
    if (decision.mode === 'car') plans.car = p;
    else if (decision.mode === 'park-ride') plans.parkRide = p;
  }
  return { decision, plans };
}

// ── 오늘 이동 방식 ──

type TodayModes = Record<string, { day: string; mode: TravelMode }>;

/** 오늘(기기 날짜) 이 경로를 어떤 방식으로 갈지 직접 고름. null 이면 선택 취소 */
export async function setTodayMode(tripId: string, mode: TravelMode | null): Promise<void> {
  const all = await readJson<TodayModes>(MODE_KEY, {});
  const day = dayKey();
  for (const [id, v] of Object.entries(all)) if (v.day !== day) delete all[id];
  if (mode) all[tripId] = { day, mode };
  else delete all[tripId];
  await writeJson(MODE_KEY, all);
}

/** 오늘 직접 고른 방식 (없거나 어제 것이면 null) */
export async function getTodayMode(tripId: string): Promise<TravelMode | null> {
  const v = (await readJson<TodayModes>(MODE_KEY, {}))[tripId];
  return v && v.day === dayKey() ? v.mode : null;
}

/** 출발지 이탈 뒤 위치 기록으로 운전 중인지 (한 번 감지하면 그날은 계속 차) */
async function isDrivingDetected(trip: Trip, now: number): Promise<boolean> {
  const day = dayKey(new Date(now));
  const seen = await readJson<Record<string, string>>(DRIVING_KEY, {});
  if (seen[trip.id] === day) return true;
  const w = (await readJson<Record<string, WalkTrack>>(WALK_KEY, {}))[trip.id];
  if (!w?.points.length) return false;
  const seg = trip.segments[0];
  const board = seg ? boardPoint(seg) : null;
  if (!detectDriving(w.points, board && hasPlace(board) ? board : null)) return false;
  for (const id of Object.keys(seen)) if (seen[id] !== day) delete seen[id];
  seen[trip.id] = day;
  await writeJson(DRIVING_KEY, seen);
  return true;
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
    await Location.startGeofencingAsync(TRIP_GEOFENCE_TASK, [
      ...list.map((t) => ({
        identifier: t.id,
        latitude: t.origin.latitude,
        longitude: t.origin.longitude,
        radius: Math.max(100, t.originRadiusM || 150),
        notifyOnEnter: false,
        notifyOnExit: true,
      })),
      // 진행 중인 출발 기록의 도착지 ('dest:<tripId>', 들어오면 도착 시각 기록 — services/journeyTrack)
      ...(await journeyDestRegions(list).catch(() => [])),
    ]);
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
  // 평일만 쓰는 경로는 공휴일엔 안내하지 않음
  if (skipForHoliday(trip, now, await getHolidays().catch(() => [] as string[]))) return;
  const day = dayKey(now);
  const notified = await readJson<Record<string, string>>(NOTIFIED_KEY, {});
  if (notified[trip.id] === day) return;
  notified[trip.id] = day;
  await writeJson(NOTIFIED_KEY, notified);
  // 방금 "지금 출발하세요" 를 보냈으면 이탈 안내는 건너뜀 (걷는 속도 기록은 시작)
  const quiet = suppressExitAfterDepart((await readJson<Record<string, DepartState>>(DEPART_KEY, {}))[trip.id], now.getTime());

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
    const { decision, plans } = await computeTripPlans(trip, from);
    if (!quiet) {
      const plan = planFor(plans, decision.mode) ?? plans.transit;
      const body = decision.reason === 'late' ? `${plan.detail}\n대중교통: ${plans.transit.headline}` : plan.detail;
      await deliver({ key: `commute-${trip.id}-${day}`, title: `${trip.label} · ${modeHeadline(decision, plans, trip)}`, body }, CHANNEL_BUS);
    }
    // 도착 정확도 기록 (출발 알림 뒤 조용히 나간 경우도 이탈 시각 기준 예상으로 갱신)
    await noteJourney(trip, decision, plans, 'exit', now.getTime());
  } catch (e) {
    await appendLog(`${trip.label} 판단 실패: ${(e as Error).message}`).catch(() => {});
  }
}

/** 출발 안내를 도착 정확도 기록으로 (새 기록이면 도착지 지오펜스 등록). 실패해도 안내에는 영향 없음 */
export async function noteJourney(trip: Trip, decision: ModeDecision, plans: AllModePlans, source: 'depart' | 'exit' | 'app', at: number): Promise<void> {
  try {
    if (await recordJourney(trip, decision, plans, source, at)) await syncTripGeofences();
  } catch (e) {
    await appendLog(`${trip.label} 도착 기록 실패: ${(e as Error).message}`).catch(() => {});
  }
}

// ───────────────────────── 출발 알림 ─────────────────────────

/**
 * 감시 틱마다 (위치 태스크 · 백그라운드 태스크 · 앱 화면 타이머) 호출.
 * 시간대가 열린 출발 알림 경로가 있고, 지금 위치(here 또는 마지막으로 알려진 위치 ≤3분)가 그 출발지 반경 안이면
 * 경로마다 60초에 1번 계획을 계산해서 나가야 할 시각이 departLeadMin 분 안이면 하루 1번 알린다.
 */
export async function checkDepartAlerts(here: TrackPoint | null): Promise<void> {
  const nowMs = Date.now();
  const active = (await getTrips()).filter((t) => departAlertOn(t) && isTripWindowActive(t, nowMs));
  if (!active.length) return;
  // 평일만 쓰는 경로는 공휴일엔 알리지 않음
  const holidays = await getHolidays().catch(() => [] as string[]);
  const trips = active.filter((t) => !skipForHoliday(t, new Date(nowMs), holidays));
  if (!trips.length) return;
  const day = dayKey(new Date(nowMs));
  const exitNotified = await readJson<Record<string, string>>(NOTIFIED_KEY, {});
  const all = await readJson<Record<string, DepartState>>(DEPART_KEY, {});
  // 이미 오늘 보냈거나 나간 경로만 있으면 위치를 구하지 않음
  const open = trips.filter((t) => all[t.id]?.day !== day && exitNotified[t.id] !== day);
  if (!open.length) return;

  let pos: TrackPoint | null = here && nowMs - here.at <= DEPART_LOCATION_MAX_AGE_MS ? here : null;
  if (!pos) {
    try {
      const last = await Location.getLastKnownPositionAsync({ maxAge: DEPART_LOCATION_MAX_AGE_MS });
      if (last) pos = { latitude: last.coords.latitude, longitude: last.coords.longitude, at: last.timestamp || nowMs, accuracy: last.coords.accuracy };
    } catch {
      pos = null;
    }
  }
  if (!pos) return;

  for (const trip of open) {
    const now = Date.now();
    const state = all[trip.id];
    if (!departCheckDue({ trip, now, day, here: pos, state, exitNotifiedToday: exitNotified[trip.id] === day })) continue;
    all[trip.id] = { ...state, checkedAt: now };
    await writeJson(DEPART_KEY, all);
    try {
      const { decision, plans } = await computeTripPlans(trip, pos);
      const plan = planFor(plans, decision.mode) ?? plans.transit;
      const t = Date.now();
      if (!shouldDepartNotify({ decision, leaveBy: plan.best?.leaveBy ?? null, now: t, leadMin: departLeadMin(trip) })) continue;
      const msg = departMessage(trip, decision, plans, t);
      all[trip.id] = { day, notifiedAt: t, checkedAt: now };
      await writeJson(DEPART_KEY, all);
      await deliver({ key: `depart-${trip.id}-${day}`, ...msg }, CHANNEL_BUS);
      await noteJourney(trip, decision, plans, 'depart', t);
    } catch (e) {
      await appendLog(`${trip.label} 출발 알림 판단 실패: ${(e as Error).message}`).catch(() => {});
    }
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
 * 백그라운드 위치 태스크는 출발 알림을 켠 경로가 있거나 하차 알림 중일 때 돈다 (background.ts 'trip' 모드).
 *  출발 알림을 끈 경로만 있으면 앱을 열어 탑승지에서 화면을 볼 때만 보정된다.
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
