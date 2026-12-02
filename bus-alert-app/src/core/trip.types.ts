/**
 * 출퇴근 경로 안내 v2 — 공통 계약 (여러 작업자가 이 타입에 맞춰 구현한다)
 *
 * 목표: 출근길·퇴근길을 안내하고, 가능한 한 정확한 도착 시각을 알려 준다.
 *  - 경로 = 출발지 → [걷기] → 구간1(버스/지하철) → [환승 걷기] → 구간2 … → [걷기] → 도착지
 *  - 퇴근길은 회사뿐 아니라 운동·학원 등 여러 출발지가 있을 수 있다 → 출발지별 Trip 을 따로 두고,
 *    지금 위치에서 가장 가까운(또는 방금 벗어난) 출발지의 Trip 을 고른다.
 *  - 정확도: 실시간 도착정보 + 직접 잰 탑승 시간(학습) + 걷는 속도 보정 → 추정치는 항상 "추정"으로 표시.
 *
 * 이 파일은 타입과 작은 상수만 둔다. 계산은 core/trip.ts, 지하철은 core/subway.ts, 학습은 core/learn.ts.
 */
import type { Region, StopCandidate, TimeOfDay, Weekday } from './types';

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface Place extends LatLng {
  /** 예: 집, 회사, 헬스장, 영어학원 */
  name: string;
}

/** 지하철역 (노선별로 같은 역도 따로) */
export interface Station extends LatLng {
  /** 데이터 출처의 역 ID (없으면 노선+역명) */
  id: string;
  name: string;
  /** 예: 'daejeon-1' (대전 1호선), 'seoul-2' (서울 2호선) */
  lineId: string;
  /** 노선 안 순서 (0부터, 상행/하행 판단·소요시간 계산용) */
  order: number;
}

/** 직접 잰 탑승 시간 표본 (학습용) */
export interface RideSample {
  /** 탑승~하차 초 */
  sec: number;
  /** 잰 시각 epoch ms (시간대별 차이를 학습) */
  at: number;
  /** 지나는 정거장 수 (알면) */
  stops?: number;
}

export interface RideStats {
  /** 최근 표본 (오래된 것부터 버려 최대 40개) */
  samples: RideSample[];
}

/**
 * 노선 경유 정류소 목록으로 계산한 탑승~하차 구간 (v2.1, 서비스가 노선마다 한 번 계산해 저장)
 *  - stops: 지나는 정거장 수, roadM: 정류장 좌표를 이은 도로 거리 근사 (m, 모르면 0)
 *  - reverse: 이 정류장에서 이 노선은 반대 방향으로 감 (하차 정류장이 탑승 정류장보다 앞) → 타지 않음
 */
export interface BusLeg {
  stops: number;
  roadM: number;
  reverse?: boolean;
}

export interface BusSegment {
  mode: 'bus';
  board: StopCandidate;
  alight: StopCandidate;
  /** 탈 노선 (비우면 두 정류장을 모두 지나는 노선 전부) */
  routes: string[];
  /** 노선번호 → 학습한 탑승 시간 */
  learned?: Record<string, RideStats>;
  /** 노선번호 → 노선 정류소 목록으로 계산한 구간 (v2.1) */
  legs?: Record<string, BusLeg>;
}

export interface SubwaySegment {
  mode: 'subway';
  region: Region;
  lineId: string;
  board: Station;
  alight: Station;
  learned?: RideStats;
}

export type TransitSegment = BusSegment | SubwaySegment;

export type TripKind = 'work' | 'home' | 'other';

export interface Trip {
  id: string;
  kind: TripKind;
  /** 예: 출근길, 퇴근길(회사), 퇴근길(헬스장) */
  label: string;
  enabled: boolean;
  origin: Place;
  destination: Place;
  /** 순서대로 탄다. 사이 걷기(환승)는 앞 구간 하차 위치 → 다음 구간 탑승 위치로 자동 계산 */
  segments: TransitSegment[];
  /** 걷는 속도 km/h — 사용자가 고르거나 learn.ts 가 실제 걸음으로 보정 */
  walkSpeedKmh: number;
  /** 차로 가는 것과 비교 */
  hasCar: boolean;
  /** 출발지를 벗어날 때 자동 안내 시간대 · 요일 */
  windowStart: TimeOfDay;
  windowEnd: TimeOfDay;
  days: Weekday[];
  /** 출발지 반경 m (벗어나면 출발로 봄) */
  originRadiusM: number;
  createdAt: number;

  // ── 이동 방식 (v2.1) ──
  /** 도착 목표 시각 (예: 출근 09:00). 대중교통으로 늦을 것 같으면 차/역까지 차를 먼저 제안 */
  targetArrive?: TimeOfDay;
  /** 차로 가는 요일 (예: 매주 수요일 당직) */
  carWeekdays?: Weekday[];
  /** 차로 가는 날짜 'YYYY-MM-DD' (앱에서 직접 표시) */
  carDates?: string[];
  /** 캘린더(카카오 톡캘린더 / 휴대폰 캘린더) 일정 제목에 이 단어가 있으면 차로 가는 날 (기본 ['당직']) */
  carKeywords?: string[];
  /** '역까지 차' 할 때 차로 갈 구간 번호 (이 구간의 탑승지까지 차, 앞 구간은 건너뜀). 없으면 첫 지하철 구간 */
  parkRideSegment?: number;

  // ── 출발 알림 (예전 시간대 버스 알림을 대신함) ──
  /** 시간대 안에 출발지에 있으면 "지금 출발하세요" 알림 (없으면 켬) */
  departAlert?: boolean;
  /** 출발해야 하는 시각 몇 분 전에 알릴지 (없으면 3) */
  departLeadMin?: number;
}

/** 그날의 이동 방식 */
export type TravelMode = 'transit' | 'car' | 'park-ride';

/** 오늘 이동 방식을 정한 근거 (표시용) */
export interface ModeDecision {
  mode: TravelMode;
  reason: 'default' | 'manual' | 'car-weekday' | 'car-date' | 'calendar' | 'detected-driving' | 'late';
  /** 예: '캘린더: 당직', '수요일은 차로', '대중교통으로는 7분 늦음' */
  note?: string;
}

/** 한 구간에서 탈 수 있는 차편 (버스 실시간 도착 / 지하철 실시간 또는 시간표) */
export interface Departure {
  /** 노선 번호 또는 지하철 행선 (예: '311', '판암행') */
  line: string;
  /** 지금부터 탑승 위치에 오기까지 초 */
  inSec: number;
  /** 몇 정거장 전 (버스, 알면) */
  prevStops?: number;
  /** 버스 노선 종류 (색상용) */
  routeType?: string;
  source: 'realtime' | 'timetable' | 'estimate';
}

/** 구간 하나에 대해 지금 모은 데이터 (서비스가 채워서 planner 에 넘김) */
export interface SegmentData {
  departures: Departure[];
  /** 차편(line)별 탑승~하차 시간 초 — 실시간으로 잰 값이 있으면 그것, 없으면 학습값/추정 */
  rideSec: Record<string, number>;
  /** rideSec 의 근거 (표시용) */
  rideBasis?: Record<string, 'measured' | 'learned' | 'timetable' | 'estimate'>;
}

/** 'drive': 차로 이동 (v2.1 — 차 / 역까지 차) */
export type StepKind = 'walk' | 'wait' | 'ride' | 'drive';

export interface PlanStep {
  kind: StepKind;
  /** 예: '정류장까지 걷기', '311번 기다리기', '311번 타고 12정거장' */
  title: string;
  startAt: number;
  endAt: number;
  /** ride/wait 일 때 */
  segmentIndex?: number;
  line?: string;
  mode?: 'bus' | 'subway';
}

export type CatchState = 'ok' | 'hurry' | 'miss';

export interface TripOption {
  /** 구간별로 고른 차편 */
  lines: string[];
  steps: PlanStep[];
  /** 첫 차편을 타려면 늦어도 출발해야 하는 시각 */
  leaveBy: number;
  /** 첫 탑승지에서 기다리는 여유 초 (음수면 늦음) */
  slackSec: number;
  state: CatchState;
  arriveAt: number;
  /** 도착 시각 오차 범위 추정 (± 초) — 추정이 많을수록 큼 */
  uncertaintySec: number;
}

export interface TripPlan {
  at: number;
  tripId: string;
  options: TripOption[];
  best: TripOption | null;
  car: { sec: number; arriveAt: number } | null;
  recommend: 'transit' | 'car' | 'none';
  headline: string;
  detail: string;
  /** 지난 도착 기록으로 도착 시각에 더한 보정 (초, core/accuracy.ts). 없으면 보정 안 함 */
  arriveBiasSec?: number;
}

/** 시간대 묶음 (학습 시 같은 묶음끼리 비교) */
export function timeBucket(epochMs: number): 'am-peak' | 'pm-peak' | 'day' | 'night' {
  const d = new Date(epochMs);
  const h = d.getHours() + d.getMinutes() / 60;
  if (h >= 6.5 && h < 9.5) return 'am-peak';
  if (h >= 17 && h < 20) return 'pm-peak';
  if (h >= 9.5 && h < 17) return 'day';
  return 'night';
}
