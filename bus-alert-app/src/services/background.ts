/**
 * 백그라운드 실행 구성
 *
 * 1) 위치 업데이트 태스크 (주 엔진)
 *    - Android: 포그라운드 서비스(상시 알림)로 앱이 꺼져도 깨어남
 *    - iOS: 백그라운드 위치 모드로 실행 유지
 *    모드: 'ride'(하차 알림 진행 중, 15초 · 우선) > 'trip'(출발 알림 경로의 서비스 구간 안, 30초) > 'off'
 *    위치가 들어올 때마다 감시 틱(하차 알림 · 출발 알림)을 실행한다. 위치는 "출발지에 있는지" 판단에만 쓰고 저장하지 않는다
 *    (출발지를 벗어난 뒤 걷는 속도 보정용 기록은 탑승지 도착 · 20분 뒤 지움).
 *
 *    ── 상시 알림이 보이는 때 (C2) ──
 *    · "🚏 하차 알림 진행 중": 하차 알림이 켜져 있는 동안 (예전과 같음)
 *    · "🚶 출퇴근 안내 중": 출발 알림을 켠 경로의 서비스 구간 [시간대 시작 15분 전, 시간대 끝) 안에서,
 *      그 구간에 앱이 한 번이라도 화면에 떴을 때만 (앱을 열었거나, 15분 전 "안내를 켤까요?" 알림을 눌렀을 때).
 *      30분 이하로 붙은 시간대는 한 구간으로 합친다 (core/serviceSchedule.ts). 구간이 끝나면 다음 위치 틱에서 스스로 끈다.
 *    · 그 밖의 시간에는 상시 알림이 없다.
 *    왜 자동으로 못 켜나: Android 12+ 는 백그라운드에서 포그라운드 서비스 시작을 막고(예외: 정확한 알람 수신 ·
 *    지오펜스 이벤트 · 알림 탭 · 배터리 최적화 제외 등), expo-location 은 그 예외와 상관없이 앱 화면이 떠 있지 않으면
 *    startLocationUpdatesAsync(foregroundService) 를 거부한다 (AppForegroundedSingleton 검사). 그래서 시간대 직전
 *    정확한 시각 예약 알림(serviceArm.ts) 을 눌러 앱을 여는 것으로 다시 켠다.
 *    서비스 없이도 되는 것: 출발지 지오펜스 이탈 안내(경로 안내), 백그라운드 태스크(15분~, OS 가 늦출 수 있음) 의
 *    출발 알림 판단 (시간대 안이면 현재 위치를 직접 구해서 판단 — 시각 정확도는 떨어짐).
 * 2) BackgroundTask (최소 15분): 위치 서비스가 없거나 OS 에 의해 중단됐을 때의 보조 수단 + "안내 켜기" 예약 7일치 유지
 *
 * 이 파일은 앱 진입점(index.ts)에서 가장 먼저 import 되어야 한다 (TaskManager.defineTask 는 전역 스코프 필수).
 */
import * as BackgroundTask from 'expo-background-task';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';

import { departAlertOn } from '../core/depart';
import { serviceWantedAt } from '../core/serviceSchedule';
import { COMMUTE_GEOFENCE_TASK, handleCommuteExit } from './commute';
import { runMonitorTick } from './monitor';
import { syncServiceArms } from './serviceArm';
import { getRide, getServiceMode, logError, setServiceMode, getServiceStyle } from './storage';
import { handleJourneyArrival, noteJourneyPositions } from './journeyTrack';
import { DEST_REGION_PREFIX } from './journeys';
import { TRIP_GEOFENCE_TASK, getTrips, handleTripExit, noteTripWalkPositions } from './trips';

export const LOCATION_TASK = 'bus-alert-location-task';
export const BG_TASK = 'bus-alert-background-task';

/** 'watch' 는 예전 시간대 버스 알림 모드 (저장값에 남아 있을 수 있음 → 다음 ensureMonitoring 에서 바뀜) */
type ServiceMode = 'off' | 'trip' | 'ride';

TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    await logError('위치 태스크', error);
    return;
  }
  // 출발지를 벗어난 뒤 첫 탑승지까지 걷는 속도 보정용 (기록 중인 경로가 없으면 바로 끝남)
  const locs = (data as { locations?: Location.LocationObject[] } | undefined)?.locations ?? [];
  const points = locs.map((l) => ({ latitude: l.coords.latitude, longitude: l.coords.longitude, at: l.timestamp, accuracy: l.coords.accuracy }));
  if (points.length) await noteTripWalkPositions(points).catch(() => {});
  // 진행 중인 출발 기록: 도착지 반경 도착 감지 · 내 버스 추적용 최근 위치
  if (points.length) await noteJourneyPositions(points).catch(() => {});
  const here = points.reduce<(typeof points)[number] | null>((a, p) => (!a || p.at > a.at ? p : a), null);
  await runMonitorTick({ source: 'location', here });
  await ensureMonitoring({ allowStart: false });
});

TaskManager.defineTask(BG_TASK, async () => {
  try {
    await runMonitorTick({ source: 'background' });
    await ensureMonitoring({ allowStart: false });
    await syncServiceArms();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (e) {
    await logError('백그라운드 태스크', e);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

// v1: 집 반경을 벗어나면 출근길 판단 알림 — 더 이상 등록하지 않음 (예전에 등록된 지오펜스 이벤트가 와도 안전하게 정의만 유지)
TaskManager.defineTask(COMMUTE_GEOFENCE_TASK, async ({ data, error }) => {
  if (error || !data) return;
  const { eventType, region } = data as { eventType: Location.GeofencingEventType; region: Location.LocationRegion };
  if (eventType === Location.GeofencingEventType.Exit && region?.identifier) {
    await handleCommuteExit(region.identifier);
  }
});

// v2: 경로별 출발지(집·회사·헬스장·학원 …) 반경을 벗어나면 그 경로 안내 알림
TaskManager.defineTask(TRIP_GEOFENCE_TASK, async ({ data, error }) => {
  if (error) await logError('지오펜스 태스크', error);
  if (error || !data) return;
  const { eventType, region } = data as { eventType: Location.GeofencingEventType; region: Location.LocationRegion };
  const id = region?.identifier;
  if (!id) return;
  if (id.startsWith(DEST_REGION_PREFIX)) {
    // 도착지 반경 진입 → 도착 정확도 기록
    if (eventType === Location.GeofencingEventType.Enter) await handleJourneyArrival(id.slice(DEST_REGION_PREFIX.length), Date.now(), 'geofence').catch((e) => logError('도착 기록', e));
    return;
  }
  if (eventType === Location.GeofencingEventType.Exit) {
    await handleTripExit(id).catch((e) => logError('출발지 이탈 안내', e));
  }
});

/** ride > trip (출발 알림 경로의 서비스 구간 [시간대 시작 15분 전, 끝) 안) > off */
async function desiredMode(): Promise<ServiceMode> {
  const ride = await getRide();
  if (ride?.active) return 'ride';
  const trips = await getTrips().catch(() => []);
  // 기본('always'): 출발 알림이 켜진 경로가 있으면 계속 켜 둔다 (안드로이드는 백그라운드에서 다시 켤 수 없어 확실하게)
  if ((await getServiceStyle()) === 'always') {
    return trips.some((t) => t.enabled && departAlertOn(t)) ? 'trip' : 'off';
  }
  // 'window': 구간 밖에서는 끈다 — 다음 구간 직전에 "안내 켜기" 예약 알림(serviceArm.ts) 으로 다시 켠다
  return serviceWantedAt(trips, Date.now()) ? 'trip' : 'off';
}

function locationOptions(mode: Exclude<ServiceMode, 'off'>): Location.LocationTaskOptions {
  const ride = mode === 'ride';
  return {
    accuracy: Location.Accuracy.Balanced,
    timeInterval: ride ? 15_000 : 30_000,
    distanceInterval: 0,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: ride ? Location.ActivityType.AutomotiveNavigation : Location.ActivityType.Other,
    foregroundService: {
      notificationTitle: ride ? '🚏 하차 알림 진행 중' : '🚶 출퇴근 안내 중',
      notificationBody: ride ? '내 버스가 내릴 정류장에 가까워지면 알려드립니다.' : '출발할 때를 알려 드려요',
      notificationColor: '#1E6FD9',
      killServiceOnDestroy: false,
    },
  };
}

export interface MonitoringStatus {
  mode: ServiceMode;
  running: boolean;
  notice?: string;
}

/**
 * 현재 설정(출발 알림 경로/하차)에 맞게 백그라운드 서비스를 켜고/끄고/재구성한다.
 * Android 는 백그라운드에서 포그라운드 서비스를 새로 시작할 수 없으므로
 * 백그라운드 호출(allowStart=false)에서는 "끄기"만 수행한다.
 */
export async function ensureMonitoring({ allowStart }: { allowStart: boolean }): Promise<MonitoringStatus> {
  const mode = await desiredMode();
  let started = false;
  try {
    started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
  } catch {
    started = false;
  }
  const currentMode = (await getServiceMode()) as ServiceMode;

  if (mode === 'off') {
    if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK).catch(() => {});
    await setServiceMode('off');
    return { mode, running: false };
  }

  if (started && currentMode === mode) return { mode, running: true };
  if (!allowStart) {
    // 백그라운드에서는 서비스를 새로 시작할 수 없음 → 하차 → 출퇴근 모드 변경은 다음에 앱이 열릴 때 적용
    return { mode, running: started };
  }

  const fg = await Location.getForegroundPermissionsAsync();
  const bg = await Location.getBackgroundPermissionsAsync();
  if (!fg.granted || !bg.granted) {
    return {
      mode,
      running: false,
      notice: '위치 "항상 허용"이 없어 앱이 열려 있을 때만 출발·하차 알림을 확인합니다.',
    };
  }

  if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK).catch(() => {});
  try {
    await Location.startLocationUpdatesAsync(LOCATION_TASK, locationOptions(mode));
  } catch (e) {
    await logError('위치 서비스 시작', e);
    await setServiceMode('off');
    return { mode, running: false, notice: '위치 서비스를 시작하지 못했습니다. 앱을 다시 열어 주세요.' };
  }
  await setServiceMode(mode);
  return { mode, running: true };
}

export async function registerBackgroundTask(): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) return;
    if (!(await TaskManager.isTaskRegisteredAsync(BG_TASK))) {
      await BackgroundTask.registerTaskAsync(BG_TASK, { minimumInterval: 15 });
    }
  } catch {
    // 시뮬레이터 등에서 미지원
  }
}

export async function requestLocationPermissions(): Promise<{ foreground: boolean; background: boolean }> {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (!fg.granted) return { foreground: false, background: false };
  const bg = await Location.requestBackgroundPermissionsAsync();
  return { foreground: true, background: bg.granted };
}

/** 예전 시간대 버스 알림('watch' 모드)으로 돌던 위치 서비스를 멈춘다 (하차 알림 중이면 그대로). 멈췄으면 true */
export async function stopLegacyWatchService(): Promise<boolean> {
  if ((await getServiceMode()) !== 'watch') return false;
  if ((await getRide())?.active) return false;
  const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false);
  if (started) await Location.stopLocationUpdatesAsync(LOCATION_TASK).catch(() => {});
  await setServiceMode('off');
  return started;
}
