/**
 * 집 · 회사 좌표로 출퇴근 경로 추천 (네트워크 조회 → core/autoRoute 순수 계산)
 *
 * 조회 (TAGO, busApi 큐가 동시 2개로 제한):
 *  1. 근처 정류장: 집 1회 + 회사 1회
 *  2. 경유 노선: 집·회사 각각 가까운 6곳 → 최대 12회
 *  3. 노선 경유 정류소: 집과 회사 양쪽에 모두 서는 노선 최대 10개
 *     + 회사 근처에 1호선 역이 있으면 버스→지하철용 집 쪽 노선 최대 6개
 *     (노선마다 정류장 경유노선 1회(정류장별 캐시) + 정류소 목록 1회, 24시간 캐시)
 * 퇴근길은 같은 데이터로 회사 → 집 방향을 다시 계산한다 (근처 정류장에 길 건너 정류장도 들어 있음 → 추가 조회 없음).
 */
import { nearbyStops, routeStops, stopRoutes, type RouteStop } from '../core/busApi';
import { distanceM } from '../core/decide';
import {
  AUTO_STATION_RADIUS_M,
  AUTO_STOP_RADIUS_M,
  pairEvening,
  suggestAutoRoutes,
  type AutoRoute,
} from '../core/autoRoute';
import { findNearestStations } from '../core/subway';
import type { LatLng, TransitSegment } from '../core/trip.types';
import type { StopCandidate } from '../core/types';
import { getApiKey } from './storage';

/** 정류장마다 경유 노선을 조회할 개수 (가까운 순) */
const STOPS_PER_SIDE = 6;
/** 양쪽에 다 서는 노선 정류소 목록 최대 */
const MAX_COMMON_ROUTES = 10;
/** 버스→지하철용 집 쪽 노선 최대 */
const MAX_FEEDER_ROUTES = 6;

export interface SuggestedRoute extends AutoRoute {
  /** 같은 방식으로 돌아오는 퇴근길 구간 */
  evening: TransitSegment[];
}

export interface SuggestResult {
  routes: SuggestedRoute[];
  /** 조회한 API 횟수 (대략, 캐시 적중 포함) */
  calls: number;
}

const up = (s: string) => s.trim().toUpperCase();

function closest(stops: StopCandidate[], p: LatLng, n: number): StopCandidate[] {
  const seen = new Set<string>();
  return stops
    .filter((s) => s.stationId && s.latitude != null && s.longitude != null)
    .map((s) => ({ ...s, distanceM: Math.round(distanceM(p.latitude, p.longitude, s.latitude!, s.longitude!)) }))
    .filter((s) => s.distanceM <= AUTO_STOP_RADIUS_M && (seen.has(s.stationId) ? false : (seen.add(s.stationId), true)))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, n);
}

/** 정류장마다 경유 노선 (실패한 정류장은 빈 목록) */
async function routesFor(key: string, stops: StopCandidate[], out: Record<string, string[]>): Promise<number> {
  const res = await Promise.all(stops.map((s) => stopRoutes(key, s).catch(() => [] as string[])));
  stops.forEach((s, i) => (out[s.stationId] = res[i]));
  return stops.length;
}

/** 노선 → 그 노선이 서는 첫 정류장 (가까운 순 목록에서) */
function firstStopWith(route: string, stops: StopCandidate[], routesAt: Record<string, string[]>): StopCandidate | undefined {
  return stops.find((s) => (routesAt[s.stationId] ?? []).some((r) => up(r) === up(route)));
}

export async function suggestRoutes(home: LatLng, work: LatLng): Promise<SuggestResult> {
  const key = await getApiKey();
  let calls = 0;

  // 1. 근처 정류장 (TAGO 는 좌표만으로 도시를 찾는다)
  const [homeAll, workAll] = await Promise.all([
    nearbyStops(key, 'daejeon', home.latitude, home.longitude).catch(() => [] as StopCandidate[]),
    nearbyStops(key, 'daejeon', work.latitude, work.longitude).catch(() => [] as StopCandidate[]),
  ]);
  calls += 2;
  const homeStops = closest(homeAll, home, STOPS_PER_SIDE);
  const workStops = closest(workAll, work, STOPS_PER_SIDE);

  // 2. 경유 노선
  const routesAt: Record<string, string[]> = {};
  calls += await routesFor(key, [...homeStops, ...workStops], routesAt);

  // 3. 노선 정류소 목록: 양쪽에 다 서는 노선 (집 쪽에서 가까운 정류장 순서로 우선)
  const homeRoutes: string[] = [];
  for (const s of homeStops) for (const r of routesAt[s.stationId] ?? []) if (!homeRoutes.some((x) => up(x) === up(r))) homeRoutes.push(r);
  const workSet = new Set(workStops.flatMap((s) => (routesAt[s.stationId] ?? []).map(up)));
  const common = homeRoutes.filter((r) => workSet.has(up(r))).slice(0, MAX_COMMON_ROUTES);
  const wanted = [...common];
  const workHasStation = findNearestStations(work, 1).some((n) => n.distanceM <= AUTO_STATION_RADIUS_M);
  if (workHasStation) {
    for (const r of homeRoutes) {
      if (wanted.length >= common.length + MAX_FEEDER_ROUTES) break;
      if (!wanted.includes(r)) wanted.push(r);
    }
  }

  const routeStopsOf: Record<string, RouteStop[]> = {};
  const fetched = await Promise.all(
    wanted.map(async (r) => {
      const at = firstStopWith(r, homeStops, routesAt);
      if (!at) return [] as RouteStop[];
      return routeStops(key, at, r).catch(() => [] as RouteStop[]);
    }),
  );
  wanted.forEach((r, i) => {
    if (fetched[i].length) routeStopsOf[r] = fetched[i];
  });
  calls += wanted.length * 2;

  // 4. 계산 (출근: 집 → 회사, 퇴근: 회사 → 집)
  const morning = suggestAutoRoutes({ home, work, homeStops, workStops, routesAt, routeStopsOf });
  const evenings = suggestAutoRoutes({ home: work, work: home, homeStops: workStops, workStops: homeStops, routesAt, routeStopsOf }, 6);
  const known = [...homeStops, ...workStops];
  return {
    routes: morning.map((m) => ({ ...m, evening: pairEvening(m, evenings, routeStopsOf, known) })),
    calls,
  };
}
