/**
 * TMAP 자동차 경로안내 — 차 이동 시간 (실시간 교통)
 *
 *  - 키: 앱에서 붙여 넣어 확인한 키(SecureStore 'busalert_tmap_key') → 없으면 빌드 키(extra.tmapKey ← Secret TMAP_APP_KEY)
 *  - tmapDriveSec: 결과를 (출발, 도착 약 100m 격자) 별로 5분 캐시, 요청 사이 최소 간격, 같은 요청은 하나로 묶음
 *  - 키가 거절되면 10분 동안 다시 부르지 않음 (planner 는 기존 추정으로)
 * 키 값은 로그·화면에 출력하지 않는다.
 */
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';

import { resolveApiKey } from '../core/apiKey';
import { TMAP_ROUTES_URL, parseTmapError, parseTmapRoute, tmapCacheKey, tmapErrorText, tmapRouteBody, type TmapDrive } from '../core/tmap';
import type { LatLng } from '../core/trip.types';

const SECRET_TMAP_KEY = 'busalert_tmap_key';
const SECURE_OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

const CACHE_MS = 5 * 60_000;
const MIN_GAP_MS = 1500;
const AUTH_BACKOFF_MS = 10 * 60_000;
const TIMEOUT_MS = 8000;

export class TmapError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// ── 키 ──

async function savedKey(): Promise<string> {
  try {
    return ((await SecureStore.getItemAsync(SECRET_TMAP_KEY, SECURE_OPTS)) ?? '').trim();
  } catch {
    return '';
  }
}

function buildKey(): string {
  const extra = (Constants.expoConfig?.extra ?? {}) as { tmapKey?: unknown };
  return typeof extra.tmapKey === 'string' ? extra.tmapKey.trim() : '';
}

/** 쓸 키 (사용자 키가 빌드 키보다 우선). 없으면 '' */
export async function getTmapKey(): Promise<string> {
  return resolveApiKey(await savedKey(), buildKey());
}

/** 키 출처: 'user' | 'build' | 'none' (화면 표시용, 키 값은 돌려주지 않음) */
export async function tmapKeySource(): Promise<'user' | 'build' | 'none'> {
  if (await savedKey()) return 'user';
  return buildKey() ? 'build' : 'none';
}

/** 실제 경로 요청으로 키를 확인하고, 성공했을 때만 저장 */
export async function verifyAndSaveTmapKey(raw: string): Promise<{ ok: boolean; message: string }> {
  const key = raw.trim().replace(/\s+/g, '');
  if (!key) return { ok: false, message: '키를 붙여 넣어 주세요' };
  try {
    // 대전역 → 대전시청 (짧은 시험 경로)
    const r = await requestRoute(key, { latitude: 36.3326, longitude: 127.4342 }, { latitude: 36.3504, longitude: 127.3845 });
    await SecureStore.setItemAsync(SECRET_TMAP_KEY, key, SECURE_OPTS);
    authBlockedUntil = 0;
    cache.clear();
    return { ok: true, message: `연결됨 · 시험 경로 ${Math.round(r.sec / 60)}분 (${(r.distanceM / 1000).toFixed(1)}km)` };
  } catch (e) {
    return { ok: false, message: (e as Error).message || '확인 실패' };
  }
}

/** 지금 쓰는 키로 시험 요청 (빌드 키 확인용) */
export async function testCurrentTmapKey(): Promise<{ ok: boolean; message: string }> {
  const key = await getTmapKey();
  if (!key) return { ok: false, message: '키 없음' };
  try {
    const r = await requestRoute(key, { latitude: 36.3326, longitude: 127.4342 }, { latitude: 36.3504, longitude: 127.3845 });
    return { ok: true, message: `연결됨 · 시험 경로 ${Math.round(r.sec / 60)}분` };
  } catch (e) {
    return { ok: false, message: (e as Error).message || '확인 실패' };
  }
}

export async function deleteTmapKey(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SECRET_TMAP_KEY, SECURE_OPTS);
  } catch {
    // 이미 없음
  }
  cache.clear();
  authBlockedUntil = 0;
}

// ── 요청 ──

let lastRequestAt = 0;
let gate: Promise<void> = Promise.resolve();
let authBlockedUntil = 0;
const cache = new Map<string, { at: number; v: TmapDrive }>();
const inflight = new Map<string, Promise<TmapDrive>>();

/** 요청 사이 최소 간격 (차례대로) */
function throttle(): Promise<void> {
  const next = gate.then(async () => {
    const wait = lastRequestAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
  });
  gate = next.catch(() => {});
  return next;
}

async function requestRoute(appKey: string, from: LatLng, to: LatLng): Promise<TmapDrive> {
  await throttle();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(TMAP_ROUTES_URL, {
      method: 'POST',
      headers: { appKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(tmapRouteBody(from, to)),
      signal: controller.signal,
    });
  } catch (e) {
    throw new TmapError((e as Error)?.name === 'AbortError' ? 'TMAP 응답 시간 초과' : '네트워크 오류', 0);
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) throw new TmapError(tmapErrorText(res.status, parseTmapError(json)), res.status);
  const r = parseTmapRoute(json);
  if (!r) {
    const err = parseTmapError(json);
    throw new TmapError(err ? tmapErrorText(res.status, err) : 'TMAP 응답에서 소요 시간을 찾지 못했어요', res.status);
  }
  return r;
}

/**
 * from → to 운전 시간 (초, 실시간 교통) · 거리. 키가 없거나 실패하면 TmapError.
 * departAt: 지금 쓰는 /tmap/routes 는 "지금 출발" 기준이라 쓰지 않음 (미래 출발 예측은 /tmap/routes/prediction — 미구현)
 */
export async function tmapDriveSec(appKey: string, from: LatLng, to: LatLng, departAt?: number): Promise<TmapDrive> {
  void departAt;
  if (!appKey) throw new TmapError('키 없음', 0);
  if (Date.now() < authBlockedUntil) throw new TmapError('TMAP 키 확인 필요', 401);
  const ck = tmapCacheKey(from, to);
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
  let p = inflight.get(ck);
  if (!p) {
    p = requestRoute(appKey, from, to)
      .then((v) => {
        cache.set(ck, { at: Date.now(), v });
        if (cache.size > 50) cache.delete(cache.keys().next().value as string);
        return v;
      })
      .catch((e: unknown) => {
        if (e instanceof TmapError && (e.status === 401 || e.status === 403)) authBlockedUntil = Date.now() + AUTH_BACKOFF_MS;
        throw e;
      })
      .finally(() => inflight.delete(ck));
    inflight.set(ck, p);
  }
  return p;
}
