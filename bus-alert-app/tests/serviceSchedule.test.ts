import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SERVICE_LEAD_MS,
  currentServiceInterval,
  mergeIntervals,
  nextArmTimes,
  serviceIntervals,
  serviceWantedAt,
} from '../src/core/serviceSchedule';
import type { BusSegment, Trip } from '../src/core/trip.types';

const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const OFFICE = { latitude: 36.3512, longitude: 127.3851, name: '회사' };
const busSeg: BusSegment = {
  mode: 'bus',
  board: { region: 'daejeon', cityCode: '25', stopNo: '1', stopName: 'A', stationId: 'B1', latitude: 36.354, longitude: 127.454 },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '2', stopName: 'B', stationId: 'B9', latitude: 36.347, longitude: 127.415 },
  routes: ['311'],
};
const trip = (p: Partial<Trip> = {}): Trip => ({
  id: 'work', kind: 'work', label: '출근길', enabled: true, origin: HOME, destination: OFFICE,
  segments: [busSeg], walkSpeedKmh: 4.5, hasCar: false,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5],
  originRadiusM: 150, createdAt: 0, ...p,
});
const home = trip({
  id: 'home', label: '퇴근길', origin: OFFICE, destination: HOME,
  windowStart: { hour: 17, minute: 0 }, windowEnd: { hour: 20, minute: 0 },
});

// 2026-11-30 은 월요일, 2026-12-05 토요일
const at = (d: number, h: number, m = 0) => new Date(2026, 10, 30 + d, h, m, 0).getTime();

describe('서비스 구간 (시간대 15분 전 ~ 끝)', () => {
  it('평일 시간대: 06:45 부터 09:00 전까지만 켬', () => {
    const ts = [trip()];
    assert.equal(serviceWantedAt(ts, at(0, 6, 44)), false);
    assert.equal(serviceWantedAt(ts, at(0, 6, 45)), true);
    assert.equal(serviceWantedAt(ts, at(0, 8, 59)), true);
    assert.equal(serviceWantedAt(ts, at(0, 9, 0)), false);
    assert.equal(serviceWantedAt(ts, at(0, 12, 0)), false);
    const iv = currentServiceInterval(ts, at(0, 7, 30));
    assert.deepEqual(iv, { start: at(0, 7) - SERVICE_LEAD_MS, end: at(0, 9), tripIds: ['work'] });
  });

  it('주말(요일 아님)에는 켜지 않음', () => {
    assert.equal(serviceWantedAt([trip()], at(5, 7, 30)), false);
    assert.equal(serviceWantedAt([trip()], at(6, 7, 30)), false);
  });

  it('요일을 고르지 않으면 매일', () => {
    assert.equal(serviceWantedAt([trip({ days: [] })], at(5, 7, 30)), true);
  });

  it('출발 알림을 끈 경로 · 꺼진 경로는 빠짐', () => {
    assert.equal(serviceWantedAt([trip({ departAlert: false })], at(0, 7, 30)), false);
    assert.equal(serviceWantedAt([trip({ enabled: false })], at(0, 7, 30)), false);
    assert.equal(serviceWantedAt([], at(0, 7, 30)), false);
  });

  it('자정을 넘기는 시간대: 시작하는 날 요일 기준, 다음 날 새벽까지', () => {
    // 금요일 23:00 ~ 토요일 01:00
    const night = trip({ id: 'night', windowStart: { hour: 23, minute: 0 }, windowEnd: { hour: 1, minute: 0 }, days: [5] });
    assert.equal(serviceWantedAt([night], at(4, 22, 44)), false);
    assert.equal(serviceWantedAt([night], at(4, 22, 45)), true);
    assert.equal(serviceWantedAt([night], at(5, 0, 30)), true);
    assert.equal(serviceWantedAt([night], at(5, 1, 0)), false);
    // 목요일 밤에는 아님
    assert.equal(serviceWantedAt([night], at(3, 23, 30)), false);
    // 일요일 새벽(토요일 시작 아님)
    assert.equal(serviceWantedAt([night], at(6, 0, 30)), false);
  });

  it('겹치거나 30분 안으로 붙은 시간대는 합침', () => {
    const a = trip({ id: 'a', windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 8, minute: 0 } });
    const b = trip({ id: 'b', windowStart: { hour: 8, minute: 40 }, windowEnd: { hour: 9, minute: 30 } }); // 8:25 부터 → 25분 간격
    const ivs = serviceIntervals([a, b], at(0, 0), at(1, 0));
    assert.equal(ivs.length, 1);
    assert.deepEqual(ivs[0], { start: at(0, 6, 45), end: at(0, 9, 30), tripIds: ['a', 'b'] });
    assert.equal(serviceWantedAt([a, b], at(0, 8, 10)), true);

    const c = trip({ id: 'c', windowStart: { hour: 9, minute: 0 }, windowEnd: { hour: 10, minute: 0 } }); // 8:45 부터 → 45분 간격
    assert.equal(serviceIntervals([a, c], at(0, 0), at(1, 0)).length, 2);
    assert.equal(serviceWantedAt([a, c], at(0, 8, 20)), false);
  });

  it('mergeIntervals: 순서 무관 · 포함되는 구간', () => {
    const m = mergeIntervals(
      [
        { start: 50, end: 60, tripIds: ['y'] },
        { start: 0, end: 100, tripIds: ['x'] },
        { start: 200, end: 300, tripIds: ['z'] },
      ],
      10,
    );
    assert.deepEqual(m, [
      { start: 0, end: 100, tripIds: ['x', 'y'] },
      { start: 200, end: 300, tripIds: ['z'] },
    ]);
  });
});

describe('다시 켤 시각 (예약 알림)', () => {
  it('월요일 낮: 퇴근 16:45 → 화 06:45 → … 금 16:45 (주말 없음)', () => {
    const arms = nextArmTimes([trip(), home], at(0, 12, 0));
    assert.equal(arms[0].start, at(0, 16, 45));
    assert.deepEqual(arms[0].tripIds, ['home']);
    assert.equal(arms[1].start, at(1, 6, 45));
    assert.deepEqual(arms[1].tripIds, ['work']);
    // 월 퇴근 + 화~금 출퇴근 4일 × 2 = 9, 다음 월요일 출근(+7일 안) 06:45 = 10
    assert.equal(arms.length, 10);
    assert.equal(arms[8].start, at(4, 16, 45));
    assert.equal(arms[9].start, at(7, 6, 45));
    assert.ok(arms.every((a) => ![0, 6].includes(new Date(a.start).getDay())));
  });

  it('구간 안이면 지금 구간은 빼고 다음 구간부터', () => {
    const arms = nextArmTimes([trip()], at(0, 7, 30));
    assert.equal(arms[0].start, at(1, 6, 45));
  });

  it('금요일 저녁: 다음은 월요일 06:45', () => {
    const arms = nextArmTimes([trip()], at(4, 18, 0));
    assert.equal(arms[0].start, at(7, 6, 45));
  });

  it('max · horizonDays', () => {
    assert.equal(nextArmTimes([trip({ days: [] })], at(0, 12), { max: 3 }).length, 3);
    assert.equal(nextArmTimes([trip({ days: [] })], at(0, 12), { horizonDays: 2 }).length, 2);
    assert.deepEqual(nextArmTimes([trip({ departAlert: false })], at(0, 12)), []);
  });

  it('자정 넘는 시간대도 시작 15분 전에 다시 켬', () => {
    const night = trip({ windowStart: { hour: 0, minute: 10 }, windowEnd: { hour: 2, minute: 0 }, days: [2] });
    // 화요일 00:10 시작 → 월요일 23:55 에 켬
    const arms = nextArmTimes([night], at(0, 12));
    assert.equal(arms[0].start, at(0, 23, 55));
    assert.equal(serviceWantedAt([night], at(0, 23, 56)), true);
  });
});
