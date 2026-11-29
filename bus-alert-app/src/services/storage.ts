/**
 * 영속 저장소. UI 와 백그라운드 태스크가 같은 데이터를 공유하므로
 * 메모리 캐시 없이 항상 AsyncStorage 를 직접 읽고 쓴다.
 * 비밀값(API 키, 텔레그램 토큰)은 SecureStore 에 보관한다.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import type { CommuteProfile, RouteLeg } from '../core/commute';
import { emptyAlarmState, emptyRideState } from '../core/decide';
import {
  DEFAULT_SETTINGS,
  type AlarmRuntimeState,
  type AppSettings,
  type BusAlarm,
  type RideAlert,
  type RideRuntimeState,
  type StopCandidate,
} from '../core/types';

const K = {
  alarms: 'busalert:alarms:v1',
  alarmState: 'busalert:alarmState:v1',
  ride: 'busalert:ride:v1',
  rideState: 'busalert:rideState:v1',
  settings: 'busalert:settings:v1',
  serviceMode: 'busalert:serviceMode:v1',
  lock: 'busalert:lock:v1',
  log: 'busalert:log:v1',
};

const SECURE_OPTS: SecureStore.SecureStoreOptions = {
  // 화면 잠금 상태의 백그라운드 태스크에서도 읽을 수 있어야 함
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
};
const SECRET_API_KEY = 'busalert_data_go_kr_key';
const SECRET_TELEGRAM = 'busalert_telegram_token';

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  await AsyncStorage.setItem(key, JSON.stringify(value));
}

// ── 알림 목록 ──
export async function getAlarms(): Promise<BusAlarm[]> {
  return readJson<BusAlarm[]>(K.alarms, []);
}
export async function saveAlarms(alarms: BusAlarm[]): Promise<void> {
  await writeJson(K.alarms, alarms);
}
export async function upsertAlarm(alarm: BusAlarm): Promise<void> {
  const list = await getAlarms();
  const idx = list.findIndex((a) => a.id === alarm.id);
  if (idx >= 0) list[idx] = alarm;
  else list.push(alarm);
  await saveAlarms(list);
  // 설정이 바뀌면 진행 중 회차 상태 초기화
  await setAlarmState(alarm.id, emptyAlarmState());
}
export async function deleteAlarm(id: string): Promise<void> {
  await saveAlarms((await getAlarms()).filter((a) => a.id !== id));
  const states = await getAllAlarmStates();
  delete states[id];
  await writeJson(K.alarmState, states);
}

// ── 알림 런타임 상태 ──
export async function getAllAlarmStates(): Promise<Record<string, AlarmRuntimeState>> {
  return readJson<Record<string, AlarmRuntimeState>>(K.alarmState, {});
}
export async function setAlarmState(id: string, state: AlarmRuntimeState): Promise<void> {
  const all = await getAllAlarmStates();
  all[id] = state;
  await writeJson(K.alarmState, all);
}
export async function saveAllAlarmStates(states: Record<string, AlarmRuntimeState>): Promise<void> {
  await writeJson(K.alarmState, states);
}

// ── 하차 알림 ──
export async function getRide(): Promise<RideAlert | null> {
  const r = await readJson<RideAlert | null>(K.ride, null);
  // 이전 버전(GPS 거리 방식) 데이터는 무시
  if (!r || !Array.isArray(r.stopAlerts) || typeof r.routeNo !== 'string') return null;
  return r;
}
export async function saveRide(ride: RideAlert | null): Promise<void> {
  if (ride) await writeJson(K.ride, ride);
  else await AsyncStorage.removeItem(K.ride);
  await writeJson(K.rideState, emptyRideState());
}
export async function getRideState(): Promise<RideRuntimeState> {
  return { ...emptyRideState(), ...(await readJson<Partial<RideRuntimeState>>(K.rideState, {})) };
}
export async function saveRideState(s: RideRuntimeState): Promise<void> {
  await writeJson(K.rideState, s);
}

// ── 설정 ──
export async function getSettings(): Promise<AppSettings> {
  return { ...DEFAULT_SETTINGS, ...(await readJson<Partial<AppSettings>>(K.settings, {})) };
}
export async function saveSettings(s: AppSettings): Promise<void> {
  await writeJson(K.settings, s);
}

export async function getApiKey(): Promise<string> {
  try {
    return (await SecureStore.getItemAsync(SECRET_API_KEY, SECURE_OPTS)) ?? '';
  } catch {
    return '';
  }
}
export async function setApiKey(v: string): Promise<void> {
  if (v.trim()) await SecureStore.setItemAsync(SECRET_API_KEY, v.trim(), SECURE_OPTS);
  else await SecureStore.deleteItemAsync(SECRET_API_KEY, SECURE_OPTS);
}
export async function getTelegramToken(): Promise<string> {
  try {
    return (await SecureStore.getItemAsync(SECRET_TELEGRAM, SECURE_OPTS)) ?? '';
  } catch {
    return '';
  }
}
export async function setTelegramToken(v: string): Promise<void> {
  if (v.trim()) await SecureStore.setItemAsync(SECRET_TELEGRAM, v.trim(), SECURE_OPTS);
  else await SecureStore.deleteItemAsync(SECRET_TELEGRAM, SECURE_OPTS);
}

// ── 감시 서비스 모드 ──
export async function getServiceMode(): Promise<string> {
  return (await AsyncStorage.getItem(K.serviceMode)) ?? 'off';
}
export async function setServiceMode(mode: string): Promise<void> {
  await AsyncStorage.setItem(K.serviceMode, mode);
}

// ── 중복 실행 방지 락 (위치 태스크 / 백그라운드 태스크 / 포그라운드 타이머가 동시에 돌 수 있음) ──
export async function tryAcquireLock(ttlMs: number): Promise<boolean> {
  const now = Date.now();
  const until = Number((await AsyncStorage.getItem(K.lock)) ?? 0);
  if (until > now) return false;
  await AsyncStorage.setItem(K.lock, String(now + ttlMs));
  return true;
}
export async function releaseLock(): Promise<void> {
  await AsyncStorage.removeItem(K.lock);
}

// ── 활동 로그 (설정 화면에서 확인) ──
export interface LogEntry {
  at: number;
  msg: string;
}
export async function appendLog(msg: string): Promise<void> {
  const list = await readJson<LogEntry[]>(K.log, []);
  list.unshift({ at: Date.now(), msg });
  await writeJson(K.log, list.slice(0, 80));
}
export async function getLogs(): Promise<LogEntry[]> {
  return readJson<LogEntry[]>(K.log, []);
}
export async function clearLogs(): Promise<void> {
  await AsyncStorage.removeItem(K.log);
}

// ── 알림 기록 (최근 알림 화면) ──
export type HistoryKind = 'arrival' | 'stage' | 'ride' | 'start' | 'test' | 'commute';
export interface HistoryEntry {
  id: string;
  at: number;
  kind: HistoryKind;
  title: string;
  body: string;
}
const HISTORY_KEY = 'busalert:history:v1';
const HISTORY_SEEN_KEY = 'busalert:historySeen:v1';

export async function appendHistory(e: Omit<HistoryEntry, 'id' | 'at'>): Promise<void> {
  const list = await readJson<HistoryEntry[]>(HISTORY_KEY, []);
  const at = Date.now();
  list.unshift({ ...e, at, id: `${at.toString(36)}${Math.random().toString(36).slice(2, 6)}` });
  await writeJson(HISTORY_KEY, list.slice(0, 300));
}
export async function getHistory(): Promise<HistoryEntry[]> {
  return readJson<HistoryEntry[]>(HISTORY_KEY, []);
}
export async function clearHistory(): Promise<void> {
  await AsyncStorage.removeItem(HISTORY_KEY);
}
export async function getHistorySeenAt(): Promise<number> {
  return Number((await AsyncStorage.getItem(HISTORY_SEEN_KEY)) ?? 0);
}
export async function markHistorySeen(): Promise<void> {
  await AsyncStorage.setItem(HISTORY_SEEN_KEY, String(Date.now()));
}

// ── 즐겨찾기 정류장 ──
export interface FavoriteStop {
  key: string;
  stop: StopCandidate;
  /** 예: "대전역 방면" */
  directionLabel: string;
  /** 사용자가 붙인 이름 (예: "출근 정류장") */
  nickname?: string;
  addedAt: number;
}
const FAVORITES_KEY = 'busalert:favorites:v1';

export function stopKeyOf(s: Pick<StopCandidate, 'region' | 'stationId' | 'stopNo'>): string {
  return `${s.region}:${s.stationId || s.stopNo}`;
}
export async function getFavorites(): Promise<FavoriteStop[]> {
  return readJson<FavoriteStop[]>(FAVORITES_KEY, []);
}
export async function isFavorite(key: string): Promise<boolean> {
  return (await getFavorites()).some((f) => f.key === key);
}
export async function addFavorite(stop: StopCandidate, directionLabel: string, nickname = ''): Promise<void> {
  const list = await getFavorites();
  const key = stopKeyOf(stop);
  const existing = list.find((f) => f.key === key);
  if (existing) {
    existing.nickname = nickname.trim() || existing.nickname;
    if (directionLabel) existing.directionLabel = directionLabel;
  } else {
    list.push({ key, stop, directionLabel, nickname: nickname.trim(), addedAt: Date.now() });
  }
  await writeJson(FAVORITES_KEY, list);
}
export async function renameFavorite(key: string, nickname: string): Promise<void> {
  const list = await getFavorites();
  const f = list.find((x) => x.key === key);
  if (f) f.nickname = nickname.trim();
  await writeJson(FAVORITES_KEY, list);
}
export async function removeFavorite(key: string): Promise<void> {
  await writeJson(FAVORITES_KEY, (await getFavorites()).filter((f) => f.key !== key));
}
export async function moveFavorite(key: string, delta: -1 | 1): Promise<void> {
  const list = await getFavorites();
  const i = list.findIndex((f) => f.key === key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  await writeJson(FAVORITES_KEY, list);
}

// ── 최근 본 정류장 ──
const RECENT_STOPS_KEY = 'busalert:recentStops:v1';
export async function getRecentStops(): Promise<FavoriteStop[]> {
  return readJson<FavoriteStop[]>(RECENT_STOPS_KEY, []);
}
export async function addRecentStop(stop: StopCandidate, directionLabel: string): Promise<void> {
  const key = stopKeyOf(stop);
  const list = (await getRecentStops()).filter((f) => f.key !== key);
  list.unshift({ key, stop, directionLabel, addedAt: Date.now() });
  await writeJson(RECENT_STOPS_KEY, list.slice(0, 8));
}

/** 즐겨찾기/최근 본 정류장의 방면 문구 갱신 (예전에 저장된 추정값 교체) */
export async function updateSavedDirection(key: string, directionLabel: string): Promise<void> {
  const favs = await getFavorites();
  let changed = false;
  for (const f of favs) {
    if (f.key === key && f.directionLabel !== directionLabel) {
      f.directionLabel = directionLabel;
      changed = true;
    }
  }
  if (changed) await writeJson(FAVORITES_KEY, favs);
  const recent = await getRecentStops();
  let changedR = false;
  for (const r of recent) {
    if (r.key === key && r.directionLabel !== directionLabel) {
      r.directionLabel = directionLabel;
      changedR = true;
    }
  }
  if (changedR) await writeJson(RECENT_STOPS_KEY, recent);
}

/** 예전 버전이 저장한 위치 추정 방면인지 */
export function isStaleDirection(label: string): boolean {
  return !label || /위치로 추정|방향 \(추정\)/.test(label);
}

// ── 출퇴근 (집 → 정류장 → 직장) ──
const COMMUTES_KEY = 'busalert:commutes:v1';
const COMMUTE_NOTIFIED_KEY = 'busalert:commuteNotified:v1';

export async function getCommutes(): Promise<CommuteProfile[]> {
  return readJson<CommuteProfile[]>(COMMUTES_KEY, []);
}
export async function upsertCommute(c: CommuteProfile): Promise<void> {
  const list = await getCommutes();
  const i = list.findIndex((x) => x.id === c.id);
  if (i >= 0) list[i] = c;
  else list.push(c);
  await writeJson(COMMUTES_KEY, list);
}
export async function deleteCommute(id: string): Promise<void> {
  await writeJson(COMMUTES_KEY, (await getCommutes()).filter((c) => c.id !== id));
}
/** 두 정류장 도착정보로 잰 구간을 저장 (다음 계산·차 시간 추정에 사용) */
export async function saveCommuteLegs(id: string, measured: Record<string, RouteLeg>): Promise<void> {
  if (!Object.keys(measured).length) return;
  const list = await getCommutes();
  const c = list.find((x) => x.id === id);
  if (!c) return;
  c.legs = { ...(c.legs ?? {}), ...measured };
  await writeJson(COMMUTES_KEY, list);
}
/** 오늘 "집을 나섰다" 판단 알림을 이미 보냈는지 (출퇴근별 하루 1번) */
export async function wasCommuteNotified(id: string, day: string): Promise<boolean> {
  const m = await readJson<Record<string, string>>(COMMUTE_NOTIFIED_KEY, {});
  return m[id] === day;
}
export async function markCommuteNotified(id: string, day: string): Promise<void> {
  const m = await readJson<Record<string, string>>(COMMUTE_NOTIFIED_KEY, {});
  m[id] = day;
  await writeJson(COMMUTE_NOTIFIED_KEY, m);
}
