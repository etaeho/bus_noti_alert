import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BUS_DWELL_SEC, BUS_RUN_KMH, CAR_KMH, CAR_OVERHEAD_SEC, rideSec as v1RideSec } from '../src/core/commute';
import { distanceM } from '../src/core/decide';
import {
  decideMode,
  detectDriving,
  localDateKey,
  matchesCarKeyword,
  modeHeadline,
  planAllModes,
  planTripMode,
} from '../src/core/modes';
import {
  BOARD_MARGIN_SEC,
  PARK_RIDE_SEC,
  STATION_ACCESS_SEC,
  UNCERTAINTY,
  boardPoint,
  carEstimateSec,
  eligibleDepartures,
  parkRideIndex,
  pathRoadM,
  planTrip,
  type PlannedTrip,
} from '../src/core/trip';
import { busLegFromRouteStops, legsToFetch } from '../src/core/tripData';
import type { BusSegment, Departure, SegmentData, SubwaySegment, Trip } from '../src/core/trip.types';

const MYEONGSEOK = { latitude: 36.354073, longitude: 127.45417 };
const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const PANAM_BUS = { latitude: 36.3252, longitude: 127.4592 };
const PANAM = { id: 'DJ101', name: '판암', lineId: 'daejeon-1', order: 0, latitude: 36.3245, longitude: 127.46 };
const CITYHALL = { id: 'DJ113', name: '시청', lineId: 'daejeon-1', order: 10, latitude: 36.3505, longitude: 127.387 };
const OFFICE = { latitude: 36.3512, longitude: 127.3851, name: '회사' };

// 2026-11-30 은 월요일
const NOW = new Date(2026, 10, 30, 7, 40, 0).getTime();

const busSeg = (p: Partial<BusSegment> = {}): BusSegment => ({
  mode: 'bus',
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'B1', ...MYEONGSEOK },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '21150', stopName: '판암역', stationId: 'B9', ...PANAM_BUS },
  routes: ['311'],
  ...p,
});
const subwaySeg: SubwaySegment = { mode: 'subway', region: 'daejeon', lineId: 'daejeon-1', board: PANAM, alight: CITYHALL };

const trip = (p: Partial<Trip> = {}): Trip => ({
  id: 't1', kind: 'work', label: '출근길', enabled: true, origin: HOME, destination: OFFICE,
  segments: [busSeg(), subwaySeg], walkSpeedKmh: 4.5, hasCar: true,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5],
  originRadiusM: 150, createdAt: 0, ...p,
});

const dep = (line: string, inSec: number, source: Departure['source'] = 'realtime'): Departure => ({ line, inSec, source });
const noRide = (deps: Departure[]): SegmentData => ({ departures: deps, rideSec: {} });
const subData = (deps: Departure[]): SegmentData => ({ departures: deps, rideSec: { 반석행: 1260 }, rideBasis: { 반석행: 'timetable' } });

// 노선 정류소 목록 (311: B0 → B1 → … → B9 → … 회차 후 반대편 C 정류장)
const routeList = [
  { nodeId: 'B0', ord: 1, latitude: 36.356, longitude: 127.452 },
  { nodeId: 'B1', ord: 2, ...MYEONGSEOK },
  { nodeId: 'B2', ord: 3, latitude: 36.345, longitude: 127.456 },
  { nodeId: 'B3', ord: 4, latitude: 36.335, longitude: 127.458 },
  { nodeId: 'B9', ord: 5, ...PANAM_BUS },
  { nodeId: 'C9', ord: 6, latitude: 36.3253, longitude: 127.4593 },
];

describe('bus legs from route stops', () => {
  it('counts stops and road distance in route order', () => {
    const leg = busLegFromRouteStops(routeList, 'B1', 'B9');
    assert.ok(leg);
    assert.equal(leg.stops, 3);
    assert.equal(leg.reverse, undefined);
    const straight = distanceM(MYEONGSEOK.latitude, MYEONGSEOK.longitude, PANAM_BUS.latitude, PANAM_BUS.longitude);
    assert.ok(leg.roadM > straight && leg.roadM < straight * 1.6, `${leg.roadM} vs ${straight}`);
  });

  it('marks the route reverse when alight comes before board', () => {
    assert.deepEqual(busLegFromRouteStops(routeList, 'B9', 'B1'), { stops: 0, roadM: 0, reverse: true });
  });

  it('unknown when the board stop is not on the route', () => {
    assert.equal(busLegFromRouteStops(routeList, 'X1', 'B9'), null);
    assert.equal(busLegFromRouteStops([], 'B1', 'B9'), null);
  });

  it('legsToFetch lists chosen and visible routes without known legs', () => {
    const seg = busSeg({ routes: ['311'], legs: { '613': { stops: 4, roadM: 2000 } } });
    assert.deepEqual(legsToFetch(seg, noRide([dep('311', 60), dep('613', 120), dep('102', 200)])), ['311', '102']);
  });
});

describe('planner uses route legs', () => {
  const leg = { stops: 8, roadM: 5200 };
  const one = (legs: BusSegment['legs']) =>
    trip({ segments: [busSeg({ routes: [], legs })], hasCar: false, destination: { ...PANAM_BUS, name: '판암' } });

  it('ride = stops × dwell + road at bus run speed, with 15% uncertainty', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: one({ '311': leg }), data: [noRide([dep('311', 600)])] });
    const ride = plan.best!.steps.find((s) => s.kind === 'ride')!;
    const expect = Math.round(leg.roadM / ((BUS_RUN_KMH * 1000) / 3600) + leg.stops * BUS_DWELL_SEC);
    assert.equal((ride.endAt - ride.startAt) / 1000, expect);
    assert.equal(ride.uncertaintySec, Math.round(expect * UNCERTAINTY.rideLegRatio));
    assert.ok(ride.estimated);
    assert.match(ride.title, /8정거장/);
  });

  it('without a leg falls back to straight distance at 25%', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: one(undefined), data: [noRide([dep('311', 600)])] });
    const ride = plan.best!.steps.find((s) => s.kind === 'ride')!;
    const sec = v1RideSec(MYEONGSEOK, PANAM_BUS);
    assert.equal((ride.endAt - ride.startAt) / 1000, sec);
    assert.equal(ride.uncertaintySec, Math.round(sec * UNCERTAINTY.rideEstimateRatio));
  });

  it('measured ride still wins over the leg', () => {
    const plan = planTrip({
      now: NOW, from: HOME, trip: one({ '311': leg }),
      data: [{ departures: [dep('311', 600)], rideSec: { '311': 700 }, rideBasis: { '311': 'measured' } }],
    });
    const ride = plan.best!.steps.find((s) => s.kind === 'ride')!;
    assert.equal((ride.endAt - ride.startAt) / 1000, 700);
  });

  it('excludes routes that go the other way at this stop', () => {
    const t = one({ '311': leg, '613': { stops: 0, roadM: 0, reverse: true } });
    const data = [noRide([dep('613', 120), dep('311', 600)])];
    assert.deepEqual(eligibleDepartures(t.segments[0], data[0]).map((d) => d.line), ['311']);
    const plan = planTrip({ now: NOW, from: HOME, trip: t, data });
    assert.ok(plan.options.every((o) => o.lines[0] === '311'));
  });

  it('car estimate uses the road distance of known legs', () => {
    const t = { ...one({ '311': { stops: 8, roadM: 2500 } }), hasCar: true };
    const road = pathRoadM(HOME, t, 1, t.destination)!;
    assert.ok(road > 0);
    const sec = carEstimateSec(HOME, t.destination, t, [noRide([])]);
    assert.equal(sec, Math.round(road / ((CAR_KMH * 1000) / 3600) + CAR_OVERHEAD_SEC));
    // 노선 구간이 없으면 직선 추정
    assert.equal(pathRoadM(HOME, one(undefined), 1, t.destination), null);
  });
});

describe('car and park-ride plans', () => {
  const data = [noRide([dep('311', 120)]), subData([dep('반석행', 300), dep('반석행', 900), dep('반석행', 1500)])];

  it('car: one drive step origin → destination', () => {
    const t = trip();
    const p = planTripMode({ now: NOW, from: HOME, trip: t, data }, 'car');
    assert.equal(p.recommend, 'car');
    assert.equal(p.best!.steps.length, 1);
    assert.equal(p.best!.steps[0].kind, 'drive');
    const sec = carEstimateSec(HOME, OFFICE, t, data);
    assert.equal(p.best!.arriveAt, NOW + sec * 1000);
    assert.equal(p.car!.sec, sec);
    assert.ok(p.best!.uncertaintySec >= 120);
    assert.match(p.headline, /^차로 가세요 · \d\d:\d\d 도착/);
  });

  it('park-ride: drives to the first subway station, skips the bus, takes the first train after parking', () => {
    const t = trip();
    assert.equal(parkRideIndex(t), 1);
    const p = planTripMode({ now: NOW, from: HOME, trip: t, data }, 'park-ride');
    const best = p.best!;
    assert.equal(best.steps[0].kind, 'drive');
    assert.equal(best.steps[1].kind, 'walk');
    assert.ok(!best.steps.some((s) => s.mode === 'bus'), 'bus segment skipped');
    assert.equal(best.lines[0], '');
    assert.equal(best.lines[1], '반석행');
    const drive = carEstimateSec(HOME, boardPoint(subwaySeg), t, data, 1);
    const readyAt = NOW + (drive + PARK_RIDE_SEC + STATION_ACCESS_SEC) * 1000;
    assert.equal(best.steps[1].endAt, readyAt);
    const ride = best.steps.find((s) => s.kind === 'ride')!;
    const firstFit = [300, 900, 1500].map((x) => NOW + x * 1000).find((at) => at >= readyAt + BOARD_MARGIN_SEC * 1000)!;
    assert.equal(ride.startAt, firstFit);
    assert.equal(ride.mode, 'subway');
    assert.ok(best.arriveAt > ride.endAt);
  });

  it('park-ride segment can be chosen; without subway it is the last segment', () => {
    assert.equal(parkRideIndex(trip({ parkRideSegment: 0 })), 0);
    assert.equal(parkRideIndex(trip({ parkRideSegment: 7 })), 1);
    assert.equal(parkRideIndex(trip({ segments: [busSeg(), busSeg()] })), 1);
    assert.equal(parkRideIndex(trip({ segments: [] })), -1);
  });

  it('planAllModes: car and park-ride only with a car', () => {
    const all = planAllModes({ now: NOW, from: HOME, trip: trip(), data });
    assert.ok(all.car && all.parkRide);
    assert.deepEqual(all.transit, planTrip({ now: NOW, from: HOME, trip: trip(), data }));
    const none = planAllModes({ now: NOW, from: HOME, trip: trip({ hasCar: false }), data });
    assert.equal(none.car, null);
    assert.equal(none.parkRide, null);
  });

  it('transit planTrip is unchanged by the mode helpers', () => {
    const input = { now: NOW, from: HOME, trip: trip(), data };
    assert.deepEqual(planTripMode(input, 'transit'), planTrip(input));
  });
});

/** 도착 시각만 가진 가짜 계획 */
function fakePlan(arriveAt: number | null, car?: number): PlannedTrip {
  const best =
    arriveAt == null
      ? null
      : { lines: [], steps: [], leaveBy: NOW, slackSec: 0, state: 'ok' as const, arriveAt, uncertaintySec: 60, estimated: false };
  return {
    at: NOW, tripId: 't1', options: best ? [best] : [], best, car: car != null ? { sec: 0, arriveAt: car } : null,
    recommend: 'transit', headline: 'H', detail: 'D',
  };
}
const at = (h: number, m: number) => new Date(2026, 10, 30, h, m, 0).getTime();

describe('decideMode', () => {
  const base = trip({ carWeekdays: [1], carDates: ['2026-11-30'], targetArrive: { hour: 9, minute: 0 } });

  it('manual beats everything', () => {
    const d = decideMode({ trip: base, now: NOW, manual: 'park-ride', drivingDetected: true });
    assert.deepEqual([d.mode, d.reason], ['park-ride', 'manual']);
  });

  it('detected driving > car date > calendar > car weekday', () => {
    assert.equal(decideMode({ trip: base, now: NOW, drivingDetected: true, calendarCarDay: { title: '당직' } }).reason, 'detected-driving');
    assert.equal(decideMode({ trip: base, now: NOW, calendarCarDay: { title: '당직' } }).reason, 'car-date');
    const noDate = { ...base, carDates: ['2026-12-01'] };
    const cal = decideMode({ trip: noDate, now: NOW, calendarCarDay: { title: '야간 당직 근무' } });
    assert.deepEqual([cal.mode, cal.reason, cal.note], ['car', 'calendar', '캘린더: 야간 당직 근무']);
    const wd = decideMode({ trip: noDate, now: NOW, calendarCarDay: { title: '회의' } });
    assert.deepEqual([wd.mode, wd.reason, wd.note], ['car', 'car-weekday', '월요일은 차로']);
  });

  it('calendar uses trip keywords', () => {
    const t = trip({ carKeywords: ['출장'] });
    assert.equal(decideMode({ trip: t, now: NOW, calendarCarDay: { title: '당직' } }).reason, 'default');
    assert.equal(decideMode({ trip: t, now: NOW, calendarCarDay: { title: '대전 출장' } }).reason, 'calendar');
    assert.equal(matchesCarKeyword('당직'), '당직');
    assert.equal(localDateKey(NOW), '2026-11-30');
  });

  it('late: suggests the faster on-time option', () => {
    const t = trip({ targetArrive: { hour: 9, minute: 0 } });
    const d = decideMode({ trip: t, now: NOW, transitPlan: fakePlan(at(9, 7)), carPlan: fakePlan(at(8, 45)), parkRidePlan: fakePlan(at(8, 51)) });
    assert.deepEqual(d, { mode: 'car', reason: 'late', note: '대중교통으로는 7분 늦음' });
    const pr = decideMode({ trip: t, now: NOW, transitPlan: fakePlan(at(9, 7)), carPlan: fakePlan(at(9, 5)), parkRidePlan: fakePlan(at(8, 51)) });
    assert.deepEqual([pr.mode, pr.reason], ['park-ride', 'late']);
  });

  it('late: no suggestion when nothing is on time, transit is on time, no target, or no car', () => {
    const t = trip({ targetArrive: { hour: 9, minute: 0 } });
    assert.equal(decideMode({ trip: t, now: NOW, transitPlan: fakePlan(at(9, 7)), carPlan: fakePlan(at(9, 2)) }).reason, 'default');
    assert.equal(decideMode({ trip: t, now: NOW, transitPlan: fakePlan(at(8, 55)), carPlan: fakePlan(at(8, 40)) }).reason, 'default');
    assert.equal(decideMode({ trip: trip(), now: NOW, transitPlan: fakePlan(at(9, 7)), carPlan: fakePlan(at(8, 40)) }).reason, 'default');
    assert.equal(decideMode({ trip: { ...t, hasCar: false }, now: NOW, transitPlan: fakePlan(at(9, 7)), carPlan: fakePlan(at(8, 40)) }).reason, 'default');
    // carPlan 이 없으면 transitPlan.car 를 씀
    assert.equal(decideMode({ trip: t, now: NOW, transitPlan: fakePlan(at(9, 7), at(8, 40)) }).reason, 'late');
  });

  it('default is transit', () => {
    assert.deepEqual(decideMode({ trip: trip(), now: NOW }), { mode: 'transit', reason: 'default' });
  });
});

describe('modeHeadline', () => {
  const t = trip({ targetArrive: { hour: 9, minute: 0 } });
  const plans = { transit: fakePlan(at(9, 7)), car: fakePlan(at(8, 35)), parkRide: fakePlan(at(8, 51)) };

  it('calendar', () => {
    assert.equal(modeHeadline({ mode: 'car', reason: 'calendar', note: '캘린더: 당직' }, plans, t), '오늘은 당직 · 차로 가세요 · 08:35 도착');
  });
  it('late park-ride', () => {
    assert.equal(
      modeHeadline({ mode: 'park-ride', reason: 'late', note: '대중교통으로는 7분 늦음' }, plans, t),
      '역까지 차로 가면 08:51 (대중교통 09:07, 7분 늦음)',
    );
  });
  it('transit uses the plan headline', () => {
    assert.equal(modeHeadline({ mode: 'transit', reason: 'default' }, plans, t), 'H');
  });
});

describe('detectDriving', () => {
  const start = { latitude: 36.3561, longitude: 127.4552 };
  // 위도 0.001° ≈ 111m
  const track = (stepDeg: number, stepSec: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ latitude: start.latitude - i * stepDeg, longitude: start.longitude, at: NOW + i * stepSec * 1000 }));

  it('true for > 20 km/h sustained 60 s', () => {
    // 111m / 10s ≈ 40 km/h, 7점 = 60초
    assert.equal(detectDriving(track(0.001, 10, 7), null), true);
  });
  it('false for walking or a short burst', () => {
    assert.equal(detectDriving(track(0.0001, 10, 30), null), false); // 약 4 km/h
    assert.equal(detectDriving(track(0.001, 10, 4), null), false); // 30초만
  });
  it('a slow pair resets the run', () => {
    const pts = [...track(0.001, 10, 4)];
    const last = pts[pts.length - 1];
    pts.push({ ...last, at: last.at + 30_000 }); // 정지
    for (let i = 1; i <= 3; i++) pts.push({ latitude: last.latitude - i * 0.001, longitude: last.longitude, at: last.at + 30_000 + i * 10_000 });
    assert.equal(detectDriving(pts, null), false);
  });
  it('ignores movement after reaching the first boarding point (riding the bus)', () => {
    const pts = [
      { ...start, at: NOW },
      { latitude: start.latitude - 0.0003, longitude: start.longitude, at: NOW + 300_000 }, // 5분 걸어서 정류장
      ...Array.from({ length: 8 }, (_, i) => ({ latitude: start.latitude - 0.0003 - (i + 1) * 0.001, longitude: start.longitude, at: NOW + 300_000 + (i + 1) * 10_000 })),
    ];
    const board = { latitude: start.latitude - 0.0003, longitude: start.longitude };
    assert.equal(detectDriving(pts, board), false);
    assert.equal(detectDriving(pts, null), true);
  });
});
