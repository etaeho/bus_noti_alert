/**
 * 한국천문연구원 특일정보(공휴일) 응답 해석 (순수 함수, 테스트 대상)
 *
 * API (문서 기준, 직접 확인 못 함 — 검증 필요):
 *   GET http://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo
 *       ?serviceKey=&solYear=2026&solMonth=12&_type=json&numOfRows=50
 *   → { response: { header: { resultCode: '00', resultMsg }, body: { items: { item: [...] | {...} } | '', totalCount } } }
 *     item: { dateKind: '01', dateName: '기독탄신일', isHoliday: 'Y', locdate: 20261225, seq: 1 }
 *   활용신청 전 / 키 오류면 XML(OpenAPI_ServiceResponse · returnAuthMsg) 이나 HTTP 401/403 이 온다.
 */

export interface HolidayParseResult {
  ok: boolean;
  /** resultCode 또는 오류 코드 */
  code: string;
  message: string;
  /** 'YYYY-MM-DD' 정렬, 중복 없음 (isHoliday === 'Y' 만) */
  dates: string[];
  /** 공휴일 이름 { 'YYYY-MM-DD': '기독탄신일' } */
  names: Record<string, string>;
}

/** 20261225 / '20261225' → '2026-12-25' (형식이 다르면 null) */
export function locdateToKey(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!/^\d{8}$/.test(s)) return null;
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function fail(code: string, message: string): HolidayParseResult {
  return { ok: false, code, message, dates: [], names: {} };
}

/** 응답 본문(텍스트 또는 이미 파싱한 JSON) → 공휴일 목록. 오류는 던지지 않고 ok:false */
export function parseHolidayResponse(body: unknown): HolidayParseResult {
  let data: unknown = body;
  if (typeof body === 'string') {
    const t = body.trim();
    if (!t) return fail('EMPTY', '빈 응답');
    if (t.startsWith('<')) {
      // 인증 오류 XML: <returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg><returnReasonCode>30</returnReasonCode>
      const auth = /<returnAuthMsg>([^<]*)<\/returnAuthMsg>/.exec(t)?.[1]?.trim();
      const reason = /<returnReasonCode>([^<]*)<\/returnReasonCode>/.exec(t)?.[1]?.trim();
      const code = /<resultCode>([^<]*)<\/resultCode>/.exec(t)?.[1]?.trim();
      if (auth || reason) return fail(reason || 'AUTH', auth || '인증 오류');
      if (code && code !== '00') return fail(code, /<resultMsg>([^<]*)<\/resultMsg>/.exec(t)?.[1]?.trim() || 'API 오류');
      return fail('XML', 'JSON 이 아닌 응답');
    }
    try {
      data = JSON.parse(t);
    } catch {
      return fail('PARSE', t.slice(0, 60));
    }
  }
  const resp = (data as { response?: { header?: { resultCode?: unknown; resultMsg?: unknown }; body?: { items?: unknown } } } | null)
    ?.response;
  if (!resp) return fail('FORMAT', '알 수 없는 응답 형식');
  const code = String(resp.header?.resultCode ?? '').trim();
  const message = String(resp.header?.resultMsg ?? '').trim();
  if (code !== '00') return fail(code || 'NOCODE', message || 'API 오류');

  const items = resp.body?.items;
  const raw = items && typeof items === 'object' ? (items as { item?: unknown }).item : undefined;
  const list = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  const names: Record<string, string> = {};
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const o = it as { isHoliday?: unknown; locdate?: unknown; dateName?: unknown };
    if (String(o.isHoliday ?? '').trim().toUpperCase() !== 'Y') continue;
    const key = locdateToKey(o.locdate);
    if (!key) continue;
    names[key] = names[key] ? names[key] : String(o.dateName ?? '').trim();
  }
  return { ok: true, code, message, dates: Object.keys(names).sort(), names };
}

/** 오류 코드 → 사용자 안내 (활용신청 전인지) */
export function holidayErrorText(code: string, message: string): string {
  const c = code.trim();
  if (['20', '30', '401', '403'].includes(c) || /NOT_REGISTERED|UNREGISTERED|SERVICE_KEY|ACCESS_DENIED|Forbidden|Unauthorized/i.test(`${c} ${message}`)) {
    return '아직 활용신청이 승인되지 않았어요';
  }
  if (c === '22' || /LIMITED/i.test(message)) return '오늘 호출 한도를 넘었어요 (내일 다시 확인)';
  return `확인 실패 (${code}${message ? `: ${message.slice(0, 40)}` : ''})`;
}
