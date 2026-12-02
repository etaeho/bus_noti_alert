/**
 * 연동 도우미용 자동 확인 — 버스 노선정보(TAGO) 활용신청 여부
 *  노선 정류소 목록을 한 번 불러 본다 (내 경로의 첫 버스 구간, 없으면 대전 명석고 정류장 311번). 하루 1번 캐시.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { routeStops } from '../core/busApi';
import { localDateKey } from '../core/modes';
import type { StopCandidate } from '../core/types';
import { getApiKey } from './storage';
import { getTrips } from './trips';

const K_BUS = 'busalert:busRouteApiStatus:v1';

export interface ApiCheckStatus {
  day: string;
  ok: boolean;
  message: string;
}

/** 명석고 정류장 (tools/api_probe.py 와 같은 기준) */
const SAMPLE_STOP: StopCandidate = { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고', stationId: 'DJB8001612' };
const SAMPLE_ROUTE = '311';

async function sample(): Promise<{ stop: StopCandidate; route: string }> {
  try {
    for (const t of await getTrips()) {
      for (const s of t.segments) {
        if (s.mode === 'bus' && s.board.stationId && s.routes.length && /^DJB|^[A-Z]{3}\d/.test(s.board.stationId)) {
          return { stop: s.board, route: s.routes[0] };
        }
      }
    }
  } catch {
    // 기본 정류장
  }
  return { stop: SAMPLE_STOP, route: SAMPLE_ROUTE };
}

export async function getBusRouteApiStatus(): Promise<ApiCheckStatus | null> {
  try {
    const raw = await AsyncStorage.getItem(K_BUS);
    return raw ? (JSON.parse(raw) as ApiCheckStatus) : null;
  } catch {
    return null;
  }
}

export async function checkBusRouteApi(force = false): Promise<ApiCheckStatus> {
  const today = localDateKey(Date.now());
  const old = await getBusRouteApiStatus();
  if (!force && old && old.day === today && old.ok) return old;
  const key = await getApiKey();
  let st: ApiCheckStatus;
  if (!key) st = { day: today, ok: false, message: '공공데이터 키가 없는 빌드예요' };
  else {
    const { stop, route } = await sample();
    try {
      const stops = await routeStops(key, stop, route);
      st = stops.length
        ? { day: today, ok: true, message: `사용 가능 · ${route}번 정류장 ${stops.length}곳 확인` }
        : { day: today, ok: false, message: '응답은 왔지만 노선 정류장을 찾지 못했어요' };
    } catch (e) {
      const m = (e as Error)?.message ?? '';
      st = {
        day: today,
        ok: false,
        message: /SERVICE_KEY|NOT_REGISTERED|인증|ACCESS DENIED|HTTP 40[13]|Forbidden|Unauthorized/i.test(m)
          ? "'TAGO 버스노선정보' 활용신청이 필요해요"
          : `확인 실패: ${m.slice(0, 50)}`,
      };
    }
  }
  try {
    await AsyncStorage.setItem(K_BUS, JSON.stringify(st));
  } catch {
    // 다음에 다시
  }
  return st;
}
