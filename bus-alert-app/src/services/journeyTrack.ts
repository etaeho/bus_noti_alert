/**
 * 진행 중인 출발 기록(journey)의 도착 감지 (B1) · 내 버스 추적 (B2)
 *
 *  - 도착: 도착지 지오펜스('dest:<tripId>' 진입) 또는 위치 태스크의 위치가 도착지 반경 안 → actualArriveAt · errorSec
 *  - 내 버스: 감시 틱마다 (진행 중 기록이 있고 아직 도착 전일 때만) 첫 버스 구간 노선의 버스 위치를 조회해
 *    core/busTrack 으로 탑승·하차 감지 → 하차하면 그 노선의 탑승 시간 학습 표본(addRideSample)으로 저장
 *    조회는 탑승 정류장 근처에 있었던 뒤 차량 속도로 움직일 때부터 30초에 1번, 타고 가는 중 60초(하차 정류장 800m 안 30초)에 1번,
 *    노선마다 1번. 탄 뒤에는 탄 노선만.
 *  - 상태 'busalert:busTrack:v1' { journeyId: { state, fixes, lastPollAt } } — 기록이 끝나면 지움
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';

import { journeyDay, markArrived, type Journey } from '../core/accuracy';
import { fetchBusLocations, type BusLocation } from '../core/busApi';
import {
  newBusTrack,
  needsBusPoll,
  stepBusTrack,
  stopsFromOrd,
  type BusFix,
  type BusTrackState,
  type VehiclePos,
} from '../core/busTrack';
import { distanceM } from '../core/decide';
import { addRideSample, type TrackPoint } from '../core/learn';
import { alightPoint, boardPoint } from '../core/trip';
import type { AllModePlans } from '../core/modes';
import type { LatLng, ModeDecision, BusSegment, Trip } from '../core/trip.types';
import { hasPlace, isTripWindowActive } from '../core/tripData';
import { activeJourneys, destRadiusM, expireOldJourneys, getJourneys, patchJourney } from './journeys';
import { appendLog, getApiKey } from './storage';
import { getTrips, noteJourney, syncTripGeofences, upsertTrip } from './trips';

const TRACK_KEY = 'busalert:busTrack:v1';
/** 기록해 두는 최근 위치 수 · 기간 */
const FIX_KEEP = 12;
const FIX_KEEP_MS = 5 * 60_000;
/** 탑승 전 동시에 조회하는 최대 노선 수 */
const MAX_ROUTES = 4;

interface TrackEntry {
  state: BusTrackState;
  fixes: BusFix[];
  lastPollAt: number;
}

async function readTracks(): Promise<Record<string, TrackEntry>> {
  try {
    const raw = await AsyncStorage.getItem(TRACK_KEY);
    return raw ? (JSON.parse(raw) as Record<string, TrackEntry>) : {};
  } catch {
    return {};
  }
}

async function writeTracks(v: Record<string, TrackEntry>): Promise<void> {
  await AsyncStorage.setItem(TRACK_KEY, JSON.stringify(v));
}

function firstBus(trip: Trip): { seg: BusSegment; index: number } | null {
  const index = trip.segments.findIndex((s) => s.mode === 'bus');
  return index >= 0 ? { seg: trip.segments[index] as BusSegment, index } : null;
}

/** 버스 추적 대상인지: 대중교통 기록 · 버스 구간 있음 · 아직 도착 전 */
function trackable(j: Journey, trip: Trip | undefined): trip is Trip {
  return !!trip && j.mode === 'transit' && j.status === 'active' && !!firstBus(trip);
}

// ───────────────────────── 도착 ─────────────────────────

/** 도착 처리 (지오펜스 · 위치). 처리했으면 true */
export async function handleJourneyArrival(tripId: string, at: number, by: 'geofence' | 'location'): Promise<boolean> {
  const act = (await activeJourneys(at)).find((j) => j.tripId === tripId);
  if (!act) return false;
  const done = await patchJourney(act.id, (j) => markArrived(j, at, by));
  if (!done) return false;
  const tracks = await readTracks();
  if (act.id in tracks) {
    delete tracks[act.id];
    await writeTracks(tracks);
  }
  await appendLog(
    `${done.label}: ${new Date(at).toTimeString().slice(0, 5)} 도착 (예상과 ${Math.round((done.errorSec ?? 0) / 60)}분 차이, ${by === 'geofence' ? '지오펜스' : '위치'})`,
  ).catch(() => {});
  await syncTripGeofences().catch(() => {});
  return true;
}

/**
 * 위치 태스크 · 화면에서 들어온 위치들: 진행 중 기록마다 도착지 반경 안이면 도착, 아니면 버스 추적용으로 최근 위치를 쌓는다.
 * 진행 중 기록이 없으면 저장소 한 번 읽고 끝.
 */
export async function noteJourneyPositions(points: TrackPoint[]): Promise<void> {
  if (!points.length) return;
  const now = Math.max(...points.map((p) => p.at));
  const act = await activeJourneys(now);
  if (!act.length) return;
  const trips = await getTrips();
  const tracks = await readTracks();
  let dirty = false;
  for (const j of act) {
    const trip = trips.find((t) => t.id === j.tripId);
    if (!trip) continue;
    const fresh = points.filter((p) => p.at > j.departedAt).sort((a, b) => a.at - b.at);
    if (!fresh.length) continue;
    if (hasPlace(trip.destination)) {
      const r = destRadiusM(trip);
      const inside = fresh.find(
        (p) => distanceM(p.latitude, p.longitude, trip.destination.latitude, trip.destination.longitude) <= r && (p.accuracy == null || p.accuracy <= 100),
      );
      if (inside && (await handleJourneyArrival(trip.id, inside.at, 'location'))) {
        delete tracks[j.id];
        dirty = true;
        continue;
      }
    }
    if (!trackable(j, trip)) continue;
    const e = tracks[j.id] ?? { state: newBusTrack(j.departedAt), fixes: [], lastPollAt: 0 };
    const known = new Set(e.fixes.map((f) => f.at));
    const add = fresh.filter((p) => !known.has(p.at)).map((p) => ({ latitude: p.latitude, longitude: p.longitude, at: p.at, accuracy: p.accuracy ?? null }));
    if (!add.length && tracks[j.id]) continue;
    e.fixes = [...e.fixes, ...add].filter((f) => now - f.at <= FIX_KEEP_MS).sort((a, b) => a.at - b.at).slice(-FIX_KEEP);
    tracks[j.id] = e;
    dirty = true;
  }
  if (dirty) {
    // 이 사이에 도착 처리로 지운 항목은 다시 쓰지 않도록 최신 목록 기준
    const ids = new Set((await activeJourneys(now)).map((j) => j.id));
    for (const id of Object.keys(tracks)) if (!ids.has(id)) delete tracks[id];
    await writeTracks(tracks);
  }
}

// ───────────────────────── 감시 틱 ─────────────────────────

function toVehicle(b: BusLocation): VehiclePos {
  return { routeNo: b.routeNo, vehicleno: b.vehicleno, latitude: b.latitude, longitude: b.longitude, nodeId: b.nodeId, nodeOrd: b.nodeOrd };
}

/**
 * 감시 틱마다 (monitor.ts). 오래된 기록 정리 + 진행 중 대중교통 기록의 버스 추적.
 * here: 이번 틱의 위치 (위치 태스크) — 쌓인 위치에 더한다.
 */
export async function tickJourneys(here?: TrackPoint | null): Promise<void> {
  const now = Date.now();
  if (await expireOldJourneys(now)) await syncTripGeofences().catch(() => {});
  if (!here && (await activeJourneys(now)).length) {
    // 앱 화면 타이머 · 백그라운드 태스크: 마지막으로 알려진 위치 (45초 안)
    try {
      const last = await Location.getLastKnownPositionAsync({ maxAge: 45_000 });
      if (last) here = { latitude: last.coords.latitude, longitude: last.coords.longitude, at: last.timestamp || now, accuracy: last.coords.accuracy };
    } catch {
      here = null;
    }
  }
  if (here) await noteJourneyPositions([here]).catch(() => {});
  const act = await activeJourneys(now);
  const tracks = await readTracks();
  // 끝난 기록의 추적 상태 정리
  let dirty = false;
  for (const id of Object.keys(tracks)) {
    if (!act.some((j) => j.id === id)) {
      delete tracks[id];
      dirty = true;
    }
  }
  if (!act.length) {
    if (dirty) await writeTracks(tracks);
    return;
  }
  const trips = await getTrips();
  for (const j of act) {
    const trip = trips.find((t) => t.id === j.tripId);
    if (!trackable(j, trip)) continue;
    const fb = firstBus(trip)!;
    let e = tracks[j.id] ?? { state: newBusTrack(j.departedAt), fixes: [], lastPollAt: 0 };
    // 출발 알림 뒤 실제로 나간 시각으로 기록이 갱신됐으면 다시 시작
    if (e.state.phase === 'approach' && e.state.startedAt !== j.departedAt) e = { ...e, state: newBusTrack(j.departedAt) };
    if (e.state.phase === 'alighted' || e.state.phase === 'gaveup') continue;

    const board = hasPlace(boardPoint(fb.seg)) ? boardPoint(fb.seg) : null;
    const alightPt = hasPlace(alightPoint(fb.seg)) ? alightPoint(fb.seg) : null;
    let vehicles: VehiclePos[] | null = null;
    if (needsBusPoll(e.state, { now, fixes: e.fixes, lastPollAt: e.lastPollAt, alight: alightPt })) {
      const routes =
        e.state.phase === 'boarded' && e.state.routeNo
          ? [e.state.routeNo]
          : routesToWatch(fb.seg, j.lines[fb.index]);
      e.lastPollAt = now;
      try {
        const key = await getApiKey();
        vehicles = [];
        for (const r of routes) {
          // 노선마다 1번
          const list = await fetchBusLocations(key, fb.seg.board, r).catch(() => [] as BusLocation[]);
          vehicles.push(...list.map(toVehicle));
        }
      } catch {
        vehicles = null;
      }
    }
    const { state, event } = stepBusTrack(e.state, {
      now,
      fixes: e.fixes,
      vehicles,
      board,
      alight: { stationId: fb.seg.alight.stationId, point: alightPt, ord: undefined },
    });
    e.state = state;
    tracks[j.id] = e;
    dirty = true;
    if (event === 'boarded') {
      await patchJourney(j.id, (x) => ({ ...x, bus: { routeNo: state.routeNo!, vehicleno: state.vehicleno!, boardedAt: state.boardedAt! } }));
      await appendLog(`${trip.label}: ${state.routeNo}번 (${state.vehicleno}) 탑승 감지`).catch(() => {});
    } else if (event === 'alighted') {
      const sec = Math.round((state.alightedAt! - state.boardedAt!) / 1000);
      const leg = fb.seg.legs?.[state.routeNo!];
      const stops = stopsFromOrd(state) ?? (leg && !leg.reverse && leg.stops > 0 ? leg.stops : undefined);
      await patchJourney(j.id, (x) => ({
        ...x,
        bus: { routeNo: state.routeNo!, vehicleno: state.vehicleno!, boardedAt: state.boardedAt!, alightedAt: state.alightedAt, rideSec: sec, stops },
      }));
      await learnRide(trip.id, fb.index, fb.seg, state.routeNo!, { sec, at: state.boardedAt!, ...(stops ? { stops } : {}) });
      await appendLog(`${trip.label}: ${state.routeNo}번 하차 감지 · 탑승 ${Math.round(sec / 60)}분${stops ? ` · ${stops}정거장` : ''} → 학습`).catch(() => {});
    }
  }
  if (dirty) await writeTracks(tracks);
}

/** 탑승 전에 볼 노선: 계획에서 고른 노선 먼저, 그다음 구간 노선 (반대 방향 제외), 최대 4개 */
function routesToWatch(seg: BusSegment, chosen?: string): string[] {
  const list = [chosen, ...seg.routes].filter((r): r is string => !!r && !!r.trim() && !seg.legs?.[r]?.reverse);
  return [...new Set(list.map((r) => r.trim()))].slice(0, MAX_ROUTES);
}

/** 잰 탑승 시간을 구간 학습값에 더해 저장 (최신 Trip 을 다시 읽어, 구간이 바뀌었으면 저장 안 함) */
async function learnRide(tripId: string, index: number, orig: BusSegment, route: string, sample: { sec: number; at: number; stops?: number }) {
  const t = (await getTrips()).find((x) => x.id === tripId);
  const s = t?.segments[index];
  if (!t || s?.mode !== 'bus' || s.board.stationId !== orig.board.stationId || s.alight.stationId !== orig.alight.stationId) return;
  const next = addRideSample(s.learned?.[route], sample);
  if (!next.samples.some((x) => x.at === sample.at && x.sec === sample.sec)) return; // 이상값으로 버려짐
  s.learned = { ...(s.learned ?? {}), [route]: next };
  await upsertTrip(t);
}

// ───────────────────────── 화면에서 계산한 첫 계획 ─────────────────────────

/** 도착지에서 이 거리(반경 + 300m) 안이면 출발 후로 보지 않음 */
const APP_DEST_MARGIN_M = 300;

/**
 * 화면(useTripPlans)이 지금 위치 기준으로 계획을 계산했을 때: 출발지 반경 밖 · 도착지에서 떨어짐 · 시간대 안 ·
 * 오늘 이 경로 기록이 아직 없으면 "출발 후 처음 계산한 계획"으로 기록 (지오펜스 이탈을 놓친 경우).
 */
export async function noteJourneyFromApp(trip: Trip, here: LatLng, decision: ModeDecision, plans: AllModePlans): Promise<void> {
  const now = Date.now();
  if (!trip.enabled || !trip.segments.length || !hasPlace(trip.origin) || !isTripWindowActive(trip, now)) return;
  const d = (p: LatLng) => distanceM(here.latitude, here.longitude, p.latitude, p.longitude);
  if (d(trip.origin) <= Math.max(100, trip.originRadiusM || 150)) return;
  if (hasPlace(trip.destination) && d(trip.destination) <= destRadiusM(trip) + APP_DEST_MARGIN_M) return;
  const today = journeyDay(now);
  if ((await getJourneys()).some((j) => j.tripId === trip.id && j.day === today)) return;
  await noteJourney(trip, decision, plans, 'app', now);
}
