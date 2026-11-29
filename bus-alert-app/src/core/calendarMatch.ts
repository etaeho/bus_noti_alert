/**
 * 캘린더 일정 → "차로 가는 날" 계산 (순수 함수, 네이티브 의존 없음).
 *
 * - 일정 제목에 키워드(기본 '당직')가 들어 있고 그 날(현지 시각 00:00~24:00)과 겹치면 그 날은 차로 가는 날.
 * - 종일 일정은 끝 날짜가 "다음 날 0시"(배타)로 오는 경우가 대부분이다 (카카오·안드로이드 캘린더).
 *   안드로이드 캘린더는 종일 일정을 UTC 0시로 저장하므로, 현지 시각(KST)으로 바꾸면 하루가 밀린다 →
 *   종일 일정은 날짜 문자열의 앞 10자리(또는 UTC 날짜)를 그대로 날짜로 쓴다.
 * - 여러 날에 걸친 일정은 겹치는 날 모두 포함한다.
 */

export const DEFAULT_CAR_KEYWORDS = ['당직'];

export type CalendarSource = 'kakao' | 'device';

export interface CalendarEventLike {
  title: string;
  /** ISO 8601 문자열 / Date / epoch ms */
  start: string | Date | number;
  /** 없으면 시작 시각만 있는 일정 (그 날 하루) */
  end?: string | Date | number | null;
  allDay?: boolean;
  source?: CalendarSource;
}

/** 한 번에 펼칠 최대 일수 (잘못된 데이터로 무한히 도는 것 방지) */
const MAX_SPAN_DAYS = 400;
const DAY_MS = 24 * 3600 * 1000;

const pad = (n: number) => String(n).padStart(2, '0');

/** 현지 시각 기준 'YYYY-MM-DD' */
export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toDate(v: string | Date | number): Date | null {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

/** 종일 일정의 날짜 (Y, M(0-based), D) — 시간대 변환 없이 */
function allDayParts(v: string | Date | number): [number, number, number] | null {
  if (typeof v === 'string') {
    const m = DATE_PREFIX.exec(v.trim());
    if (m) return [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  }
  const d = toDate(v);
  if (!d) return null;
  // 안드로이드: 종일 일정은 UTC 0시. 그 밖(iOS 등)은 현지 0시로 온다.
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0) {
    return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  }
  return [d.getFullYear(), d.getMonth(), d.getDate()];
}

/** 일정이 겹치는 날짜 목록 (현지 'YYYY-MM-DD') */
export function eventDays(ev: CalendarEventLike): string[] {
  const out: string[] = [];
  if (ev.allDay) {
    const s = allDayParts(ev.start);
    if (!s) return out;
    const e = ev.end != null ? allDayParts(ev.end) : null;
    // 날짜끼리 비교하기 위해 UTC 자정 기준 일 번호로 바꾼다
    const sDay = Math.round(Date.UTC(s[0], s[1], s[2]) / DAY_MS);
    let lastDay = sDay;
    if (e) {
      const eDay = Math.round(Date.UTC(e[0], e[1], e[2]) / DAY_MS);
      // 끝 날짜는 배타 (다음 날 0시). 시작과 같거나 앞서면 하루짜리로 본다.
      if (eDay > sDay) lastDay = eDay - 1;
    }
    for (let n = sDay; n <= lastDay && n - sDay < MAX_SPAN_DAYS; n++) {
      const d = new Date(n * DAY_MS);
      out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
    }
    return out;
  }

  const start = toDate(ev.start);
  if (!start) return out;
  const endRaw = ev.end != null ? toDate(ev.end) : null;
  const end = endRaw && endRaw.getTime() > start.getTime() ? endRaw : null;

  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  if (!end) return [localDateKey(day)];
  for (let i = 0; i < MAX_SPAN_DAYS; i++) {
    // [day, nextDay) 와 [start, end) 가 겹치면 포함 (끝이 정확히 0시면 그 날은 제외)
    if (day.getTime() >= end.getTime()) break;
    out.push(localDateKey(day));
    day.setDate(day.getDate() + 1);
  }
  return out;
}

export function normalizeKeywords(keywords: string[] | undefined | null): string[] {
  const list = (keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_CAR_KEYWORDS.map((k) => k.toLowerCase());
}

export function titleMatches(title: string, keywords: string[] | undefined | null): boolean {
  const t = (title ?? '').toLowerCase();
  return normalizeKeywords(keywords).some((k) => t.includes(k));
}

/** 키워드가 제목에 들어간 일정 → 날짜별 첫 일정 제목 */
export function eventsToCarDays(
  events: CalendarEventLike[],
  keywords: string[] | undefined | null,
): Map<string, string> {
  const days = new Map<string, string>();
  for (const ev of events) {
    if (!ev || typeof ev.title !== 'string' || !titleMatches(ev.title, keywords)) continue;
    for (const key of eventDays(ev)) {
      if (!days.has(key)) days.set(key, ev.title.trim());
    }
  }
  return days;
}

/** 그 날의 첫 매칭 일정 (출처 포함) */
export function findCarDayEvent(
  events: CalendarEventLike[],
  date: Date,
  keywords: string[] | undefined | null,
): CalendarEventLike | null {
  const key = localDateKey(date);
  for (const ev of events) {
    if (!ev || typeof ev.title !== 'string' || !titleMatches(ev.title, keywords)) continue;
    if (eventDays(ev).includes(key)) return ev;
  }
  return null;
}

/**
 * 카카오 톡캘린더 일정 목록 응답 파싱 (방어적으로).
 * 문서 기준 형태 (직접 확인 못 함 — 실제 응답으로 검증 필요):
 *   { events: [{ id, title, type, calendar_id, time: { start_at, end_at, time_zone, all_day, lunar }, ... }],
 *     has_next_events?: boolean, next?: string }
 */
export function parseKakaoEvents(json: unknown): CalendarEventLike[] {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const list = Array.isArray(root.events) ? root.events : [];
  const out: CalendarEventLike[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Record<string, unknown>;
    const title = typeof e.title === 'string' ? e.title : '';
    const time = (e.time && typeof e.time === 'object' ? e.time : {}) as Record<string, unknown>;
    const start = typeof time.start_at === 'string' ? time.start_at : null;
    if (!title || !start) continue;
    const end = typeof time.end_at === 'string' ? time.end_at : null;
    const allDay = time.all_day === true || time.all_day === 'true';
    out.push({ title, start, end, allDay, source: 'kakao' });
  }
  return out;
}

/** 카카오 캘린더 목록 응답에서 캘린더 ID 들 (문서 기준: calendars[], subscribe_calendars[] — 검증 필요) */
export function parseKakaoCalendarIds(json: unknown): string[] {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const ids: string[] = [];
  for (const field of ['calendars', 'subscribe_calendars']) {
    const list = root[field];
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      const id = c && typeof c === 'object' ? (c as Record<string, unknown>).id : null;
      if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** [from, to) 를 최대 maxDays 일씩 나눈다 (카카오 API 는 한 번에 최대 31일) */
export function splitRange(from: Date, to: Date, maxDays = 31): Array<[Date, Date]> {
  const out: Array<[Date, Date]> = [];
  let s = from.getTime();
  const e = to.getTime();
  const step = maxDays * DAY_MS;
  while (s < e && out.length < 100) {
    const n = Math.min(s + step, e);
    out.push([new Date(s), new Date(n)]);
    s = n;
  }
  return out;
}
