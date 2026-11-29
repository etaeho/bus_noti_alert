import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planCommute, walkSec, type CommuteProfile } from '../src/core/commute';
import {
  BOARD_MARGIN_SEC,
  BUS_HEADWAY_SEC,
  STATION_ACCESS_SEC,
  alightPoint,
  boardPoint,
  departuresFromArrivals,
  headwaySec,
  planTrip,
  tripFromCommuteProfile,
  walkSecBetween,
} from '../src/core/trip';
import type { BusSegment, Departure, SegmentData, SubwaySegment, Trip } from '../src/core/trip.types';
import type { UnifiedArrival } from '../src/core/types';

// ── 대전 좌표 ──
const MYEONGSEOK = { latitude: 36.354073, longitude: 127.45417 }; // 명석고등학교 정류장 11690
const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const POLYTECH = { latitude: 36.3475, longitude: 127.4155 }; // 한국폴리텍대학 정류장
const WORK = { latitude: 36.3469, longitude: 127.4137, name: '회사' };
const PANAM_BUS = { latitude: 36.3252, longitude: 127.4592 }; // 판암역 버스 정류장
const PANAM = { id: 'DJ101', name: '판암', lineId: 'daejeon-1', order: 0, latitude: 36.3245, longitude: 127.46 };
const CITYHALL = { id: 'DJ113', name: '시청', lineId: 'daejeon-1', order: 10, latitude: 36.3505, longitude: 127.387 };
const OFFICE = { latitude: 36.3512, longitude: 127.3851, name: '회사' };

const NOW = new Date(2026, 10, 30, 7, 40, 0).getTime();

const arr = (p: Partial<UnifiedArrival> = {}): UnifiedArrival => ({
  regionLabel: '대전', stopName: '명석고등학교', stopNo: '11690', routeNo: '311', arrSec: 240,
  prevStationCnt: '3', vehicleType: '', vehicleIdOrPlate: '', extraInfo: '', ...p,
});

const profile = (p: Partial<CommuteProfile> = {}): CommuteProfile => ({
  id: 'c1', label: '출근길', enabled: true, home: HOME, work: WORK,
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'DJB8001612', ...MYEONGSEOK },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '11640', stopName: '한국폴리텍대학', stationId: 'DJB8001500', ...POLYTECH },
  routes: ['311', '613'], walkSpeedKmh: 4.5, hasCar: true,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5], homeRadiusM: 150, createdAt: 0, ...p,
});

const busSeg: BusSegment = {
  mode: 'bus',
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'DJB8001612', ...MYEONGSEOK },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '21150', stopName: '판암역', stationId: 'DJB8002000', ...PANAM_BUS },
  routes: ['311'],
};
const subwaySeg: SubwaySegment = { mode: 'subway', region: 'daejeon', lineId: 'daejeon-1', board: PANAM, alight: CITYHALL };

const transferTrip = (p: Partial<Trip> = {}): Trip => ({
  id: 't2', kind: 'work', label: '출근길(지하철)', enabled: true, origin: HOME, destination: OFFICE,
  segments: [busSeg, subwaySeg], walkSpeedKmh: 4.5, hasCar: false,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5],
  originRadiusM: 150, createdAt: 0, ...p,
});

const dep = (line: string, inSec: number, source: Departure['source'] = 'realtime'): Departure => ({ line, inSec, source });

const BUS_RIDE = 900;
const SUBWAY_RIDE = 1260;
const busData = (deps: Departure[]): SegmentData => ({ departures: deps, rideSec: { '311': BUS_RIDE }, rideBasis: { '311': 'measured' } });
const subData = (deps: Departure[]): SegmentData => ({ departures: deps, rideSec: { 반석행: SUBWAY_RIDE }, rideBasis: { 반석행: 'timetable' } });

/** 버스 하차 + 환승 걷기 + 여유 = 지하철을 탈 준비가 되는 시각 */
function readyForSubway(busInSec: number): number {
  const transfer = walkSecBetween(alightPoint(busSeg), boardPoint(subwaySeg), 4.5) + STATION_ACCESS_SEC;
  return NOW + (busInSec + BUS_RIDE + transfer + BOARD_MARGIN_SEC) * 1000;
}

describe('trip planner: single bus (v1 parity)', () => {
  it('migrated profile gives the same choice and arrival as v1', () => {
    const arrivals = [arr({ routeNo: '311', arrSec: 60, prevStationCnt: '1' }), arr({ routeNo: '613', arrSec: 600, prevStationCnt: '5' })];
    const v1 = planCommute({ now: NOW, from: HOME, profile: profile(), arrivals });
    const v2 = planTrip({ now: NOW, from: HOME, trip: tripFromCommuteProfile(profile()), data: [{ departures: departuresFromArrivals(arrivals), rideSec: {} }] });
    assert.equal(v2.options.find((o) => o.lines[0] === '311')?.state, 'miss');
    assert.equal(v2.best?.lines[0], v1.best?.routeNo);
    assert.equal(v2.best?.arriveAt, v1.best?.workArriveAt);
    assert.equal(v2.best?.slackSec, v1.best?.slackSec);
    assert.equal(v2.best?.leaveBy, v1.best?.leaveBy);
    assert.equal(v2.recommend, 'transit');
    assert.equal(v2.car?.sec, v1.car?.sec);
    assert.match(v2.headline, /^613번 타세요 · \d\d:\d\d 도착 \(±\d+분\)$/);
  });

  it('uses the given measured ride time', () => {
    const trip = tripFromCommuteProfile(profile({ routes: ['311'] }));
    const plan = planTrip({ now: NOW, from: HOME, trip, data: [{ departures: [dep('311', 600)], rideSec: { '311': 1500 }, rideBasis: { '311': 'measured' } }] });
    const walkWork = walkSec(POLYTECH, WORK, 4.5);
    assert.equal(plan.best!.arriveAt, NOW + (600 + 1500 + walkWork) * 1000);
    const kinds = plan.best!.steps.map((s) => s.kind);
    assert.deepEqual(kinds, ['walk', 'wait', 'ride', 'walk']);
    assert.equal(plan.best!.steps[2].startAt, NOW + 600 * 1000);
    // ± = 실시간 60 + 잰 탑승 60 + 마지막 걷기 15%
    // 독립 오차의 제곱합 제곱근
    assert.equal(plan.best!.uncertaintySec, Math.round(Math.hypot(60, 60, walkWork * 0.15)));
  });

  it('says hurry when only a brisk walk makes it', () => {
    const w = walkSec(HOME, MYEONGSEOK, 4.5);
    const plan = planTrip({ now: NOW, from: HOME, trip: tripFromCommuteProfile(profile({ routes: ['311'] })), data: [{ departures: [dep('311', w)], rideSec: {} }] });
    assert.equal(plan.best?.state, 'hurry');
    assert.match(plan.headline, /서두르면 탈 수 있어요/);
    assert.ok(plan.best!.steps[0].endAt - plan.best!.steps[0].startAt < w * 1000, 'brisk walk is shorter');
  });

  it('prefers an ok bus over a hurry bus arriving within 3 minutes', () => {
    const w = walkSec(HOME, MYEONGSEOK, 4.5);
    const trip = tripFromCommuteProfile(profile());
    const plan = planTrip({
      now: NOW, from: HOME, trip,
      data: [{ departures: [dep('311', w), dep('613', w + 120)], rideSec: { '311': 1200, '613': 1200 }, rideBasis: { '311': 'measured', '613': 'measured' } }],
    });
    assert.equal(plan.options[0].lines[0], '311');
    assert.equal(plan.options[0].state, 'hurry');
    assert.equal(plan.best?.lines[0], '613');
    assert.equal(plan.best?.state, 'ok');
  });

  it('filters by the chosen routes', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: tripFromCommuteProfile(profile({ routes: ['311'] })), data: [{ departures: [dep('105', 500), dep('311', 700)], rideSec: {} }] });
    assert.deepEqual(plan.options.map((o) => o.lines[0]), ['311']);
  });
});

describe('trip planner: bus → subway transfer', () => {
  it('second leg takes the first train after the transfer arrival', () => {
    const ready = readyForSubway(600);
    const tooEarly = (ready - NOW) / 1000 - 30; // 환승 전에 떠나는 열차
    const fits = (ready - NOW) / 1000 + 120;
    const plan = planTrip({
      now: NOW, from: HOME, trip: transferTrip(),
      data: [busData([dep('311', 600)]), subData([dep('반석행', tooEarly), dep('반석행', fits), dep('반석행', fits + 480)])],
    });
    const best = plan.best!;
    assert.deepEqual(best.lines, ['311', '반석행']);
    assert.equal(best.estimated, false);
    const subRide = best.steps.find((s) => s.kind === 'ride' && s.segmentIndex === 1)!;
    assert.equal(subRide.startAt, NOW + fits * 1000);
    assert.equal(subRide.endAt, NOW + (fits + SUBWAY_RIDE) * 1000);
    assert.deepEqual(best.steps.map((s) => s.kind), ['walk', 'wait', 'ride', 'walk', 'wait', 'ride', 'walk']);
    // 단계 시각은 끊김 없이 이어짐
    for (let i = 1; i < best.steps.length; i++) assert.equal(best.steps[i].startAt, best.steps[i - 1].endAt);
    assert.equal(best.arriveAt, best.steps[best.steps.length - 1].endAt);
    assert.match(plan.headline, /^311번 → 1호선 타세요 · \d\d:\d\d 도착 \(±\d+분\)$/);
    assert.match(plan.detail, /환승: 판암역까지 걷기/);
    assert.match(plan.detail, /시청역 하차/);
  });

  it('falls back to a headway estimate when no listed train fits', () => {
    const ready = readyForSubway(600);
    const early1 = (ready - NOW) / 1000 - 700;
    const early2 = early1 + 300; // 간격 5분 → 배차 간격 5분으로 추정
    const plan = planTrip({
      now: NOW, from: HOME, trip: transferTrip(),
      data: [busData([dep('311', 600)]), subData([dep('반석행', early1), dep('반석행', early2)])],
    });
    const best = plan.best!;
    assert.equal(best.estimated, true);
    const wait = best.steps.find((s) => s.kind === 'wait' && s.segmentIndex === 1)!;
    assert.equal(wait.estimated, true);
    assert.match(wait.title, /추정/);
    const board = best.steps.find((s) => s.kind === 'ride' && s.segmentIndex === 1)!.startAt;
    assert.ok(board >= ready, 'boards after being ready');
    assert.equal(board, NOW + (early2 + 2 * 300) * 1000); // 마지막 열차 + 배차 간격 2번
    assert.match(plan.detail, /추정/);
  });

  it('with no subway info at all, waits half a default headway', () => {
    const ready = readyForSubway(600);
    const plan = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [busData([dep('311', 600)]), { departures: [], rideSec: {} }] });
    const best = plan.best!;
    const ride = best.steps.find((s) => s.kind === 'ride' && s.segmentIndex === 1)!;
    assert.equal(ride.startAt, ready + 4 * 60 * 1000);
    assert.equal(ride.estimated, true, 'ride time is distance-based');
    const sec = (ride.endAt - ride.startAt) / 1000;
    assert.equal(sec, 10 * 110, '판암→시청 10개 역');
  });

  it('bus headway is 12 minutes; subway uses spacing of listed trains', () => {
    assert.equal(headwaySec(busSeg, [dep('311', 100), dep('311', 300)]), BUS_HEADWAY_SEC);
    assert.equal(headwaySec(subwaySeg, [dep('a', 100), dep('a', 460)]), 360);
    assert.equal(headwaySec(subwaySeg, [dep('a', 100)]), 8 * 60);
  });

  it('uncertainty grows with estimates', () => {
    const ready = readyForSubway(600);
    const fits = (ready - NOW) / 1000 + 60;
    const exact = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [busData([dep('311', 600)]), subData([dep('반석행', fits)])] }).best!;
    const headway = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [busData([dep('311', 600)]), subData([])] }).best!;
    const guess = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [{ departures: [dep('311', 600)], rideSec: {} }, { departures: [], rideSec: {} }] }).best!;
    assert.ok(exact.uncertaintySec < headway.uncertaintySec, `${exact.uncertaintySec} < ${headway.uncertaintySec}`);
    assert.ok(headway.uncertaintySec < guess.uncertaintySec, `${headway.uncertaintySec} < ${guess.uncertaintySec}`);
    assert.ok(exact.uncertaintySec < 6 * 60, `exact ±${exact.uncertaintySec}s`);
  });

  it('a missed first bus is not chosen even if it chains', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [busData([dep('311', 30), dep('311', 900)]), subData([])] });
    assert.equal(plan.options.find((o) => o.slackSec < -200)?.state, 'miss');
    assert.equal(plan.best!.steps.find((s) => s.kind === 'ride')!.startAt, NOW + 900 * 1000);
  });

  it('evening trip from a gym starts walking from the current place', () => {
    const gym = { latitude: 36.3518, longitude: 127.3889, name: '헬스장' };
    const trip: Trip = {
      ...transferTrip(), id: 't3', kind: 'home', label: '퇴근길(헬스장)', origin: gym, destination: { ...HOME },
      segments: [{ ...subwaySeg, board: CITYHALL, alight: PANAM }],
    };
    const plan = planTrip({ now: NOW, from: gym, trip, data: [{ departures: [dep('판암행', 600), dep('판암행', 1080)], rideSec: { 판암행: SUBWAY_RIDE } }] });
    assert.equal(plan.best?.lines[0], '판암행');
    assert.match(plan.headline, /^1호선 타세요/);
    assert.match(plan.detail, /역까지 걸어서/);
  });
});

describe('trip planner: car', () => {
  it('recommends the car when nothing is catchable', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: transferTrip({ hasCar: true }), data: [busData([dep('311', 30)]), subData([])] });
    assert.equal(plan.best, null);
    assert.equal(plan.recommend, 'car');
    assert.match(plan.headline, /^차로 가세요 · \d\d:\d\d 도착 예상$/);
  });

  it('recommends the car when transit is 15+ minutes later', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: transferTrip({ hasCar: true }), data: [busData([dep('311', 40 * 60)]), subData([])] });
    assert.ok(plan.best);
    assert.ok(plan.best!.arriveAt - plan.car!.arriveAt >= 15 * 60_000);
    assert.equal(plan.recommend, 'car');
    assert.match(plan.detail, /차보다 .*늦음/);
  });

  it('keeps transit when close to the car', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: tripFromCommuteProfile(profile()), data: [busData([dep('311', 400)])] });
    assert.equal(plan.recommend, 'transit');
    assert.match(plan.detail, /차로 가면/);
  });

  it('without a car and no vehicles: none', () => {
    const plan = planTrip({ now: NOW, from: HOME, trip: transferTrip(), data: [{ departures: [], rideSec: {} }, { departures: [], rideSec: {} }] });
    assert.equal(plan.recommend, 'none');
    assert.equal(plan.car, null);
    assert.match(plan.headline, /탈 수 있는 버스가 없어요/);
  });
});

describe('v1 migration', () => {
  it('maps a v1 profile into a one-segment bus trip', () => {
    const t = tripFromCommuteProfile(profile({ legs: { '311': { stops: 12, roadM: 0, rideSec: 1445, measuredAt: 123 }, '613': { stops: 9, roadM: 3000 } } }));
    assert.equal(t.kind, 'work');
    assert.equal(t.origin.name, '집');
    assert.equal(t.destination.name, '회사');
    assert.equal(t.originRadiusM, 150);
    assert.equal(t.segments.length, 1);
    const seg = t.segments[0] as BusSegment;
    assert.equal(seg.mode, 'bus');
    assert.deepEqual(seg.routes, ['311', '613']);
    assert.deepEqual(seg.learned, { '311': { samples: [{ sec: 1445, at: 123, stops: 12 }] } });
    assert.equal(tripFromCommuteProfile(profile({ label: '퇴근길' })).kind, 'home');
  });

  it('learned samples are used when no ride time is given', () => {
    const t = tripFromCommuteProfile(profile({ routes: ['311'], legs: { '311': { stops: 12, roadM: 0, rideSec: 1445, measuredAt: 1 } } }));
    const plan = planTrip({ now: NOW, from: HOME, trip: t, data: [{ departures: [dep('311', 600)], rideSec: {} }] });
    const ride = plan.best!.steps.find((s) => s.kind === 'ride')!;
    assert.equal(ride.endAt - ride.startAt, 1445 * 1000);
    assert.match(ride.title, /12정거장/);
  });
});
