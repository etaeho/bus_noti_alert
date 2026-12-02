/**
 * 공휴일 (한국천문연구원 특일정보) — data.go.kr 활용신청이 승인되면 자동으로 켜진다.
 *
 *  - checkHolidayApi: 이번 달 getRestDeInfo 한 번으로 승인 여부 확인 (하루 1번 캐시, force 면 바로)
 *  - getHolidays: 올해 + 내년 공휴일 'YYYY-MM-DD' (AsyncStorage 7일 캐시). 승인 전이면 [] (예전에 받은 목록이 있으면 그것)
 *
 * 요청 형식은 문서 기준 (검증 필요): core/holidays.ts 참고.
 * 연 단위(solMonth 생략) 요청을 먼저 해 보고, 실패하거나 비어 있으면 달마다 요청한다.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { normalizeServiceKey } from '../core/busApi';
import { holidayErrorText, parseHolidayResponse, type HolidayParseResult } from '../core/holidays';
import { localDateKey } from '../core/modes';
import { getApiKey } from './storage';

const API = 'http://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo';
const K = {
  status: 'busalert:holidayStatus:v1',
  cache: 'busalert:holidays:v1',
};
const CACHE_MS = 7 * 24 * 3600_000;
const TIMEOUT_MS = 10_000;

export interface HolidayApiStatus {
  /** 확인한 날 'YYYY-MM-DD' */
  day: string;
  checkedAt: number;
  ok: boolean;
  message: string;
}

interface HolidayCache {
  fetchedAt: number;
  years: number[];
  dates: string[];
}

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

async function writeJson(key: string, v: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(v));
  } catch {
    // 다음에 다시
  }
}

async function call(serviceKey: string, year: number, month?: number): Promise<HolidayParseResult> {
  const q = [
    `serviceKey=${encodeURIComponent(normalizeServiceKey(serviceKey))}`,
    `solYear=${year}`,
    ...(month ? [`solMonth=${String(month).padStart(2, '0')}`] : []),
    '_type=json',
    `numOfRows=${month ? 50 : 100}`,
  ].join('&');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API}?${q}`, { signal: controller.signal });
    const text = await res.text();
    const parsed = parseHolidayResponse(text);
    if (!res.ok && parsed.ok) return { ...parsed, ok: false, code: String(res.status), message: `HTTP ${res.status}` };
    if (!res.ok && (parsed.code === 'PARSE' || parsed.code === 'EMPTY' || parsed.code === 'FORMAT'))
      return { ...parsed, code: String(res.status), message: `HTTP ${res.status}` };
    return parsed;
  } catch (e) {
    return { ok: false, code: 'NET', message: (e as Error)?.name === 'AbortError' ? '응답 시간 초과' : '네트워크 오류', dates: [], names: {} };
  } finally {
    clearTimeout(timer);
  }
}

export async function getHolidayApiStatus(): Promise<HolidayApiStatus | null> {
  return readJson<HolidayApiStatus>(K.status);
}

let checking: Promise<HolidayApiStatus> | null = null;

/** 승인 확인 (오늘 이미 확인했으면 그 결과, force 면 다시) */
export async function checkHolidayApi(force = false): Promise<HolidayApiStatus> {
  const today = localDateKey(Date.now());
  const old = await getHolidayApiStatus();
  if (!force && old && old.day === today) return old;
  if (checking) return checking;
  checking = (async () => {
    const key = await getApiKey();
    let st: HolidayApiStatus;
    if (!key) {
      st = { day: today, checkedAt: Date.now(), ok: false, message: '공공데이터 키가 없는 빌드예요' };
    } else {
      const d = new Date();
      const r = await call(key, d.getFullYear(), d.getMonth() + 1);
      st = {
        day: today,
        checkedAt: Date.now(),
        ok: r.ok,
        message: r.ok ? '승인됨 · 공휴일을 자동으로 반영해요' : holidayErrorText(r.code, r.message),
      };
      // 네트워크 오류는 "오늘 확인함" 으로 남기지 않음 (다음에 다시)
      if (!r.ok && r.code === 'NET') st.day = '';
    }
    await writeJson(K.status, st);
    if (st.ok && !old?.ok) {
      // 방금 승인됨 → 목록을 새로 받도록
      await AsyncStorage.removeItem(K.cache).catch(() => {});
      memo = null;
    }
    return st;
  })();
  try {
    return await checking;
  } finally {
    checking = null;
  }
}

async function fetchYear(key: string, year: number): Promise<string[] | null> {
  const whole = await call(key, year);
  if (whole.ok && whole.dates.length) return whole.dates;
  const out: string[] = [];
  for (let m = 1; m <= 12; m++) {
    const r = await call(key, year, m);
    if (!r.ok) return out.length ? out : null;
    out.push(...r.dates);
  }
  return out;
}

let memo: { at: number; dates: string[] } | null = null;
let loading: Promise<string[]> | null = null;

/** 올해 + 내년 공휴일 'YYYY-MM-DD'. 오류는 던지지 않는다 */
export async function getHolidays(): Promise<string[]> {
  if (memo && Date.now() - memo.at < 10 * 60_000) return memo.dates;
  if (loading) return loading;
  loading = (async () => {
    const year = new Date().getFullYear();
    const cached = await readJson<HolidayCache>(K.cache);
    if (cached && Date.now() - cached.fetchedAt < CACHE_MS && cached.years.includes(year)) return cached.dates;
    try {
      const st = await checkHolidayApi(false);
      if (!st.ok) return cached?.dates ?? [];
      const key = await getApiKey();
      const years: number[] = [];
      const dates = new Set<string>();
      for (const y of [year, year + 1]) {
        const list = await fetchYear(key, y);
        if (list == null) {
          if (y === year) return cached?.dates ?? [];
          continue; // 내년 자료는 아직 없을 수 있음
        }
        years.push(y);
        for (const d of list) dates.add(d);
      }
      const out = [...dates].sort();
      await writeJson(K.cache, { fetchedAt: Date.now(), years, dates: out } satisfies HolidayCache);
      return out;
    } catch {
      return cached?.dates ?? [];
    }
  })();
  try {
    const dates = await loading;
    memo = { at: Date.now(), dates };
    return dates;
  } finally {
    loading = null;
  }
}

/** 오늘 이후 가장 가까운 공휴일 몇 개 (설정 화면 표시용) */
export async function upcomingHolidays(n = 3): Promise<string[]> {
  const today = localDateKey(Date.now());
  return (await getHolidays()).filter((d) => d >= today).slice(0, n);
}
