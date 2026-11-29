/**
 * 앱 전역 도메인 타입.
 * 원본 bus_notifier.py 의 WatchTarget / UnifiedArrival 을 그대로 옮기고,
 * 모바일 앱용 알림 스케줄(시간대·요일·반복) 설정을 추가했다.
 */

/** 지원 권역. daejeon 등 TAGO 도시는 tago 계열로 처리된다. */
export type Region =
  | 'daejeon'
  | 'sejong'
  | 'daegu'
  | 'incheon'
  | 'gwangju'
  | 'ulsan'
  | 'seongnam'
  | 'gyeonggi'
  | 'seoul';

export const REGION_LABELS: Record<Region, string> = {
  daejeon: '대전',
  sejong: '세종',
  daegu: '대구',
  incheon: '인천',
  gwangju: '광주',
  ulsan: '울산',
  seongnam: '성남',
  gyeonggi: '경기',
  seoul: '서울',
};

/** 원본 TAGO_CITY_CODES */
export const TAGO_CITY_CODES: Partial<Record<Region, string>> = {
  daejeon: '25',
  sejong: '12',
  daegu: '22',
  incheon: '23',
  gwangju: '24',
  ulsan: '26',
};

/** 시:분 (0~23, 0~59) */
export interface TimeOfDay {
  hour: number;
  minute: number;
}

/** 0=일 1=월 ... 6=토 (JS Date.getDay 와 동일) */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export const WEEKDAY_LABELS = ['일', '월', '화', '수', '목', '금', '토'] as const;

/** 하차(내리는 곳) 알림 설정: 내릴 정류장의 도착정보로 내 버스가 몇 정거장 전인지 추적 */
export interface RideAlert {
  active: boolean;
  region: Region;
  cityCode: string;
  stopNo: string;
  stationId: string;
  stopName: string;
  /** 타고 있는 버스 노선 */
  routeNo: string;
  /** N정거장 전 알림 (예: [3, 2, 1]) */
  stopAlerts: number[];
  /** 도착 직전 "지금 내리세요" 알림 */
  arriveAlert: boolean;
  pollIntervalSec: number;
  startedAt: number;
}

/** 원본 UnifiedArrival */
export interface UnifiedArrival {
  regionLabel: string;
  stopName: string;
  stopNo: string;
  routeNo: string;
  arrSec: number;
  prevStationCnt: string;
  vehicleType: string;
  vehicleIdOrPlate: string;
  extraInfo: string;
  /** 노선 종류 (간선·지선·광역·마을·좌석·급행·순환·공항 등) */
  routeType?: string;
  /** 이 버스가 가는 방면 (예: "한국폴리텍대학 방면") */
  direction?: string;
}

/** 정류장 조회 결과 */
export interface StopInfo {
  stopNo: string;
  stopName: string;
  stationId: string;
  latitude?: number;
  longitude?: number;
}

export interface RideRuntimeState {
  lastPolledAt: number;
  /** 추적 중인 차량번호 (제공되는 지역만) */
  trackedPlate: string;
  /** 처음 추적할 때 앞에서부터 몇 대를 건너뛸지 ("다음 버스로 바꾸기") */
  skipBuses: number;
  notifiedStages: number[];
  arrivedNotified: boolean;
  lastCnt: number | null;
  lastArrSec: number | null;
  lastError: string;
}

/** 정류장 검색/지도 선택 결과 */
export interface StopCandidate {
  region: Region;
  cityCode: string;
  /** 정류장 표지판 번호 (ARS / mobileNo / nodeNo). 없을 수 있음 */
  stopNo: string;
  stopName: string;
  /** 내부 정류소 ID (TAGO nodeId / GBIS stationId / 서울 stId) */
  stationId: string;
  latitude?: number;
  longitude?: number;
  distanceM?: number;
}

/** 정류장의 진행 방향 정보 */
export interface StopDirection {
  /** 예: "대전역 방면" */
  label: string;
  /** 다음 정류장 (지도에 화살표 표시용) */
  nextStopName?: string;
  nextLatitude?: number;
  nextLongitude?: number;
  /** 이 정류장을 지나는 노선 번호 */
  routes: string[];
  /** 방면을 못 구했을 때 이유 (예: API 활용신청 필요) */
  note?: string;
  /** 방면이 위치로 추정한 값인지 */
  estimated?: boolean;
  /** 노선별 방면 (노선번호 → "○○ 방면") */
  routeDirections?: Record<string, string>;
  /** 노선별 기점 ↔ 종점 (방면을 모를 때 표시) */
  routeEnds?: Record<string, string>;
}
