/**
 * 캘린더에서 "차로 가는 날"(당직 등) 찾기.
 *
 * 출처 두 가지:
 *  1. 카카오 톡캘린더 — 카카오 로그인(@react-native-seoul/kakao-login) 후 사용자 토큰으로 REST API 조회.
 *     빌드에 KAKAO_NATIVE_APP_KEY 가 있을 때만 켜진다 (app.config.js → extra.kakaoEnabled).
 *  2. 휴대폰 캘린더 — expo-calendar (키 불필요). 구글 캘린더 등과 동기화된 일정도 읽힌다.
 *
 * 일정은 AsyncStorage 에 캐시한다 (최대 6시간마다 새로고침, 어제 ~ 31일 뒤).
 * 캐시에는 원본 일정을 두고 키워드 매칭은 읽을 때 한다 (키워드를 바꿔도 다시 받을 필요 없음).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as ExpoCalendar from 'expo-calendar';

import {
  findCarDayEvent,
  parseKakaoCalendarIds,
  parseKakaoEvents,
  splitRange,
  type CalendarEventLike,
  type CalendarSource,
} from '../core/calendarMatch';

type KakaoLoginModule = typeof import('@react-native-seoul/kakao-login');

const K = {
  cache: 'busalert:calendarCache:v1',
  kakao: 'busalert:calendarKakao:v1',
};

const REFRESH_MS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const KAKAO_API = 'https://kapi.kakao.com';
const KAKAO_SCOPE = 'talk_calendar';

// ── 표시용 문구 ──
const MSG = {
  kakaoNotBuilt: '이 빌드에는 카카오 연동이 들어 있지 않습니다. (KAKAO_NATIVE_APP_KEY 없이 빌드됨)',
  kakaoScopeMissing:
    '카카오 로그인은 됐지만 톡캘린더 동의를 받지 못했습니다. 카카오 디벨로퍼스 → 동의항목에서 "톡캘린더"를 설정한 뒤, 연결 해제 후 다시 연결해 주세요.',
  kakaoNoPermission:
    '이 앱은 아직 톡캘린더 API 권한이 없습니다. 카카오 디벨로퍼스에서 비즈 앱 전환 후 톡캘린더 권한을 신청해야 합니다. 그동안은 휴대폰 캘린더를 사용해 주세요.',
  kakaoNeedLogin: '카카오 로그인이 만료됐습니다. 다시 연결해 주세요.',
  kakaoConnected: '카카오 톡캘린더에 연결했습니다.',
  kakaoCancelled: '카카오 로그인을 취소했습니다.',
};

// ─────────────────────────── 캐시 ───────────────────────────

interface CachedEvent {
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  source: CalendarSource;
}

interface CalendarCache {
  fetchedAt: number;
  /** 캐시 범위 epoch ms [from, to) */
  from: number;
  to: number;
  events: CachedEvent[];
  errors?: Partial<Record<CalendarSource, string>>;
}

interface KakaoState {
  connected: boolean;
  scopes?: string[];
  /** null = 아직 모름 (API 호출해 본 적 없음) */
  calendarAllowed: boolean | null;
  message?: string;
}

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 저장 실패는 무시 (다음 새로고침 때 다시 받음)
  }
}

function cacheRange(now = new Date()): { from: Date; to: Date } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = new Date(today);
  from.setDate(from.getDate() - 1);
  const to = new Date(today);
  to.setDate(to.getDate() + 32); // +31일 그 날 끝까지
  return { from, to };
}

function toIso(v: string | Date | number | null | undefined): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function toCached(ev: CalendarEventLike, source: CalendarSource): CachedEvent | null {
  const start = toIso(ev.start);
  if (!start || !ev.title) return null;
  return { title: ev.title, start, end: toIso(ev.end ?? null), allDay: Boolean(ev.allDay), source };
}

// ─────────────────────────── 카카오 ───────────────────────────

export function isKakaoBuilt(): boolean {
  return Boolean((Constants.expoConfig?.extra as { kakaoEnabled?: boolean } | undefined)?.kakaoEnabled);
}

function kakaoModule(): KakaoLoginModule | null {
  if (!isKakaoBuilt()) return null;
  try {
    // 키 없이 빌드하면 네이티브 모듈이 링크되지 않으므로(react-native.config.js) 필요할 때만 불러온다
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@react-native-seoul/kakao-login') as KakaoLoginModule;
  } catch {
    return null;
  }
}

async function getKakaoState(): Promise<KakaoState> {
  return (await readJson<KakaoState>(K.kakao)) ?? { connected: false, calendarAllowed: null };
}

async function setKakaoState(patch: Partial<KakaoState>): Promise<KakaoState> {
  const next = { ...(await getKakaoState()), ...patch };
  await writeJson(K.kakao, next);
  return next;
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** 카카오 로그인 오류 → 사용자에게 보여 줄 문구 */
function kakaoLoginMessage(e: unknown): string {
  const m = errText(e);
  if (/cancel/i.test(m)) return MSG.kakaoCancelled;
  if (/KOE205|invalid_scope/i.test(m)) return MSG.kakaoScopeMissing;
  if (/key ?hash/i.test(m))
    return '카카오 디벨로퍼스 Android 플랫폼에 등록된 키 해시가 이 앱 서명과 다릅니다. 키 해시를 확인해 주세요.';
  if (/KOE101|invalid_client|app ?key/i.test(m))
    return '카카오 앱 키가 올바르지 않습니다. KAKAO_NATIVE_APP_KEY(네이티브 앱 키)를 확인해 주세요.';
  if (/KOE004|KOE006|disabled|not ?enabled/i.test(m))
    return '카카오 디벨로퍼스에서 카카오 로그인이 꺼져 있거나 Android 플랫폼이 등록되지 않았습니다.';
  return `카카오 로그인 실패: ${m}`;
}

class KakaoApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

/** 카카오 API 오류 → 권한 문제인지 */
function isKakaoPermissionError(e: unknown): e is KakaoApiError {
  // 문서 기준 (검증 필요): -402 = 사용자 동의 필요(insufficient scope), -3 = 앱에 API 권한 없음/비활성
  return e instanceof KakaoApiError && (e.code === -402 || e.code === -3 || e.status === 403);
}

function kakaoApiMessage(e: unknown): string {
  if (e instanceof KakaoApiError) {
    if (e.code === -402) return MSG.kakaoScopeMissing;
    if (e.code === -3 || e.status === 403) return MSG.kakaoNoPermission;
    if (e.code === -401 || e.status === 401) return MSG.kakaoNeedLogin;
    return `톡캘린더 조회 실패 (${e.status}${e.code != null ? `, ${e.code}` : ''}): ${e.message}`;
  }
  return `톡캘린더 조회 실패: ${errText(e)}`;
}

/**
 * 액세스 토큰. 라이브러리의 getAccessToken 은 토큰 정보 조회(SDK 가 만료 시 자동 갱신) 전에 토큰을 읽어서,
 * 갱신 직후에는 옛 토큰을 돌려줄 수 있다 → refresh=true 면 한 번 더 읽는다.
 */
async function kakaoToken(mod: KakaoLoginModule, refresh = false): Promise<string> {
  let info = await mod.getAccessToken();
  if (refresh) info = await mod.getAccessToken();
  if (!info?.accessToken) throw new KakaoApiError(401, -401, 'no token');
  return info.accessToken;
}

async function kakaoGet(mod: KakaoLoginModule, url: string): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await kakaoToken(mod, attempt > 0);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok) return body;
    const b = (body && typeof body === 'object' ? body : {}) as { code?: unknown; msg?: unknown };
    const code = typeof b.code === 'number' ? b.code : null;
    const err = new KakaoApiError(res.status, code, typeof b.msg === 'string' ? b.msg : `HTTP ${res.status}`);
    if ((res.status === 401 || code === -401) && attempt === 0) continue; // 토큰 갱신 후 한 번 더
    throw err;
  }
  throw new KakaoApiError(401, -401, 'token refresh failed');
}

/**
 * 톡캘린더 REST API — 문서(developers.kakao.com/docs/latest/ko/talkcalendar/rest-api) 기준, 직접 확인 못 함. 검증 필요:
 *  - GET /v2/api/calendar/calendars → { calendars: [{ id, name, ... }], subscribe_calendars: [...] }
 *  - GET /v2/api/calendar/events?calendar_id=&from=RFC3339&to=RFC3339&limit=100
 *      from~to 최대 31일, 응답 { events: [{ title, time: { start_at, end_at, all_day } }], has_next_events, next }
 */
async function fetchKakaoEvents(mod: KakaoLoginModule, from: Date, to: Date): Promise<CalendarEventLike[]> {
  let calendarIds: (string | null)[] = [null];
  try {
    const ids = parseKakaoCalendarIds(await kakaoGet(mod, `${KAKAO_API}/v2/api/calendar/calendars`));
    if (ids.length) calendarIds = ids;
  } catch (e) {
    if (isKakaoPermissionError(e)) throw e;
    // 캘린더 목록을 못 받으면 기본 캘린더만 조회
  }

  const out: CalendarEventLike[] = [];
  for (const calendarId of calendarIds) {
    for (const [s, e] of splitRange(from, to, 31)) {
      const q = new URLSearchParams({ from: s.toISOString(), to: e.toISOString(), limit: '100' });
      if (calendarId) q.set('calendar_id', calendarId);
      let url: string | null = `${KAKAO_API}/v2/api/calendar/events?${q.toString()}`;
      for (let page = 0; url && page < 5; page++) {
        let json: unknown;
        try {
          json = await kakaoGet(mod, url);
        } catch (err) {
          // 구독 캘린더 하나가 실패해도 나머지는 계속 (권한 오류는 전체 실패)
          if (isKakaoPermissionError(err) || calendarIds.length === 1) throw err;
          break;
        }
        out.push(...parseKakaoEvents(json));
        const next = (json as { next?: unknown } | null)?.next;
        url = typeof next === 'string' && next.startsWith('https://') ? next : null;
      }
    }
  }
  return out;
}

export async function connectKakao(): Promise<{ ok: boolean; message: string }> {
  const mod = kakaoModule();
  if (!mod) return { ok: false, message: MSG.kakaoNotBuilt };
  let scopes: string[] = [];
  try {
    const token = await mod.login();
    scopes = Array.isArray(token?.scopes) ? token.scopes : [];
  } catch (e) {
    const message = kakaoLoginMessage(e);
    return { ok: false, message };
  }
  await setKakaoState({ connected: true, scopes, calendarAllowed: null, message: undefined });

  // 실제로 일정을 읽어 봐서 권한 확인
  try {
    const { from, to } = cacheRange();
    const end = new Date(Math.min(to.getTime(), from.getTime() + 2 * DAY_MS));
    await fetchKakaoEvents(mod, from, end);
    await setKakaoState({ calendarAllowed: true, message: undefined });
  } catch (e) {
    const message = kakaoApiMessage(e);
    const allowed = isKakaoPermissionError(e) ? false : null;
    await setKakaoState({ calendarAllowed: allowed, message });
    // 동의 목록에 톡캘린더가 없으면 그 안내를 우선
    const scopeHint =
      scopes.length && !scopes.some((s) => s.startsWith(KAKAO_SCOPE)) && allowed === false ? MSG.kakaoScopeMissing : message;
    return { ok: false, message: scopeHint };
  }
  await refreshCalendarCache(true);
  return { ok: true, message: MSG.kakaoConnected };
}

export async function disconnectKakao(): Promise<void> {
  const mod = kakaoModule();
  if (mod) {
    // unlink: 다음 연결 때 동의 화면이 다시 나와 새 동의항목(톡캘린더)을 받을 수 있다
    try {
      await mod.unlink();
    } catch {
      try {
        await mod.logout();
      } catch {
        // 이미 로그아웃 상태
      }
    }
  }
  await writeJson(K.kakao, { connected: false, calendarAllowed: null } satisfies KakaoState);
  const cache = await readJson<CalendarCache>(K.cache);
  if (cache) {
    await writeJson(K.cache, { ...cache, events: cache.events.filter((e) => e.source !== 'kakao') });
  }
}

export async function kakaoStatus(): Promise<{ connected: boolean; calendarAllowed: boolean | null; message?: string }> {
  if (!isKakaoBuilt()) return { connected: false, calendarAllowed: null, message: MSG.kakaoNotBuilt };
  const s = await getKakaoState();
  return { connected: s.connected, calendarAllowed: s.calendarAllowed, message: s.message };
}

// ─────────────────────────── 휴대폰 캘린더 ───────────────────────────

export async function deviceCalendarStatus(): Promise<{ granted: boolean; canAskAgain: boolean }> {
  try {
    const p = await ExpoCalendar.getCalendarPermissions();
    return { granted: p.granted, canAskAgain: p.canAskAgain };
  } catch {
    return { granted: false, canAskAgain: false };
  }
}

export async function requestDeviceCalendar(): Promise<{ granted: boolean; canAskAgain: boolean }> {
  try {
    const p = await ExpoCalendar.requestCalendarPermissions();
    if (p.granted) await refreshCalendarCache(true);
    return { granted: p.granted, canAskAgain: p.canAskAgain };
  } catch {
    return { granted: false, canAskAgain: false };
  }
}

async function fetchDeviceEvents(from: Date, to: Date): Promise<CalendarEventLike[]> {
  const calendars = await ExpoCalendar.getCalendars(ExpoCalendar.EntityTypes.EVENT);
  if (!calendars.length) return [];
  const events = await ExpoCalendar.listEvents(calendars, from, to);
  const out: CalendarEventLike[] = [];
  for (const ev of events) {
    if (!ev?.title || ev.startDate == null) continue;
    out.push({
      title: String(ev.title),
      start: ev.startDate,
      end: ev.endDate ?? null,
      allDay: Boolean(ev.allDay),
      source: 'device',
    });
  }
  return out;
}

// ─────────────────────────── 새로고침 · 조회 ───────────────────────────

let inflight: Promise<void> | null = null;

/** 캐시 새로고침 (force 가 아니면 6시간 안에 받은 캐시가 있으면 그대로) */
export async function refreshCalendarCache(force = false): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    const now = new Date();
    const { from, to } = cacheRange(now);
    const old = await readJson<CalendarCache>(K.cache);
    if (
      !force &&
      old &&
      now.getTime() - old.fetchedAt < REFRESH_MS &&
      old.from <= from.getTime() &&
      old.to >= to.getTime() - DAY_MS
    ) {
      return;
    }

    const events: CachedEvent[] = [];
    const errors: Partial<Record<CalendarSource, string>> = {};
    const keepOld = (source: CalendarSource) => {
      for (const e of old?.events ?? []) if (e.source === source) events.push(e);
    };

    // 카카오
    const mod = kakaoModule();
    const kakao = mod ? await getKakaoState() : null;
    if (mod && kakao?.connected && kakao.calendarAllowed !== false) {
      try {
        for (const ev of await fetchKakaoEvents(mod, from, to)) {
          const c = toCached(ev, 'kakao');
          if (c) events.push(c);
        }
        if (kakao.calendarAllowed !== true || kakao.message) await setKakaoState({ calendarAllowed: true, message: undefined });
      } catch (e) {
        errors.kakao = kakaoApiMessage(e);
        await setKakaoState({ calendarAllowed: isKakaoPermissionError(e) ? false : kakao.calendarAllowed, message: errors.kakao });
        keepOld('kakao');
      }
    }

    // 휴대폰 캘린더
    if ((await deviceCalendarStatus()).granted) {
      try {
        for (const ev of await fetchDeviceEvents(from, to)) {
          const c = toCached(ev, 'device');
          if (c) events.push(c);
        }
      } catch (e) {
        errors.device = `휴대폰 캘린더 조회 실패: ${errText(e)}`;
        keepOld('device');
      }
    }

    await writeJson(K.cache, {
      fetchedAt: now.getTime(),
      from: from.getTime(),
      to: to.getTime(),
      events,
      errors: Object.keys(errors).length ? errors : undefined,
    } satisfies CalendarCache);
  })();
  try {
    await inflight;
  } finally {
    inflight = null;
  }
}

/**
 * 그 날(현지 날짜) 키워드가 든 일정이 있으면 { 제목, 출처 }. planner 가 차로 갈지 정할 때 쓴다.
 * 오류는 던지지 않는다 (캘린더를 못 읽으면 null).
 */
export async function getCarDayEvent(
  date: Date,
  keywords: string[],
): Promise<{ title: string; source: 'kakao' | 'device' } | null> {
  try {
    await refreshCalendarCache(false);
  } catch {
    // 예전 캐시로 계속
  }
  const cache = await readJson<CalendarCache>(K.cache);
  if (!cache?.events?.length) return null;
  const hit = findCarDayEvent(cache.events, date, keywords);
  return hit ? { title: hit.title.trim(), source: hit.source === 'kakao' ? 'kakao' : 'device' } : null;
}
