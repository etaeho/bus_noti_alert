/**
 * 앱 기록(오류 · 활동) 항목 만들기 · 민감 정보 지우기 · 공유 문구 — 순수 로직 (Expo/RN 의존 없음)
 */

export const LOG_MAX_ENTRIES = 300;
/** 스택은 앞쪽 몇 줄만 남긴다 */
export const LOG_STACK_LINES = 6;
const MSG_MAX = 500;

export type LogLevel = 'error' | 'info';

export interface LogEntry {
  at: number;
  msg: string;
  /** 없으면 예전 기록 → info (단, 문구에 실패/오류가 있으면 error 로 봄) */
  level?: LogLevel;
  /** 어디서 났는지 (예: '백그라운드 태스크', '전역 오류') */
  context?: string;
  /** 스택 앞부분 */
  stack?: string;
}

const SECRET_PARAM = /\b(service_?key|api_?key|app_?key|auth_?key|access_?token|token|key|secret|password|appkey|authorization)\s*[=:]\s*("[^"]*"|'[^']*'|[^&\s,;)"']+)/gi;
const URL_QUERY = /(\bhttps?:\/\/[^\s?#"')]+)\?[^\s#"')]*/gi;

/** URL 쿼리(서비스 키 등) 와 key=값 형태의 비밀 값을 지운다 */
export function sanitizeLogText(s: string): string {
  return s.replace(URL_QUERY, '$1?…').replace(SECRET_PARAM, (_m, k: string) => `${k}=***`);
}

export function stackHead(stack: string | undefined, lines = LOG_STACK_LINES): string | undefined {
  if (!stack) return undefined;
  const head = stack
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, lines)
    .join('\n');
  return head ? sanitizeLogText(head) : undefined;
}

function errorParts(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) return { message: err.message || err.name, stack: err.stack };
  if (err && typeof err === 'object') {
    const o = err as { message?: unknown; stack?: unknown };
    if (typeof o.message === 'string') return { message: o.message, stack: typeof o.stack === 'string' ? o.stack : undefined };
    try {
      return { message: JSON.stringify(err) };
    } catch {
      return { message: String(err) };
    }
  }
  return { message: String(err) };
}

export function makeErrorEntry(context: string, err: unknown, at = Date.now()): LogEntry {
  const { message, stack } = errorParts(err);
  let head = stackHead(stack);
  // 스택 첫 줄이 "Error: 메시지" 이면 중복이라 뺀다
  if (head) {
    const [first, ...rest] = head.split('\n');
    if (first.includes(message)) head = rest.join('\n') || undefined;
  }
  return {
    at,
    level: 'error',
    context,
    msg: sanitizeLogText(message).slice(0, MSG_MAX),
    ...(head ? { stack: head } : {}),
  };
}

/** appendLog 문구 → 항목. 실패/오류 문구는 error 로 분류 */
export function makeInfoEntry(msg: string, at = Date.now()): LogEntry {
  const clean = sanitizeLogText(msg).slice(0, MSG_MAX);
  return { at, level: /실패|오류|에러|error|fail/i.test(clean) ? 'error' : 'info', msg: clean };
}

export function entryLevel(e: LogEntry): LogLevel {
  if (e.level) return e.level;
  return /실패|오류|에러/.test(e.msg) ? 'error' : 'info';
}

/** 최신이 앞. 최대 LOG_MAX_ENTRIES */
export function pushEntry(list: LogEntry[], e: LogEntry, max = LOG_MAX_ENTRIES): LogEntry[] {
  return [e, ...list].slice(0, max);
}

function stamp(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatEntry(e: LogEntry): string {
  const lvl = entryLevel(e) === 'error' ? 'E' : 'I';
  const ctx = e.context ? ` [${e.context}]` : '';
  const stack = e.stack ? `\n    ${e.stack.split('\n').join('\n    ')}` : '';
  return `${stamp(e.at)} ${lvl}${ctx} ${e.msg}${stack}`;
}

/** 공유용 텍스트 (헤더 + 항목들) */
export function formatLogForShare(entries: LogEntry[], header: string): string {
  return [header, `기록 ${entries.length}개`, '', ...entries.map(formatEntry)].join('\n');
}
