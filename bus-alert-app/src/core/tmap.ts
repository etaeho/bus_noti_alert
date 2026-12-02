/**
 * TMAP 자동차 경로안내 (SK open API) — 요청 본문 · 응답 해석 (순수 함수, 테스트 대상)
 *
 * 문서 기준 (https://skopenapi.readme.io/reference/자동차-경로안내), 직접 확인 못 함 — 검증 필요:
 *   POST https://apis.openapi.sk.com/tmap/routes?version=1&format=json
 *   헤더 appKey: <App Key>, Content-Type: application/json
 *   본문 { startX: 경도, startY: 위도, endX, endY, reqCoordType: 'WGS84GEO', resCoordType: 'WGS84GEO', searchOption: '0', trafficInfo: 'N' }
 *   → GeoJSON { type: 'FeatureCollection', features: [{ properties: { totalTime: 초, totalDistance: m, ... } }, ...] }
 *   오류 → { error: { id, category, code, message } } (HTTP 4xx)
 */
import type { LatLng } from './trip.types';

export const TMAP_ROUTES_URL = 'https://apis.openapi.sk.com/tmap/routes?version=1&format=json';

export interface TmapDrive {
  /** 운전 시간 (초, 실시간 교통 반영 — 출발 준비·주차 미포함) */
  sec: number;
  /** 도로 거리 (m) */
  distanceM: number;
}

export function tmapRouteBody(from: LatLng, to: LatLng): Record<string, string> {
  return {
    startX: String(from.longitude),
    startY: String(from.latitude),
    endX: String(to.longitude),
    endY: String(to.latitude),
    reqCoordType: 'WGS84GEO',
    resCoordType: 'WGS84GEO',
    searchOption: '0',
    trafficInfo: 'N',
  };
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 응답 → { sec, distanceM }. 첫 feature 의 properties.totalTime 이 없으면 totalTime 이 있는 feature 를 찾는다. 없으면 null */
export function parseTmapRoute(json: unknown): TmapDrive | null {
  const features = (json as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return null;
  for (const f of features) {
    const p = (f as { properties?: { totalTime?: unknown; totalDistance?: unknown } } | null)?.properties;
    const sec = num(p?.totalTime);
    if (sec == null || sec < 0) continue;
    const dist = num(p?.totalDistance);
    return { sec: Math.round(sec), distanceM: dist != null && dist >= 0 ? Math.round(dist) : 0 };
  }
  return null;
}

/** 오류 응답 → 코드 · 문구 (키 값은 들어 있지 않음) */
export function parseTmapError(json: unknown): { code: string; message: string } | null {
  const e = (json as { error?: { code?: unknown; id?: unknown; message?: unknown } } | null)?.error;
  if (!e || typeof e !== 'object') return null;
  return { code: String(e.code ?? e.id ?? ''), message: String(e.message ?? '') };
}

/** HTTP 상태 · 오류 응답 → 사용자 안내 */
export function tmapErrorText(status: number, err: { code: string; message: string } | null): string {
  const all = `${status} ${err?.code ?? ''} ${err?.message ?? ''}`;
  if (status === 401 || status === 403 || /INVALID_API_KEY|appKey|auth|unauthori|forbidden/i.test(all)) {
    return '키가 올바르지 않거나 "자동차 경로안내" 사용 신청이 안 됐어요';
  }
  if (status === 429 || /quota|limit|exceed/i.test(all)) return '오늘 무료 사용량을 넘었어요';
  return `TMAP 응답 오류 (${status}${err?.code ? `, ${err.code}` : ''})`;
}

/** 캐시 키: 출발·도착 좌표를 약 100m(위도 0.001°) 격자로 반올림 */
export function tmapCacheKey(from: LatLng, to: LatLng): string {
  const r = (v: number) => (Math.round(v * 1000) / 1000).toFixed(3);
  return `${r(from.latitude)},${r(from.longitude)}>${r(to.latitude)},${r(to.longitude)}`;
}
