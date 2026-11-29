/**
 * 지하철 구간 데이터 — 대전 도시철도 1호선 우선, 서울은 별도 키가 있을 때만 (부분 지원).
 *
 * 구성
 *  1) 대전 1호선 22개 역 (반석 order 0 … 판암 order 21) 정적 목록 + 가까운 역 찾기
 *  2) 역 간 소요시간 모델 (좌표 거리 기반 주행시간 + 정차시간)
 *  3) 차편(Departure):
 *     - 국토교통부(TAGO) 지하철정보 SubwayInfoService 역별 시간표 (data.go.kr 키, 별도 활용신청 필요)
 *     - 실패/미신청/미지원이면 번들한 운행간격(headway) 모델로 추정 → source: 'estimate'
 *  4) subwaySegmentData: planner 에 넘길 SegmentData (departures + 행선별 rideSec)
 *
 * 순수 함수는 now(epoch ms)를 인자로 받는다. 네트워크 함수는 busApi 처럼 서비스키를 인자로 받는다.
 * 시각 계산은 기기 현지 시각(Date#getHours 등) 기준 — 앱은 한국 시간대에서 쓰인다고 가정.
 */
import { normalizeServiceKey, parseTagoResponse } from './busApi';
import { distanceM } from './decide';
import type { Departure, LatLng, RideStats, SegmentData, Station, SubwaySegment } from './trip.types';

export const DAEJEON_LINE1 = 'daejeon-1';

/* ───────────────────────────── 1. 역 목록 ───────────────────────────── */

/**
 * 대전 도시철도 1호선 (반석 → 판암, 22개 역, 약 22.7 km).
 * id = 'DJ1-' + 대전교통공사 역번호 (판암 101 … 반석 122).
 *
 * 좌표 출처: OpenStreetMap 역 노드 (CI 에서 tools/subway_probe.py 로 받아 확인, 역 이름 버스정류장 좌표와 수십 m 이내로 일치).
 * 역 순서·역번호·역명은 대전교통공사 노선도와 일치.
 */
// 좌표: OpenStreetMap 역 노드 (CI tools/subway_probe.py 로 확인, 출구 앞 버스정류장 좌표와도 대조)
const DJ1_RAW: [code: number, name: string, lat: number, lon: number][] = [
  [122, '반석', 36.39194, 127.31482],
  [121, '지족', 36.38411, 127.31954],
  [120, '노은', 36.37411, 127.31791],
  [119, '월드컵경기장', 36.36683, 127.3179],
  [118, '현충원', 36.35941, 127.32149],
  [117, '구암', 36.35663, 127.33073],
  [116, '유성온천', 36.3537, 127.34165],
  [115, '갑천', 36.35455, 127.35456],
  [114, '월평', 36.35834, 127.36446],
  [113, '갈마', 36.35766, 127.37279],
  [112, '정부청사', 36.35761, 127.38162],
  [111, '시청', 36.35144, 127.38659],
  [110, '탄방', 36.34595, 127.38467],
  [109, '용문', 36.3382, 127.39326],
  [108, '오룡', 36.3284, 127.40506],
  [107, '서대전네거리', 36.32239, 127.41251],
  [106, '중구청', 36.32478, 127.41958],
  [105, '중앙로', 36.32859, 127.42592],
  [104, '대전역', 36.33135, 127.43336],
  [103, '대동', 36.32941, 127.44291],
  [102, '신흥', 36.31958, 127.44896],
  [101, '판암', 36.317, 127.45871],
];

export const DAEJEON_LINE1_STATIONS: readonly Station[] = DJ1_RAW.map(([code, name, latitude, longitude], order) => ({
  id: `DJ1-${code}`,
  name,
  lineId: DAEJEON_LINE1,
  order,
  latitude,
  longitude,
}));

/** 종착역 (order 0 = 반석, 마지막 = 판암) */
export const DJ1_WEST_TERMINUS = DAEJEON_LINE1_STATIONS[0];
export const DJ1_EAST_TERMINUS = DAEJEON_LINE1_STATIONS[DAEJEON_LINE1_STATIONS.length - 1];

export function stationsOfLine(lineId: string): readonly Station[] {
  return lineId === DAEJEON_LINE1 ? DAEJEON_LINE1_STATIONS : [];
}

/** 역명(‘역’ 접미사 무시)으로 찾기 */
export function findStationByName(name: string, lineId = DAEJEON_LINE1): Station | undefined {
  const n = name.trim().replace(/\s+/g, '').replace(/역$/, '');
  return stationsOfLine(lineId).find((s) => s.name === n || (n === '대전' && s.name === '대전역'));
}

export interface NearbyStation {
  station: Station;
  /** 직선 거리 m */
  distanceM: number;
}

/** point 에서 가까운 역 순서대로 (기본: 대전 1호선) */
export function findNearestStations(
  point: LatLng,
  limit = 3,
  stations: readonly Station[] = DAEJEON_LINE1_STATIONS,
): NearbyStation[] {
  return stations
    .map((station) => ({
      station,
      distanceM: distanceM(point.latitude, point.longitude, station.latitude, station.longitude),
    }))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, Math.max(0, limit));
}

/* ─────────────────────────── 2. 역 간 소요시간 ─────────────────────────── */

/**
 * 역 간 주행시간 모델 (대전교통공사 '역간 소요시간' API 를 쓸 수 없을 때의 추정값).
 *  주행 = 가감속 손실 HOP_OVERHEAD_SEC + 선로거리/순항속도
 *  선로거리 = 직선거리 × TRACK_FACTOR (곡선 보정)
 *  정차 = 중간역마다 DWELL_SEC
 * 전 구간 합 ≈ 41분 (알려진 판암~반석 약 40분 안팎과 맞춤). 역 하나당 평균 ≈ 2분(정차 포함).
 */
const HOP_OVERHEAD_SEC = 25;
const CRUISE_MPS = 16; // ≈ 58 km/h (표정속도가 아니라 순항 근사)
const TRACK_FACTOR = 1.1;
export const DWELL_SEC = 25;

function hopRunSec(a: Station, b: Station): number {
  const d = distanceM(a.latitude, a.longitude, b.latitude, b.longitude) * TRACK_FACTOR;
  return Math.round(HOP_OVERHEAD_SEC + d / CRUISE_MPS);
}

/** DJ1_HOP_SEC[i] = order i → i+1 주행 초 (정차 제외) */
export const DJ1_HOP_SEC: readonly number[] = DAEJEON_LINE1_STATIONS.slice(1).map((s, i) =>
  hopRunSec(DAEJEON_LINE1_STATIONS[i], s),
);

function hopsOf(lineId: string): readonly number[] | null {
  return lineId === DAEJEON_LINE1 ? DJ1_HOP_SEC : null;
}

/** 대략 역당 2분 (모르는 노선) */
const FALLBACK_HOP_SEC = 120;

/**
 * 탑승역 출발 → 하차역 도착까지 초 (중간역 정차 포함, 탑승·하차역 정차 제외).
 * 노선이 다르면 오류.
 */
export function rideSecBetween(board: Station, alight: Station): number {
  if (board.lineId !== alight.lineId) throw new Error(`다른 노선: ${board.lineId} → ${alight.lineId}`);
  const lo = Math.min(board.order, alight.order);
  const hi = Math.max(board.order, alight.order);
  if (lo === hi) return 0;
  const hops = hopsOf(board.lineId);
  if (!hops) return (hi - lo) * FALLBACK_HOP_SEC;
  let sec = 0;
  for (let i = lo; i < hi; i++) sec += hops[i] ?? FALLBACK_HOP_SEC - DWELL_SEC;
  return sec + (hi - lo - 1) * DWELL_SEC;
}

/* ───────────────────────────── 3. 방향 ───────────────────────────── */

export type Dj1Direction = 'to-panam' | 'to-banseok';

/** 순서가 커지면 반석→판암 방향(판암행), 작아지면 판암→반석 방향(반석행) */
export function directionOf(board: Station, alight: Station): Dj1Direction {
  return alight.order > board.order ? 'to-panam' : 'to-banseok';
}

/** Departure.line 에 쓰는 행선 이름 (대전 1호선은 모든 열차가 종착역까지 간다고 가정) */
export function destinationLabel(dir: Dj1Direction): string {
  return dir === 'to-panam' ? `${DJ1_EAST_TERMINUS.name}행` : `${DJ1_WEST_TERMINUS.name}행`;
}

/* ────────────────────────── 4. 운행간격(headway) 모델 ────────────────────────── */

export type DayType = 'weekday' | 'saturday' | 'holiday';

/** 매년 같은 날짜의 법정 공휴일 (MM-DD). 설·추석·부처님오신날·대체공휴일은 포함 못 함 → opts.holidays 로 넘길 것 */
const FIXED_HOLIDAYS = new Set(['01-01', '03-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25']);

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 운행일 기준 요일 구분. holidays 는 'YYYY-MM-DD' 목록 */
export function dayTypeOf(date: Date, holidays: readonly string[] = []): DayType {
  const key = ymd(date);
  if (date.getDay() === 0 || FIXED_HOLIDAYS.has(key.slice(5)) || holidays.includes(key)) return 'holiday';
  if (date.getDay() === 6) return 'saturday';
  return 'weekday';
}

interface HeadwayBand {
  /** 종착역 출발 시각(분, 운행일 0시 기준) 이 구간 시작 */
  fromMin: number;
  headwayMin: number;
}

export interface Dj1ServiceModel {
  /** 양쪽 종착역 첫차 출발 (분) */
  firstDepMin: number;
  /** 양쪽 종착역 막차 출발 (분, 24시 넘으면 1440+) */
  lastDepMin: number;
  bands: Record<DayType, HeadwayBand[]>;
}

const hm = (h: number, m = 0) => h * 60 + m;

/**
 * 대전 1호선 운행간격 모델 — 공식 시간표가 아닌 추정.
 * 근거:
 *  - 첫차 05:30 (양 종착역), 막차는 자료마다 23:30~23:58 → 놓치지 않도록 이른 쪽 23:30 사용
 *  - 개통 당시 계획: 출근 5분 / 평시 10분. 이후 혼잡시간대(배차 5분) 시작을 약 1시간 앞당기고(2024 보도)
 *    평일 퇴근시간대 증편 조정 보도 → 평일 07~09시 5분, 17~19시 반 6분, 낮 8분, 이른아침·저녁 10분, 21시 이후 12분
 *  - 토요일 낮 10분, 일·공휴일 낮 10~12분 (주말 혼잡시간대 증편 없음)
 * 역별 실제 시각과 수 분 차이가 날 수 있으므로 source 는 'estimate'.
 */
export const DJ1_SERVICE: Dj1ServiceModel = {
  firstDepMin: hm(5, 30),
  lastDepMin: hm(23, 30),
  bands: {
    weekday: [
      { fromMin: hm(5, 30), headwayMin: 10 },
      { fromMin: hm(7), headwayMin: 5 },
      { fromMin: hm(9), headwayMin: 8 },
      { fromMin: hm(17), headwayMin: 6 },
      { fromMin: hm(19, 30), headwayMin: 10 },
      { fromMin: hm(21), headwayMin: 12 },
    ],
    saturday: [
      { fromMin: hm(5, 30), headwayMin: 12 },
      { fromMin: hm(7), headwayMin: 10 },
      { fromMin: hm(21), headwayMin: 12 },
    ],
    holiday: [
      { fromMin: hm(5, 30), headwayMin: 12 },
      { fromMin: hm(8), headwayMin: 10 },
      { fromMin: hm(20), headwayMin: 12 },
    ],
  },
};

/** 운행일의 종착역 출발 시각 목록 (분) */
export function terminalDeparturesMin(dayType: DayType, model: Dj1ServiceModel = DJ1_SERVICE): number[] {
  const bands = model.bands[dayType];
  const out: number[] = [];
  let t = model.firstDepMin;
  while (t <= model.lastDepMin) {
    out.push(t);
    let hw = bands[0].headwayMin;
    for (const b of bands) if (t >= b.fromMin) hw = b.headwayMin;
    t += hw;
  }
  // 막차는 정해진 시각에 한 대 더 (간격 계산으로 빗나가도)
  if (out[out.length - 1] !== model.lastDepMin) out.push(model.lastDepMin);
  return out;
}

/** 이 시각 이전이면 전날 운행일로 본다 (막차가 자정을 넘겨 도착) */
const SERVICE_DAY_START_HOUR = 3;

function serviceDayStart(epochMs: number, daysBack: number): Date {
  const d = new Date(epochMs);
  if (d.getHours() < SERVICE_DAY_START_HOUR) d.setDate(d.getDate() - 1);
  d.setDate(d.getDate() - daysBack);
  d.setHours(0, 0, 0, 0);
  return d;
}

export interface ModelOptions {
  /** 몇 대까지 (기본 4) */
  count?: number;
  /** 추가 공휴일 'YYYY-MM-DD' (설·추석·대체공휴일 등) */
  holidays?: readonly string[];
  model?: Dj1ServiceModel;
}

/** 열차가 board 역을 떠나는 시각들 (epoch ms, now 이후, 오름차순) — 대전 1호선 모델 */
export function modelBoardTimes(board: Station, dir: Dj1Direction, now: number, opts: ModelOptions = {}): number[] {
  const count = opts.count ?? 4;
  const origin = dir === 'to-panam' ? DJ1_WEST_TERMINUS : DJ1_EAST_TERMINUS;
  // 종착역 출발 → board 역 도착 (주행 + 중간 정차). Departure.inSec 은 탑승역에 '오기까지'라 도착 시각을 쓴다.
  const offsetMs = rideSecBetween(origin, board) * 1000;
  const out = new Set<number>();
  // 어제(자정 넘긴 막차) · 오늘 · 내일(막차 뒤 다음 첫차) 운행일
  for (const back of [1, 0, -1]) {
    const day = serviceDayStart(now, back);
    const type = dayTypeOf(day, opts.holidays);
    for (const m of terminalDeparturesMin(type, opts.model)) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, m, 0, 0).getTime() + offsetMs;
      if (t >= now) out.add(t);
    }
  }
  return [...out].sort((a, b) => a - b).slice(0, count);
}

/** 시간표 모델로 만든 Departure (source: 'estimate') */
export function modelDepartures(segment: SubwaySegment, now: number, opts: ModelOptions = {}): Departure[] {
  if (segment.lineId !== DAEJEON_LINE1 || segment.board.order === segment.alight.order) return [];
  const dir = directionOf(segment.board, segment.alight);
  const line = destinationLabel(dir);
  return modelBoardTimes(segment.board, dir, now, opts).map((t) => ({
    line,
    inSec: Math.max(0, Math.round((t - now) / 1000)),
    source: 'estimate' as const,
  }));
}

/* ───────────────────── 5. TAGO 지하철정보 (data.go.kr) ───────────────────── */

/**
 * 국토교통부_(TAGO)_지하철정보 — https://www.data.go.kr/data/15098554/openapi.do
 *  - 같은 data.go.kr 일반 인증키를 쓰지만 이 데이터셋에 대해 따로 '활용신청' 해야 한다.
 *  - getKwrdFndSubwaySttnList(subwayStationName) → subwayStationId, subwayStationName, subwayRouteName
 *  - getSubwaySttnAcctoSchdulList(subwayStationId, dailyTypeCode 01평일/02토/03일·공휴일, upDownTypeCode U/D)
 *      → arrTime/depTime 'HHMMSS', endSubwayStationNm(행선), subwayRouteId …
 *  대전 1호선이 포함되는지는 작성 시 실제 호출로 확인하지 못했다 → 실패하거나 결과가 없으면 모델로 폴백.
 *  상행/하행 코드가 어느 쪽인지 노선마다 달라, 행선(endSubwayStationNm)으로 방향을 판정한다.
 */
const TAGO_SUBWAY_BASE = 'http://apis.data.go.kr/1613000/SubwayInfoService';

type Item = Record<string, unknown>;

export class SubwayApiError extends Error {}

function buildUrl(base: string, params: Record<string, string | number>): string {
  const qs = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${base}?${qs}`;
}

async function httpGet(url: string, timeoutMs = 10_000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) throw new SubwayApiError(`HTTP ${resp.status}: ${text.slice(0, 120)}`);
    return text;
  } catch (e) {
    if (e instanceof SubwayApiError) throw e;
    if ((e as Error)?.name === 'AbortError') throw new SubwayApiError('요청 시간 초과');
    throw new SubwayApiError(`네트워크 오류: ${(e as Error)?.message ?? e}`);
  } finally {
    clearTimeout(timer);
  }
}

const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

/** 'HHMMSS' 또는 'HHMM' → 운행일 0시 기준 초 (24시 넘는 값 허용) */
export function parseHhmmss(v: unknown): number | null {
  const t = s(v).replace(/[^0-9]/g, '');
  if (t.length !== 6 && t.length !== 4) return null;
  const h = Number(t.slice(0, 2));
  const m = Number(t.slice(2, 4));
  const sec = t.length === 6 ? Number(t.slice(4, 6)) : 0;
  if (m > 59 || sec > 59 || h > 29) return null;
  return h * 3600 + m * 60 + sec;
}

export const TAGO_DAILY_CODE: Record<DayType, string> = { weekday: '01', saturday: '02', holiday: '03' };

const stationIdCache = new Map<string, string | null>();
const scheduleCache = new Map<string, Item[]>();

/** 테스트용: 캐시 비우기 */
export function clearSubwayCaches(): void {
  stationIdCache.clear();
  scheduleCache.clear();
}

/** TAGO 지하철역 ID 찾기 (역명 + 노선명에 '대전' 포함). 없으면 null. 결과는 메모리 캐시 */
export async function tagoStationId(serviceKey: string, station: Station): Promise<string | null> {
  const cacheKey = `${station.lineId}:${station.name}`;
  if (stationIdCache.has(cacheKey)) return stationIdCache.get(cacheKey) ?? null;
  const url = buildUrl(`${TAGO_SUBWAY_BASE}/getKwrdFndSubwaySttnList`, {
    serviceKey,
    subwayStationName: station.name.replace(/역$/, '') || station.name,
    numOfRows: 50,
    pageNo: 1,
    _type: 'json',
  });
  const items = parseTagoResponse(await httpGet(url));
  const want = station.name.replace(/역$/, '');
  const hit = items.find(
    (it) => /대전/.test(s(it.subwayRouteName)) && s(it.subwayStationName).replace(/역$/, '') === want,
  );
  const id = hit ? s(hit.subwayStationId) || null : null;
  stationIdCache.set(cacheKey, id);
  return id;
}

async function tagoSchedule(serviceKey: string, stationId: string, daily: string, updown: 'U' | 'D', day: string): Promise<Item[]> {
  const cacheKey = `${stationId}:${daily}:${updown}:${day}`;
  const hit = scheduleCache.get(cacheKey);
  if (hit) return hit;
  const url = buildUrl(`${TAGO_SUBWAY_BASE}/getSubwaySttnAcctoSchdulList`, {
    serviceKey,
    subwayStationId: stationId,
    dailyTypeCode: daily,
    upDownTypeCode: updown,
    numOfRows: 500,
    pageNo: 1,
    _type: 'json',
  });
  const items = parseTagoResponse(await httpGet(url));
  scheduleCache.set(cacheKey, items);
  return items;
}

/**
 * TAGO 시간표 항목 → board 역 출발 시각(epoch ms). 행선이 원하는 방향의 종착역(또는 그 방향 역)인 것만.
 * 순수 함수 (테스트용으로 분리).
 */
export function tagoItemsToBoardTimes(items: Item[], segment: SubwaySegment, serviceDay: Date): number[] {
  const dir = directionOf(segment.board, segment.alight);
  const base = new Date(serviceDay.getFullYear(), serviceDay.getMonth(), serviceDay.getDate()).getTime();
  const out: number[] = [];
  for (const it of items) {
    const end = findStationByName(s(it.endSubwayStationNm), segment.lineId);
    if (!end) continue;
    // 행선역이 하차역 너머(또는 하차역)여야 하차역까지 간다
    const ok = dir === 'to-panam' ? end.order >= segment.alight.order : end.order <= segment.alight.order;
    if (!ok) continue;
    const sec = parseHhmmss(it.depTime) ?? parseHhmmss(it.arrTime);
    if (sec === null) continue;
    out.push(base + sec * 1000);
  }
  return out.sort((a, b) => a - b);
}

/** TAGO 시간표로 Departure (source: 'timetable'). 대전 1호선만. 실패 시 throw */
export async function tagoDepartures(
  serviceKey: string,
  segment: SubwaySegment,
  now: number,
  opts: ModelOptions = {},
): Promise<Departure[]> {
  const count = opts.count ?? 4;
  const key = normalizeServiceKey(serviceKey);
  if (!key) throw new SubwayApiError('서비스키 없음');
  const stationId = await tagoStationId(key, segment.board);
  if (!stationId) throw new SubwayApiError(`TAGO 에 ${segment.board.name} 역이 없음`);
  const dir = directionOf(segment.board, segment.alight);
  const times: number[] = [];
  for (const back of [1, 0]) {
    const day = serviceDayStart(now, back);
    const daily = TAGO_DAILY_CODE[dayTypeOf(day, opts.holidays)];
    for (const ud of ['U', 'D'] as const) {
      const items = await tagoSchedule(key, stationId, daily, ud, ymd(day));
      times.push(...tagoItemsToBoardTimes(items, segment, day));
    }
  }
  const next = [...new Set(times)].filter((t) => t >= now).sort((a, b) => a - b).slice(0, count);
  const line = destinationLabel(dir);
  return next.map((t) => ({ line, inSec: Math.round((t - now) / 1000), source: 'timetable' as const }));
}

/* ───────────────────── 6. 서울 실시간 (별도 키 필요, 부분 지원) ───────────────────── */

/**
 * 서울 열린데이터광장 지하철 실시간 도착정보 (OA-12764) — data.go.kr 키로는 안 되고
 * data.seoul.go.kr 에서 '실시간 지하철 인증키'를 따로 받아야 한다.
 *   GET http://swopenAPI.seoul.go.kr/api/subway/{KEY}/json/realtimeStationArrival/0/20/{역명}
 *   → realtimeArrivalList[]: subwayId(1002=2호선 …), updnLine(상행/하행/내선/외선), trainLineNm('성수행 - 시청방면'),
 *     barvlDt(도착까지 초, 0이면 미제공), arvlMsg2, arvlCd, bstatnNm(종착역), recptnDt
 * TODO(서울): 역 목록·순서가 없어 방향 판정은 호출자가 updnLine 으로 준다. 서울 역 목록을 넣으면 자동화.
 */
export const SEOUL_REALTIME_NEEDS_SEPARATE_KEY = true;
const SEOUL_REALTIME_BASE = 'http://swopenAPI.seoul.go.kr/api/subway';

/** 'seoul-2' → '1002', 'seoul-1' → '1001' … */
export function seoulSubwayId(lineId: string): string | null {
  const m = /^seoul-(\d)$/.exec(lineId);
  return m ? `100${m[1]}` : null;
}

export function parseSeoulRealtime(text: string, lineId: string, updnLine?: string): Departure[] {
  const data = JSON.parse(text);
  const status = data?.errorMessage?.code ?? data?.code;
  if (status && status !== 'INFO-000') {
    if (status === 'INFO-200') return [];
    throw new SubwayApiError(`서울 지하철 API 오류(${status}): ${data?.errorMessage?.message ?? data?.message ?? ''}`);
  }
  const want = seoulSubwayId(lineId);
  const list: Item[] = Array.isArray(data?.realtimeArrivalList) ? data.realtimeArrivalList : [];
  return list
    .filter((it) => (!want || s(it.subwayId) === want) && (!updnLine || s(it.updnLine) === updnLine))
    .map((it) => {
      const sec = Number(it.barvlDt);
      const dest = s(it.bstatnNm) || s(it.trainLineNm).split(/\s*-\s*/)[0].replace(/행$/, '');
      return { line: `${dest.replace(/행$/, '')}행`, inSec: Number.isFinite(sec) && sec > 0 ? sec : NaN, source: 'realtime' as const };
    })
    .filter((d) => Number.isFinite(d.inSec))
    .sort((a, b) => a.inSec - b.inSec);
}

export async function seoulRealtimeDepartures(
  seoulKey: string,
  segment: SubwaySegment,
  updnLine?: string,
): Promise<Departure[]> {
  if (!seoulKey.trim()) throw new SubwayApiError('서울 실시간 지하철 키 없음 (data.seoul.go.kr 에서 별도 발급)');
  const name = segment.board.name.replace(/역$/, '');
  const url = `${SEOUL_REALTIME_BASE}/${encodeURIComponent(seoulKey.trim())}/json/realtimeStationArrival/0/20/${encodeURIComponent(name)}`;
  return parseSeoulRealtime(await httpGet(url), segment.lineId, updnLine);
}

/* ───────────────────────────── 7. 진입점 ───────────────────────────── */

export interface SubwayFetchOptions extends ModelOptions {
  /** false 면 API 를 부르지 않고 모델만 (기본 true) */
  useApi?: boolean;
  /** 서울 실시간 키 (data.seoul.go.kr, data.go.kr 키와 다름) */
  seoulKey?: string;
  /** 서울: 'updnLine' 값 (상행/하행/내선/외선) */
  seoulUpdnLine?: string;
  /** API 실패 사유를 받고 싶을 때 (로그·진단용) */
  onApiError?: (e: Error) => void;
}

/**
 * 구간에서 탈 수 있는 다음 열차들.
 *  대전 1호선: TAGO 시간표('timetable') → 실패하면 운행간격 모델('estimate')
 *  서울: seoulKey 가 있으면 실시간('realtime'), 없으면 빈 배열
 */
export async function subwayDepartures(
  serviceKey: string,
  segment: SubwaySegment,
  now: number,
  opts: SubwayFetchOptions = {},
): Promise<Departure[]> {
  if (segment.board.order === segment.alight.order && segment.board.name === segment.alight.name) return [];
  if (segment.lineId === DAEJEON_LINE1) {
    // TAGO SubwayInfoService 는 2026-11 확인 결과 '서비스가 없거나 폐기됨'(코드 12) → 명시적으로 켤 때만 시도
    if (opts.useApi === true && serviceKey.trim()) {
      try {
        const deps = await tagoDepartures(serviceKey, segment, now, opts);
        if (deps.length) return deps;
      } catch (e) {
        opts.onApiError?.(e as Error);
      }
    }
    return modelDepartures(segment, now, opts);
  }
  if (segment.region === 'seoul' && opts.seoulKey && opts.useApi !== false) {
    try {
      return (await seoulRealtimeDepartures(opts.seoulKey, segment, opts.seoulUpdnLine)).slice(0, opts.count ?? 4);
    } catch (e) {
      opts.onApiError?.(e as Error);
    }
  }
  return [];
}

/** 학습 표본 중앙값 (3개 이상일 때만) */
function learnedMedian(stats: RideStats | undefined): number | null {
  const xs = (stats?.samples ?? []).map((x) => x.sec).filter((x) => Number.isFinite(x) && x > 0);
  if (xs.length < 3) return null;
  xs.sort((a, b) => a - b);
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid] : Math.round((xs[mid - 1] + xs[mid]) / 2);
}

/**
 * planner 에 넘길 구간 데이터. rideSec 은 행선(line)별 — 대전 1호선은 모든 열차 같은 값.
 * 근거: 학습 표본 3개 이상이면 'learned', 아니면 역간 모델 'estimate'.
 * (learn.ts 의 시간대별 학습값이 있으면 services 단계에서 덮어써도 된다.)
 */
export async function subwaySegmentData(
  serviceKey: string,
  segment: SubwaySegment,
  now: number,
  opts: SubwayFetchOptions = {},
): Promise<SegmentData> {
  const departures = await subwayDepartures(serviceKey, segment, now, opts);
  const learned = learnedMedian(segment.learned);
  const ride = learned ?? rideSecBetween(segment.board, segment.alight);
  const basis = learned !== null ? 'learned' : 'estimate';
  const rideSec: Record<string, number> = {};
  const rideBasis: NonNullable<SegmentData['rideBasis']> = {};
  const lines = new Set(departures.map((d) => d.line));
  if (segment.lineId === DAEJEON_LINE1 && segment.board.order !== segment.alight.order) {
    lines.add(destinationLabel(directionOf(segment.board, segment.alight)));
  }
  for (const l of lines) {
    rideSec[l] = ride;
    rideBasis[l] = basis;
  }
  return { departures, rideSec, rideBasis };
}
