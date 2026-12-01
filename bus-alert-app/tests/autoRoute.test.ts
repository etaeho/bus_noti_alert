import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  counterpartStop,
  pairEvening,
  reverseSegments,
  suggestAutoRoutes,
  type AutoRouteInput,
  type AutoRouteStop,
} from '../src/core/autoRoute';
import type { BusSegment, SubwaySegment } from '../src/core/trip.types';
import type { StopCandidate } from '../src/core/types';

// 집: 갈마역 근처, 회사: 대전역 근처
const HOME = { latitude: 36.359, longitude: 127.374 };
const WORK = { latitude: 36.332, longitude: 127.432 };

const stop = (stationId: string, stopName: string, latitude: number, longitude: number): StopCandidate => ({
  region: 'daejeon',
  cityCode: '25',
  stopNo: `N${stationId}`,
  stopName,
  stationId,
  latitude,
  longitude,
});

// 집 앞 정류장(H1)과 길 건너(H1x), 회사 앞(W1)과 길 건너(W1x)
const H1 = stop('H1', '갈마아파트', 36.3585, 127.3745);
const H1x = stop('H1x', '갈마아파트', 36.3587, 127.3748);
const W1 = stop('W1', '대전역광장', 36.3318, 127.431);
const W1x = stop('W1x', '대전역광장', 36.332, 127.4313);
const FAR = stop('F1', '먼정류장', 36.37, 127.374); // 집에서 1.2km

const rs = (s: StopCandidate | [string, string, number, number], ord: number): AutoRouteStop =>
  Array.isArray(s)
    ? { nodeId: s[0], name: s[1], latitude: s[2], longitude: s[3], ord }
    : { nodeId: s.stationId, name: s.stopName, latitude: s.latitude, longitude: s.longitude, ord };

const M1: [string, string, number, number] = ['M1', '중간1', 36.35, 127.39];
const M2: [string, string, number, number] = ['M2', '중간2', 36.34, 127.41];
const M2x: [string, string, number, number] = ['M2x', '중간2', 36.3402, 127.4103];
const M1x: [string, string, number, number] = ['M1x', '중간1', 36.3502, 127.3903];
const TURN: [string, string, number, number] = ['TT', '차고지', 36.325, 127.44];
// 탄방역(36.34595,127.38467) 바로 앞 정류장
const TANBANG: [string, string, number, number] = ['TB', '탄방역', 36.3462, 127.385];

/** 왕복 노선: H1 → M1 → M2 → W1 → 차고지 → W1x → M2x → M1x → H1x */
const loop = (): AutoRouteStop[] =>
  [H1, M1, M2, W1, TURN, W1x, M2x, M1x, H1x].map((s, i) => rs(s as StopCandidate | [string, string, number, number], i + 1));

function baseInput(): AutoRouteInput {
  return {
    home: HOME,
    work: WORK,
    homeStops: [H1, H1x, FAR],
    workStops: [W1, W1x],
    routeStopsOf: {
      '311': loop(),
      '613': loop(),
      // 회사 → 집 방향만 지나는 노선 (출근에 못 탐)
      '102': [rs(W1, 1), rs(M2, 2), rs(H1, 3)],
      // 집 → 탄방역 (지하철 환승용)
      '701': [rs(H1, 1), rs(TANBANG, 2), rs(['Z', '종점', 36.33, 127.37], 3)],
    },
  };
}

describe('suggestAutoRoutes', () => {
  it('merges direct bus routes sharing the same stops', () => {
    const out = suggestAutoRoutes(baseInput());
    const bus = out.find((c) => c.label === '311·613번 버스');
    assert.ok(bus, JSON.stringify(out.map((c) => c.label)));
    assert.equal(bus.segments.length, 1);
    const seg = bus.segments[0] as BusSegment;
    assert.equal(seg.mode, 'bus');
    assert.equal(seg.board.stationId, 'H1');
    assert.equal(seg.alight.stationId, 'W1');
    assert.deepEqual([...seg.routes].sort(), ['311', '613']);
    assert.equal(seg.legs?.['311']?.stops, 3);
    assert.ok(bus.walkSec > 0 && bus.totalSec > bus.walkSec);
  });

  it('skips routes that only go the other way', () => {
    const out = suggestAutoRoutes(baseInput(), 10);
    assert.ok(!out.some((c) => c.label.includes('102')));
  });

  it('suggests Daejeon line 1 between nearest stations', () => {
    const out = suggestAutoRoutes(baseInput());
    const sub = out.find((c) => c.label === '1호선');
    assert.ok(sub);
    const seg = sub.segments[0] as SubwaySegment;
    assert.equal(seg.mode, 'subway');
    assert.equal(seg.lineId, 'daejeon-1');
    assert.equal(seg.region, 'daejeon');
    assert.equal(seg.board.name, '갈마');
    assert.equal(seg.alight.name, '대전역');
  });

  it('suggests bus → subway with one transfer', () => {
    const out = suggestAutoRoutes(baseInput());
    const tr = out.find((c) => c.label === '701번 → 1호선');
    assert.ok(tr, JSON.stringify(out.map((c) => c.label)));
    assert.equal(tr.segments.length, 2);
    const [b, s] = tr.segments as [BusSegment, SubwaySegment];
    assert.equal(b.board.stationId, 'H1');
    assert.equal(b.alight.stationId, 'TB');
    assert.equal(s.board.name, '탄방');
    assert.equal(s.alight.name, '대전역');
  });

  it('returns at most 3 distinct candidates, fastest first', () => {
    const out = suggestAutoRoutes(baseInput());
    assert.ok(out.length <= 3 && out.length >= 3);
    for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].totalSec <= out[i].totalSec);
    assert.equal(new Set(out.map((c) => c.label)).size, out.length);
  });

  it('ignores stops farther than 700 m', () => {
    const input = baseInput();
    input.homeStops = [FAR];
    const out = suggestAutoRoutes(input);
    assert.ok(out.every((c) => c.segments.every((s) => s.mode === 'subway')));
  });

  it('respects routesAt when given', () => {
    const input = baseInput();
    input.routesAt = { H1: ['311', '701'] };
    const out = suggestAutoRoutes(input);
    assert.ok(out.some((c) => c.label === '311번 버스'));
  });

  it('returns nothing when no bus or subway connects', () => {
    const out = suggestAutoRoutes({
      home: { latitude: 36.45, longitude: 127.25 },
      work: { latitude: 36.46, longitude: 127.26 },
      homeStops: [],
      workStops: [],
      routeStopsOf: {},
    });
    assert.deepEqual(out, []);
  });
});

describe('reverseSegments / counterpartStop', () => {
  it('finds the same-name stop across the road', () => {
    const c = counterpartStop(loop(), W1, [W1x]);
    assert.equal(c?.stationId, 'W1x');
    assert.equal(c?.stopNo, 'NW1x'); // known 정보 사용
    assert.equal(counterpartStop(loop(), stop('Q', '없는정류장', 36.33, 127.43)), null);
  });

  it('reverses a bus trip to the opposite-side stops and recomputes legs', () => {
    const morning = suggestAutoRoutes(baseInput()).find((c) => c.label === '311·613번 버스')!;
    const [seg] = reverseSegments(morning.segments, baseInput().routeStopsOf, [H1x, W1x]) as BusSegment[];
    assert.equal(seg.board.stationId, 'W1x');
    assert.equal(seg.alight.stationId, 'H1x');
    assert.equal(seg.legs?.['311']?.stops, 3);
    assert.deepEqual([...seg.routes].sort(), ['311', '613']);
  });

  it('keeps the same stops when no counterpart is known', () => {
    const morning = suggestAutoRoutes(baseInput()).find((c) => c.label === '311·613번 버스')!;
    const [seg] = reverseSegments(morning.segments) as BusSegment[];
    assert.equal(seg.board.stationId, 'W1');
    assert.equal(seg.alight.stationId, 'H1');
  });

  it('reverses order and swaps stations for multi-segment trips', () => {
    const tr = suggestAutoRoutes(baseInput()).find((c) => c.label === '701번 → 1호선')!;
    const rev = reverseSegments(tr.segments);
    assert.equal(rev[0].mode, 'subway');
    assert.equal((rev[0] as SubwaySegment).board.name, '대전역');
    assert.equal((rev[0] as SubwaySegment).alight.name, '탄방');
    assert.equal(rev[1].mode, 'bus');
    assert.equal((rev[1] as BusSegment).alight.stationId, 'H1');
  });

  it('pairs the evening trip with the same routes', () => {
    const input = baseInput();
    const morning = suggestAutoRoutes(input).find((c) => c.label === '311·613번 버스')!;
    const evenings = suggestAutoRoutes({ ...input, home: WORK, work: HOME, homeStops: input.workStops, workStops: input.homeStops });
    const seg = pairEvening(morning, evenings, input.routeStopsOf) as BusSegment[];
    assert.equal(seg.length, 1);
    assert.equal(seg[0].board.stationId, 'W1x');
    assert.equal(seg[0].alight.stationId, 'H1x');
  });
});
