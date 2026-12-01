/**
 * 집 · 회사 좌표만으로 출퇴근 경로 추천 (순수 함수 — 네트워크 조회는 services/autoRoute.ts 가 미리 해서 넘긴다)
 *
 * 후보
 *  a. 버스 한 번: 집 근처 정류장 A → 회사 근처 정류장 B 를 (노선 순서상 A 다음에 B) 지나는 노선.
 *     같은 A/B 를 쓰는 노선은 한 후보로 묶는다 ('311·613번 버스').
 *  b. 지하철 (대전 1호선): 집·회사에서 1.2km 안의 가장 가까운 역이 서로 다를 때.
 *  c. 버스 → 지하철 (환승 1번): A → 1호선 역 250m 안 정류장 B, 역 S1 → 회사 근처 역 S2.
 *
 * 시간은 대략값: 걷기(직선 × 1.3) + 기다림(버스 6분 · 지하철 4분) + 탑승 + 역 출입 1분씩.
 */
import { rideSec as busRideSec, walkSec } from './commute';
import { distanceM } from './decide';
import { DAEJEON_LINE1, DAEJEON_LINE1_STATIONS, rideSecBetween } from './subway';
import { busLegFromRouteStops, DEFAULT_WALK_KMH } from './tripData';
import type { BusLeg, BusSegment, LatLng, Station, SubwaySegment, TransitSegment } from './trip.types';
import type { StopCandidate } from './types';

/** 노선 경유 정류소 (busApi.RouteStop 과 같은 모양) */
export interface AutoRouteStop {
  nodeId: string;
  ord: number;
  name: string;
  latitude?: number;
  longitude?: number;
}

/** 집·회사에서 이 거리 안의 정류장만 */
export const AUTO_STOP_RADIUS_M = 700;
/** 집·회사에서 이 거리 안의 역만 */
export const AUTO_STATION_RADIUS_M = 1200;
/** 환승 정류장 ↔ 역 최대 거리 */
export const AUTO_TRANSFER_M = 250;
/** 버스 기다림 추정 (배차 12분의 절반) */
export const AUTO_BUS_WAIT_SEC = 6 * 60;
/** 지하철 기다림 추정 */
export const AUTO_SUBWAY_WAIT_SEC = 4 * 60;
/** 역 출입 (개찰구·계단) */
export const AUTO_ACCESS_SEC = 60;
/** 반대편 정류장으로 볼 거리 */
export const COUNTERPART_M = 350;

export interface AutoRouteInput {
  home: LatLng;
  work: LatLng;
  /** 집 근처 정류장 (좌표 필요) */
  homeStops: StopCandidate[];
  /** 회사 근처 정류장 (좌표 필요) */
  workStops: StopCandidate[];
  /** 정류장 stationId → 지나는 노선 번호 (있으면 그 정류장에서는 이 노선만 본다) */
  routesAt?: Record<string, string[]>;
  /** 노선 번호 → 경유 정류소 목록 */
  routeStopsOf: Record<string, AutoRouteStop[]>;
  walkKmh?: number;
  stations?: readonly Station[];
}

export interface AutoRoute {
  /** '311·613번 버스' | '1호선' | '311번 → 1호선' */
  label: string;
  totalSec: number;
  walkSec: number;
  segments: TransitSegment[];
}

const up = (s: string) => s.trim().toUpperCase();

function hasLL<T extends { latitude?: number; longitude?: number }>(s: T): s is T & { latitude: number; longitude: number } {
  return Number.isFinite(s.latitude) && Number.isFinite(s.longitude);
}

function dist(a: LatLng, b: { latitude: number; longitude: number }): number {
  return distanceM(a.latitude, a.longitude, b.latitude, b.longitude);
}

function near(stops: StopCandidate[], p: LatLng): (StopCandidate & { latitude: number; longitude: number })[] {
  const seen = new Set<string>();
  return stops
    .filter((s): s is StopCandidate & { latitude: number; longitude: number } => hasLL(s))
    .filter((s) => s.stationId && dist(p, s) <= AUTO_STOP_RADIUS_M)
    .filter((s) => (seen.has(s.stationId) ? false : (seen.add(s.stationId), true)));
}

function routeAllowed(routesAt: AutoRouteInput['routesAt'], stationId: string, route: string): boolean {
  const list = routesAt?.[stationId];
  if (!list) return true;
  return list.some((r) => up(r) === up(route));
}

function nearestStation(p: LatLng, stations: readonly Station[], maxM: number): { station: Station; m: number } | null {
  let best: { station: Station; m: number } | null = null;
  for (const s of stations) {
    const m = dist(p, s);
    if (m <= maxM && (!best || m < best.m)) best = { station: s, m };
  }
  return best;
}

function busRouteLabel(routes: string[]): string {
  const shown = routes.slice(0, 3).join('·');
  return `${shown}${routes.length > 3 ? ' 외' : ''}번`;
}

/** 버스 탑승 시간 — 정거장 × 25초 + 도로거리 ÷ 24km/h (도로거리 모르면 정거장 × 100초) */
function rideOf(a: LatLng, b: LatLng, leg: BusLeg): number {
  return busRideSec(a, b, { stops: leg.stops, roadM: leg.roadM });
}

interface BusPick {
  route: string;
  board: StopCandidate & { latitude: number; longitude: number };
  alight: StopCandidate & { latitude: number; longitude: number };
  leg: BusLeg;
  ride: number;
  /** 버스 앞뒤 걷기 + 탑승 (기다림 제외) */
  cost: number;
}

function mergeBus(picks: BusPick[]): { key: string; picks: BusPick[] }[] {
  const groups = new Map<string, BusPick[]>();
  for (const p of picks) {
    const k = `${p.board.stationId}>${p.alight.stationId}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups.entries()].map(([key, ps]) => ({ key, picks: ps.sort((a, b) => a.ride - b.ride) }));
}

function busSegmentOf(ps: BusPick[]): BusSegment {
  const legs: Record<string, BusLeg> = {};
  for (const p of ps) legs[p.route] = p.leg;
  return { mode: 'bus', board: ps[0].board, alight: ps[0].alight, routes: ps.map((p) => p.route), legs };
}

function subwaySegmentOf(board: Station, alight: Station): SubwaySegment {
  return { mode: 'subway', region: 'daejeon', lineId: DAEJEON_LINE1, board, alight };
}

/**
 * 추천 경로 최대 3개 (빠른 순, 서로 다른 것만).
 */
export function suggestAutoRoutes(input: AutoRouteInput, limit = 3): AutoRoute[] {
  const kmh = input.walkKmh ?? DEFAULT_WALK_KMH;
  const stations = input.stations ?? DAEJEON_LINE1_STATIONS;
  const homeStops = near(input.homeStops, input.home);
  const workStops = near(input.workStops, input.work);
  const workIds = new Set(workStops.map((s) => s.stationId));
  const out: AutoRoute[] = [];

  // ── a. 버스 한 번 ──
  const direct: BusPick[] = [];
  for (const [route, stops] of Object.entries(input.routeStopsOf)) {
    if (!stops.length) continue;
    const ids = new Set(stops.map((s) => s.nodeId));
    let best: BusPick | null = null;
    for (const a of homeStops) {
      if (!ids.has(a.stationId) || !routeAllowed(input.routesAt, a.stationId, route)) continue;
      for (const b of workStops) {
        if (b.stationId === a.stationId || !ids.has(b.stationId) || !routeAllowed(input.routesAt, b.stationId, route)) continue;
        const leg = busLegFromRouteStops(stops, a.stationId, b.stationId);
        if (!leg || leg.reverse || leg.stops <= 0) continue;
        const ride = rideOf(a, b, leg);
        const cost = walkSec(input.home, a, kmh) + ride + walkSec(b, input.work, kmh);
        if (!best || cost < best.cost) best = { route, board: a, alight: b, leg, ride, cost };
      }
    }
    if (best) direct.push(best);
  }
  for (const g of mergeBus(direct)) {
    const p0 = g.picks[0];
    const walk = walkSec(input.home, p0.board, kmh) + walkSec(p0.alight, input.work, kmh);
    out.push({
      label: `${busRouteLabel(g.picks.map((p) => p.route))} 버스`,
      totalSec: Math.round(walk + AUTO_BUS_WAIT_SEC + p0.ride),
      walkSec: walk,
      segments: [busSegmentOf(g.picks)],
    });
  }

  // ── b. 지하철 ──
  const s1 = nearestStation(input.home, stations, AUTO_STATION_RADIUS_M);
  const s2 = nearestStation(input.work, stations, AUTO_STATION_RADIUS_M);
  if (s1 && s2 && s1.station.id !== s2.station.id && s1.station.lineId === s2.station.lineId) {
    const walk = walkSec(input.home, s1.station, kmh) + walkSec(s2.station, input.work, kmh);
    out.push({
      label: '1호선',
      totalSec: Math.round(walk + AUTO_SUBWAY_WAIT_SEC + AUTO_ACCESS_SEC * 2 + rideSecBetween(s1.station, s2.station)),
      walkSec: walk,
      segments: [subwaySegmentOf(s1.station, s2.station)],
    });
  }

  // ── c. 버스 → 지하철 ──
  if (s2) {
    const transfer: (BusPick & { station: Station; total: number; walk: number })[] = [];
    for (const [route, stops] of Object.entries(input.routeStopsOf)) {
      const sorted = [...stops].sort((x, y) => x.ord - y.ord);
      let best: (BusPick & { station: Station; total: number; walk: number }) | null = null;
      for (const a of homeStops) {
        if (!routeAllowed(input.routesAt, a.stationId, route)) continue;
        const i = sorted.findIndex((s) => s.nodeId === a.stationId);
        if (i < 0) continue;
        for (let j = i + 1; j < sorted.length; j++) {
          const rs = sorted[j];
          if (!hasLL(rs) || rs.nodeId === a.stationId || workIds.has(rs.nodeId)) continue;
          const st = nearestStation(rs, stations, AUTO_TRANSFER_M);
          if (!st || st.station.id === s2.station.id || st.station.lineId !== s2.station.lineId) continue;
          const leg = busLegFromRouteStops(sorted, a.stationId, rs.nodeId);
          if (!leg || leg.reverse || leg.stops <= 0) continue;
          const b: StopCandidate & { latitude: number; longitude: number } = {
            region: a.region,
            cityCode: a.cityCode,
            stopNo: '',
            stopName: rs.name,
            stationId: rs.nodeId,
            latitude: rs.latitude,
            longitude: rs.longitude,
          };
          const ride = rideOf(a, b, leg);
          const walk = walkSec(input.home, a, kmh) + walkSec(b, st.station, kmh) + walkSec(s2.station, input.work, kmh);
          const total =
            walk + AUTO_BUS_WAIT_SEC + ride + AUTO_SUBWAY_WAIT_SEC + AUTO_ACCESS_SEC * 2 + rideSecBetween(st.station, s2.station);
          if (!best || total < best.total) best = { route, board: a, alight: b, leg, ride, cost: total, station: st.station, total, walk };
        }
      }
      if (best) transfer.push(best);
    }
    const groups = new Map<string, typeof transfer>();
    for (const p of transfer) {
      const k = `${p.board.stationId}>${p.alight.stationId}>${p.station.id}`;
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    for (const ps of groups.values()) {
      ps.sort((x, y) => x.total - y.total);
      const p0 = ps[0];
      out.push({
        label: `${busRouteLabel(ps.map((p) => p.route))} → 1호선`,
        totalSec: Math.round(p0.total),
        walkSec: p0.walk,
        segments: [busSegmentOf(ps), subwaySegmentOf(p0.station, s2.station)],
      });
    }
  }

  out.sort((a, b) => a.totalSec - b.totalSec);
  const seen = new Set<string>();
  const result: AutoRoute[] = [];
  for (const c of out) {
    if (seen.has(c.label)) continue;
    seen.add(c.label);
    result.push(c);
    if (result.length >= limit) break;
  }
  return result;
}

// ───────────────────────── 퇴근길 (반대 방향) ─────────────────────────

/**
 * 반대편 정류장: 노선 정류소 목록에서 이름이 같고 ID 가 다른, 가장 가까운(350m 안) 정류장.
 * known(근처 정류장 조회 결과)에 같은 ID 가 있으면 그 정보(표지판 번호 등)를 쓴다. 없으면 null.
 */
export function counterpartStop(routeStops: AutoRouteStop[], stop: StopCandidate, known: StopCandidate[] = []): StopCandidate | null {
  const name = stop.stopName.replace(/\s+/g, '');
  if (!name) return null;
  let best: { s: AutoRouteStop; m: number } | null = null;
  for (const s of routeStops) {
    if (s.nodeId === stop.stationId || s.name.replace(/\s+/g, '') !== name) continue;
    const m = hasLL(s) && hasLL(stop) ? dist(stop, s) : 0;
    if (m > COUNTERPART_M) continue;
    if (!best || m < best.m) best = { s, m };
  }
  if (!best) return null;
  const k = known.find((x) => x.stationId === best!.s.nodeId);
  if (k) return k;
  return {
    region: stop.region,
    cityCode: stop.cityCode,
    stopNo: '',
    stopName: best.s.name,
    stationId: best.s.nodeId,
    latitude: best.s.latitude,
    longitude: best.s.longitude,
  };
}

/**
 * 출근길 구간을 거꾸로 (퇴근길). 순서를 뒤집고 탑승·하차를 바꾼다.
 * 버스는 노선 정류소 목록이 있으면 길 건너 같은 이름 정류장으로 바꾸고 구간(legs)을 다시 계산한다.
 * 못 찾으면 같은 정류장을 그대로 둔다 (서비스가 나중에 다시 확인).
 */
export function reverseSegments(
  segments: TransitSegment[],
  routeStopsOf: Record<string, AutoRouteStop[]> = {},
  known: StopCandidate[] = [],
): TransitSegment[] {
  return [...segments].reverse().map((seg): TransitSegment => {
    if (seg.mode === 'subway') return { mode: 'subway', region: seg.region, lineId: seg.lineId, board: seg.alight, alight: seg.board };
    const lists = seg.routes.map((r) => routeStopsOf[r] ?? []).filter((l) => l.length);
    const pick = (stop: StopCandidate) => {
      for (const l of lists) {
        const c = counterpartStop(l, stop, known);
        if (c) return c;
      }
      return stop;
    };
    const board = pick(seg.alight);
    const alight = pick(seg.board);
    const legs: Record<string, BusLeg> = {};
    const ok: string[] = [];
    for (const r of seg.routes) {
      const list = routeStopsOf[r];
      const leg = list?.length ? busLegFromRouteStops(list, board.stationId, alight.stationId) : null;
      if (leg && !leg.reverse && leg.stops > 0) {
        legs[r] = leg;
        ok.push(r);
      } else if (!leg) ok.push(r); // 모름 → 남겨 둔다
    }
    const routes = ok.length ? ok : [...seg.routes];
    return { mode: 'bus', board, alight, routes, ...(Object.keys(legs).length ? { legs } : {}) };
  });
}

function signature(segs: TransitSegment[]): string {
  return segs.map((s) => s.mode).join('>');
}

/**
 * 출근 후보에 맞는 퇴근 구간: 반대 방향 후보 중 같은 방식(버스/지하철 순서)이고 노선이 가장 많이 겹치는 것
 * → 없으면 출근 구간을 거꾸로 (길 건너 정류장·구간을 다 찾았을 때) → 반대 방향 최선 후보 → 거꾸로 (정류장 그대로).
 */
export function pairEvening(
  morning: AutoRoute,
  evenings: AutoRoute[],
  routeStopsOf: Record<string, AutoRouteStop[]> = {},
  known: StopCandidate[] = [],
): TransitSegment[] {
  const routesOf = (segs: TransitSegment[]) =>
    new Set(segs.flatMap((s) => (s.mode === 'bus' ? s.routes.map(up) : [`@${s.lineId}`])));
  const want = routesOf(morning.segments);
  const sig = [...morning.segments].reverse().map((s) => s.mode).join('>');
  let best: { c: AutoRoute; overlap: number } | null = null;
  for (const c of evenings) {
    if (signature(c.segments) !== sig) continue;
    const overlap = [...routesOf(c.segments)].filter((r) => want.has(r)).length;
    if (overlap > 0 && (!best || overlap > best.overlap)) best = { c, overlap };
  }
  if (best) return best.c.segments;
  const rev = reverseSegments(morning.segments, routeStopsOf, known);
  // 길 건너 정류장과 구간을 모두 찾았으면 같은 노선으로 돌아오는 게 가장 자연스럽다
  const resolved = rev.every((s) => s.mode === 'subway' || (s.legs && Object.keys(s.legs).length > 0));
  if (resolved) return rev;
  if (evenings.length) return evenings[0].segments;
  return rev;
}
