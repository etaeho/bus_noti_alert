import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseSeoulArrmsgSeconds, parseTagoResponse } from '../src/core/busApi';
import { decideRide, emptyRideState } from '../src/core/decide';
import { getActiveWindow, getNextWindowStart, isWindowActiveOrSoon, type ScheduleWindow } from '../src/core/schedule';
import type { RideAlert, UnifiedArrival } from '../src/core/types';

const alarm = (p: Partial<ScheduleWindow> = {}): ScheduleWindow => ({
  windowStart: { hour: 7, minute: 20 }, windowEnd: { hour: 7, minute: 40 }, days: [1, 2, 3, 4, 5], ...p,
});
const arr = (p: Partial<UnifiedArrival> = {}): UnifiedArrival => ({
  regionLabel: '대전', stopName: '명석고', stopNo: '11690', routeNo: '311', arrSec: 240,
  prevStationCnt: '2', vehicleType: '', vehicleIdOrPlate: '', extraInfo: '', ...p,
});

describe('schedule', () => {
  it('weekday window', () => {
    // 2026-11-09 = 월요일
    assert.ok(getActiveWindow(alarm(), new Date(2026, 10, 9, 7, 30)));
    assert.equal(getActiveWindow(alarm(), new Date(2026, 10, 9, 7, 40)), null);
    assert.equal(getActiveWindow(alarm(), new Date(2026, 10, 8, 7, 30)), null); // 일요일
  });
  it('overnight window belongs to start day', () => {
    const a = alarm({ windowStart: { hour: 23, minute: 0 }, windowEnd: { hour: 1, minute: 0 }, days: [5] }); // 금
    const w = getActiveWindow(a, new Date(2026, 10, 14, 0, 30)); // 토 00:30
    assert.equal(w?.sessionKey, '2026-11-13');
    assert.equal(getActiveWindow(a, new Date(2026, 10, 15, 0, 30)), null);
  });
  it('next start skips non-selected days', () => {
    const n = getNextWindowStart(alarm(), new Date(2026, 10, 13, 8, 0)); // 금 08:00 → 월
    assert.deepEqual([n?.getDate(), n?.getHours(), n?.getMinutes()], [16, 7, 20]);
  });
  it('active or soon', () => {
    assert.equal(isWindowActiveOrSoon(alarm(), new Date(2026, 10, 9, 7, 12), 10 * 60_000), true);
    assert.equal(isWindowActiveOrSoon(alarm(), new Date(2026, 10, 9, 7, 5), 10 * 60_000), false);
  });
});

describe('decideRide (도착정보 기반 하차 알림)', () => {
  const ride: RideAlert = {
    active: true, region: 'daejeon', cityCode: '25', stopNo: '1', stationId: 'X', stopName: '목적지',
    routeNo: '311', stopAlerts: [3, 2, 1], arriveAlert: true, pollIntervalSec: 30, startedAt: 0,
  };
  it('3→2→1정거장, 곧 도착이면 지금 내리세요 후 종료', () => {
    let r = decideRide(ride, emptyRideState(), [arr({ prevStationCnt: '4', arrSec: 500 })], 0);
    assert.equal(r.notifications.length, 0);
    r = decideRide(ride, r.state, [arr({ prevStationCnt: '3', arrSec: 380 })], 1);
    assert.match(r.notifications[0].title, /3정거장/);
    r = decideRide(ride, r.state, [arr({ prevStationCnt: '2', arrSec: 250 })], 2);
    assert.match(r.notifications[0].title, /2정거장/);
    r = decideRide(ride, r.state, [arr({ prevStationCnt: '1', arrSec: 120 })], 3);
    assert.match(r.notifications[0].title, /1정거장/);
    assert.equal(r.finished, false);
    r = decideRide(ride, r.state, [arr({ prevStationCnt: '0 (곧도착)', arrSec: 30 })], 4);
    assert.match(r.notifications[0].title, /지금 내리세요/);
    assert.equal(r.finished, true);
  });
  it('다른 노선은 무시', () => {
    const r = decideRide(ride, emptyRideState(), [arr({ routeNo: '102', prevStationCnt: '1', arrSec: 60 })], 0);
    assert.equal(r.notifications.length, 0);
  });
  it('차량번호 없는 지역: 1정거장 전이던 버스가 사라지고 다음 버스가 잡히면 종료', () => {
    let r = decideRide(ride, emptyRideState(), [arr({ prevStationCnt: '1', arrSec: 90 })], 0);
    r = decideRide(ride, r.state, [arr({ prevStationCnt: '7', arrSec: 900 })], 1);
    assert.equal(r.finished, true);
    assert.match(r.notifications[0].title, /내릴 정류장입니다/);
  });
  it('차량번호로 내 버스를 고정 추적 (앞 버스는 무시)', () => {
    let st = { ...emptyRideState(), skipBuses: 1 };
    let r = decideRide(ride, st, [
      arr({ prevStationCnt: '1', arrSec: 60, vehicleIdOrPlate: 'AHEAD' }),
      arr({ prevStationCnt: '5', arrSec: 600, vehicleIdOrPlate: 'MINE' }),
    ], 0);
    assert.equal(r.state.trackedPlate, 'MINE');
    assert.equal(r.notifications.length, 0);
    r = decideRide(ride, r.state, [
      arr({ prevStationCnt: '0', arrSec: 10, vehicleIdOrPlate: 'AHEAD' }),
      arr({ prevStationCnt: '3', arrSec: 350, vehicleIdOrPlate: 'MINE' }),
    ], 1);
    assert.match(r.notifications[0].title, /3정거장/);
    assert.equal(r.finished, false);
  });
});

describe('parsers', () => {
  it('seoul arrmsg', () => {
    assert.deepEqual(parseSeoulArrmsgSeconds('0', '3분12초후[2번째 전]'), { sec: 192, prevCnt: '2' });
    assert.deepEqual(parseSeoulArrmsgSeconds('0', '곧 도착'), { sec: 30, prevCnt: '0 (곧도착)' });
    assert.equal(parseSeoulArrmsgSeconds('0', '운행종료').sec, null);
  });
  it('tago json single item', () => {
    const items = parseTagoResponse(JSON.stringify({
      response: { header: { resultCode: '00' }, body: { items: { item: { routeno: 311, arrtime: 120 } } } },
    }));
    assert.equal(items.length, 1);
  });
  it('tago xml auth error', () => {
    const xml = '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>';
    assert.throws(() => parseTagoResponse(xml), /SERVICE_KEY_IS_NOT_REGISTERED_ERROR/);
  });
});
