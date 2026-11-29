import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveApiKey } from '../src/core/apiKey';
import {
  DEFAULT_DEPART_LEAD_MIN,
  DEPART_CHECK_INTERVAL_MS,
  departAlertOn,
  departCheckDue,
  departLeadMin,
  departMessage,
  isAtOrigin,
  isTripWindowActiveOrSoon,
  shouldDepartNotify,
  suppressExitAfterDepart,
  tripServiceWanted,
} from '../src/core/depart';
import { planAllModes } from '../src/core/modes';
import type { BusSegment, Trip } from '../src/core/trip.types';

const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const OFFICE = { latitude: 36.3512, longitude: 127.3851, name: '회사' };
const BOARD = { latitude: 36.354073, longitude: 127.45417 };
const ALIGHT = { latitude: 36.3475, longitude: 127.4155 };

const busSeg: BusSegment = {
  mode: 'bus',
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'B1', ...BOARD },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '21150', stopName: '한국폴리텍대학', stationId: 'B9', ...ALIGHT },
  routes: ['311'],
};

const trip = (p: Partial<Trip> = {}): Trip => ({
  id: 't1', kind: 'work', label: '출근길', enabled: true, origin: HOME, destination: OFFICE,
  segments: [busSeg], walkSpeedKmh: 4.5, hasCar: false,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5],
  originRadiusM: 150, createdAt: 0, ...p,
});

// 2026-11-30 은 월요일
const at = (h: number, m = 0) => new Date(2026, 10, 30, h, m, 0).getTime();
const DAY = '2026-11-30';
const atHome = { latitude: HOME.latitude + 0.0003, longitude: HOME.longitude, at: at(7, 40) };
const away = { latitude: BOARD.latitude, longitude: BOARD.longitude, at: at(7, 40) };

describe('출발 알림 대상', () => {
  it('기본값: 켬 · 3분 전', () => {
    assert.equal(departAlertOn(trip()), true);
    assert.equal(departLeadMin(trip()), DEFAULT_DEPART_LEAD_MIN);
    assert.equal(departLeadMin(trip({ departLeadMin: 10 })), 10);
  });
  it('끈 경로 · 출발 알림 끔 · 출발지 없음 · 구간 없음은 제외', () => {
    assert.equal(departAlertOn(trip({ enabled: false })), false);
    assert.equal(departAlertOn(trip({ departAlert: false })), false);
    assert.equal(departAlertOn(trip({ origin: { name: '집', latitude: 0, longitude: 0 } })), false);
    assert.equal(departAlertOn(trip({ segments: [] })), false);
  });
  it('위치 서비스: 시간대 안 또는 10분 전', () => {
    assert.equal(isTripWindowActiveOrSoon(trip(), at(6, 52)), true);
    assert.equal(isTripWindowActiveOrSoon(trip(), at(6, 40)), false);
    assert.equal(tripServiceWanted([trip()], at(8, 0)), true);
    assert.equal(tripServiceWanted([trip({ departAlert: false })], at(8, 0)), false);
    assert.equal(tripServiceWanted([trip()], at(12, 0)), false);
  });
  it('출발지 반경', () => {
    assert.equal(isAtOrigin(trip(), atHome), true);
    assert.equal(isAtOrigin(trip(), away), false);
    assert.equal(isAtOrigin(trip(), null), false);
  });
});

describe('departCheckDue (조회 전 관문)', () => {
  const base = { trip: trip(), now: at(7, 40), day: DAY, here: atHome };
  it('시간대 안 · 출발지 안 · 오늘 안 보냄 → 확인', () => {
    assert.equal(departCheckDue(base), true);
  });
  it('시간대 밖 · 출발지 밖 · 위치가 오래됨', () => {
    assert.equal(departCheckDue({ ...base, now: at(10, 0), here: { ...atHome, at: at(10, 0) } }), false);
    assert.equal(departCheckDue({ ...base, here: away }), false);
    assert.equal(departCheckDue({ ...base, here: { ...atHome, at: at(7, 30) } }), false);
    assert.equal(departCheckDue({ ...base, here: null }), false);
  });
  it('오늘 이미 보냄 · 이미 나감 → 안 함', () => {
    assert.equal(departCheckDue({ ...base, state: { day: DAY, notifiedAt: at(7, 30) } }), false);
    assert.equal(departCheckDue({ ...base, exitNotifiedToday: true }), false);
    // 어제 보낸 것은 상관없음
    assert.equal(departCheckDue({ ...base, state: { day: '2026-11-27', notifiedAt: at(7, 30) - 3 * 86_400_000 } }), true);
  });
  it('경로마다 60초에 1번', () => {
    assert.equal(departCheckDue({ ...base, state: { checkedAt: base.now - DEPART_CHECK_INTERVAL_MS + 5_000 } }), false);
    assert.equal(departCheckDue({ ...base, state: { checkedAt: base.now - DEPART_CHECK_INTERVAL_MS } }), true);
  });
});

describe('shouldDepartNotify', () => {
  const now = at(7, 40);
  const transit = { mode: 'transit' as const, reason: 'default' as const };
  it('나가야 할 시각이 3분 안이면 보냄', () => {
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now + 4 * 60_000, now, leadMin: 3 }), false);
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now + 3 * 60_000, now, leadMin: 3 }), true);
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now + 60_000, now, leadMin: 3 }), true);
  });
  it('이미 지났어도 (서둘러야 함) 보냄 · 탈 차편이 없으면 기다림', () => {
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now - 60_000, now, leadMin: 3 }), true);
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: null, now, leadMin: 3 }), false);
  });
  it('알림 시점은 lead 분에 따라', () => {
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now + 8 * 60_000, now, leadMin: 10 }), true);
    assert.equal(shouldDepartNotify({ decision: transit, leaveBy: now + 2 * 60_000, now, leadMin: 1 }), false);
  });
  it('차로 가는 날은 바로', () => {
    assert.equal(shouldDepartNotify({ decision: { mode: 'car', reason: 'calendar', note: '캘린더: 당직' }, leaveBy: null, now, leadMin: 3 }), true);
  });
});

describe('suppressExitAfterDepart', () => {
  const now = at(7, 45);
  it('출발 알림 2분 안의 이탈 안내는 건너뜀', () => {
    assert.equal(suppressExitAfterDepart({ day: DAY, notifiedAt: now - 60_000 }, now), true);
    assert.equal(suppressExitAfterDepart({ day: DAY, notifiedAt: now - 3 * 60_000 }, now), false);
    assert.equal(suppressExitAfterDepart(undefined, now), false);
    assert.equal(suppressExitAfterDepart({ checkedAt: now - 10_000 }, now), false);
  });
});

describe('departMessage', () => {
  it('지금 출발하세요 · 311번 N분 뒤 · 도착 (±)', () => {
    const t = trip();
    const now = at(7, 40);
    const plans = planAllModes({
      now,
      from: HOME,
      trip: t,
      data: [{ departures: [{ line: '311', inSec: 8 * 60, source: 'realtime' }], rideSec: { '311': 900 } }],
    });
    const msg = departMessage(t, { mode: 'transit', reason: 'default' }, plans, now);
    assert.equal(msg.title, '출근길 · 지금 출발하세요');
    assert.match(msg.body.split('\n')[0], /^311번 8분 뒤 · \d\d:\d\d 도착 \(±\d+분\)$/);
  });
  it('차로 가는 날은 차 도착 시각', () => {
    const t = trip({ hasCar: true });
    const now = at(7, 40);
    const plans = planAllModes({ now, from: HOME, trip: t, data: [{ departures: [], rideSec: {} }] });
    const msg = departMessage(t, { mode: 'car', reason: 'car-weekday', note: '월요일은 차로' }, plans, now);
    assert.equal(msg.title, '출근길 · 지금 출발하세요');
    assert.match(msg.body, /차로 가세요 · \d\d:\d\d 도착/);
  });
});

describe('resolveApiKey (기본 키)', () => {
  it('직접 저장한 키가 우선, 없으면 앱 기본 키', () => {
    assert.equal(resolveApiKey('  mine ', 'built'), 'mine');
    assert.equal(resolveApiKey('', 'built'), 'built');
    assert.equal(resolveApiKey(null, ' built '), 'built');
    assert.equal(resolveApiKey(undefined, undefined), '');
    assert.equal(resolveApiKey('', 123), '');
  });
});
