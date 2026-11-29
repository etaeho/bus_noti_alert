import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { carSec, legFromRouteStops, measureRide, planCommute, walkSec, type CommuteProfile } from '../src/core/commute';
import type { UnifiedArrival } from '../src/core/types';

const arr = (p: Partial<UnifiedArrival> = {}): UnifiedArrival => ({
  regionLabel: '대전', stopName: '명석고등학교', stopNo: '11690', routeNo: '311', arrSec: 240,
  prevStationCnt: '3', vehicleType: '', vehicleIdOrPlate: '', extraInfo: '', ...p,
});

// 명석고등학교 11690 (실측 좌표) 에서 약 250m 떨어진 집, 한국폴리텍대학 쪽 직장
const BOARD = { latitude: 36.354073, longitude: 127.45417 };
const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const ALIGHT = { latitude: 36.3475, longitude: 127.4155 };
const WORK = { latitude: 36.3469, longitude: 127.4137, name: '회사' };

const profile = (p: Partial<CommuteProfile> = {}): CommuteProfile => ({
  id: 'c1', label: '출근길', enabled: true, home: HOME, work: WORK,
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'DJB8001612', ...BOARD },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '11640', stopName: '한국폴리텍대학', stationId: 'DJB8001500', ...ALIGHT },
  routes: ['311', '613'], walkSpeedKmh: 4.5, hasCar: true,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5], homeRadiusM: 150, createdAt: 0, ...p,
});

const NOW = new Date(2026, 10, 30, 7, 40, 0).getTime();

describe('commute planner', () => {
  it('walk time uses detour factor and walking speed', () => {
    const s = walkSec(HOME, BOARD, 4.5);
    assert.ok(s > 180 && s < 360, `walk ${s}s`);
    assert.ok(walkSec(HOME, BOARD, 3.5) > s);
  });

  it('measures real ride time from the same route at both stops', () => {
    const leg = measureRide(arr({ arrSec: 155, prevStationCnt: '3' }), [
      arr({ arrSec: 1600, prevStationCnt: '15' }),
      arr({ routeNo: '613', arrSec: 100, prevStationCnt: '2' }),
    ]);
    assert.deepEqual(leg, { stops: 12, roadM: 0, rideSec: 1445 });
  });

  it('ignores implausible matches (bus already past, or too fast)', () => {
    assert.equal(measureRide(arr({ arrSec: 155, prevStationCnt: '3' }), [arr({ arrSec: 60, prevStationCnt: '1' })]), null);
    assert.equal(measureRide(arr({ arrSec: 155, prevStationCnt: '3' }), [arr({ arrSec: 160, prevStationCnt: '9' })]), null);
  });

  it('skips a bus that arrives before I can walk there and picks the next one', () => {
    const plan = planCommute({
      now: NOW, from: HOME, profile: profile(),
      arrivals: [arr({ routeNo: '311', arrSec: 60, prevStationCnt: '1' }), arr({ routeNo: '613', arrSec: 600, prevStationCnt: '5' })],
    });
    assert.equal(plan.options.find((o) => o.routeNo === '311')?.state, 'miss');
    assert.equal(plan.best?.routeNo, '613');
    assert.equal(plan.recommend, 'bus');
    assert.match(plan.headline, /613번 타세요/);
    assert.ok(plan.best!.slackSec > 0);
  });

  it('says hurry when only a brisk walk makes it', () => {
    const w = walkSec(HOME, BOARD, 4.5);
    const plan = planCommute({ now: NOW, from: HOME, profile: profile({ routes: ['311'] }), arrivals: [arr({ arrSec: w })] });
    assert.equal(plan.best?.state, 'hurry');
    assert.match(plan.headline, /서두르면/);
  });

  it('uses the measured ride time for the work arrival', () => {
    const plan = planCommute({
      now: NOW, from: HOME, profile: profile({ routes: ['311'] }),
      arrivals: [arr({ arrSec: 600, prevStationCnt: '5' })],
      alightArrivals: [arr({ arrSec: 600 + 1500, prevStationCnt: '17' })],
    });
    assert.equal(plan.measured['311'].stops, 12);
    assert.equal(plan.best?.rideSec, 1500);
    assert.equal(plan.best!.workArriveAt, NOW + (600 + 1500 + plan.walkToWorkSec) * 1000);
  });

  it('recommends the car when no bus is catchable', () => {
    const plan = planCommute({ now: NOW, from: HOME, profile: profile(), arrivals: [arr({ arrSec: 30, prevStationCnt: '1' })] });
    assert.equal(plan.best, null);
    assert.equal(plan.recommend, 'car');
    assert.match(plan.headline, /차로 가세요/);
  });

  it('recommends the car when the bus is much later', () => {
    const plan = planCommute({ now: NOW, from: HOME, profile: profile(), arrivals: [arr({ routeNo: '613', arrSec: 40 * 60, prevStationCnt: '20' })] });
    assert.equal(plan.recommend, 'car');
  });

  it('without a car, says there is no catchable bus', () => {
    const plan = planCommute({ now: NOW, from: HOME, profile: profile({ hasCar: false }), arrivals: [] });
    assert.equal(plan.recommend, 'none');
    assert.equal(plan.car, null);
  });

  it('car time from a measured bus ride is shorter than the bus ride', () => {
    const bus = 1500;
    const c = carSec(HOME, WORK, [{ stops: 12, roadM: 0, rideSec: bus }]);
    assert.ok(c < bus + 6 * 60, `car ${c}s`);
  });

  it('route stop list gives stops and road distance between board and alight', () => {
    const stops = [
      { nodeId: 'A', ord: 1, latitude: 36.35, longitude: 127.45 },
      { nodeId: 'B', ord: 2, latitude: 36.351, longitude: 127.449 },
      { nodeId: 'C', ord: 3, latitude: 36.352, longitude: 127.448 },
      { nodeId: 'D', ord: 4, latitude: 36.353, longitude: 127.447 },
    ];
    const leg = legFromRouteStops(stops, 'B', 'D');
    assert.equal(leg?.stops, 2);
    assert.ok((leg?.roadM ?? 0) > 200);
    assert.equal(legFromRouteStops(stops, 'D', 'B'), null);
  });
});
