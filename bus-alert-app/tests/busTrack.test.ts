import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  needsBusPoll,
  newBusTrack,
  stepBusTrack,
  stopsFromOrd,
  userSpeedKmh,
  vehicleGapM,
  type BusFix,
  type BusTrackEvent,
  type BusTrackInput,
  type BusTrackState,
  type VehiclePos,
} from '../src/core/busTrack';
import type { LatLng } from '../src/core/trip.types';

/**
 * 합성 시나리오: 동서로 곧은 길 (x m 동쪽, y m 북쪽).
 *  - 탑승 정류장 x=0 (순번 10), 하차 정류장 x=3000 (순번 15), 그다음 x=3600 (16)
 *  - 사용자: 0~240초 x=-300 → 0 걸음, 510초까지 정류장에서 기다림, 그 뒤 버스 A 와 함께 30km/h
 *  - 버스 A(311 · '대전75자1001'): 480초에 정류장 도착, 30초 정차 후 8.33m/s, 하차 정류장에서 20초 정차
 *  - 버스 위치는 10초 늦게 온다 (TAGO 지연 가정)
 *  - 내 위치는 30초마다, 감시 틱도 30초마다
 */
const T0 = new Date(2026, 10, 2, 8, 0).getTime();
const LAT0 = 36.35;
const LNG0 = 127.38;
const BUS_MPS = 30 / 3.6;
const LAG_S = 10;

function pos(x: number, y = 0): LatLng {
  return { latitude: LAT0 + y / 110_574, longitude: LNG0 + x / (111_320 * Math.cos((LAT0 * Math.PI) / 180)) };
}

const BOARD = pos(0);
const ALIGHT = pos(3000);
const BOARD_ARRIVE_S = 480;
const BOARD_LEAVE_S = 510;
const ALIGHT_ARRIVE_S = BOARD_LEAVE_S + 3000 / BUS_MPS; // 870
const ALIGHT_LEAVE_S = ALIGHT_ARRIVE_S + 20;

/** 버스 A 의 실제 x (초 → m) */
function busAX(s: number): number {
  if (s < BOARD_ARRIVE_S) return -(BOARD_ARRIVE_S - s) * BUS_MPS;
  if (s < BOARD_LEAVE_S) return 0;
  const x = (s - BOARD_LEAVE_S) * BUS_MPS;
  if (x < 3000) return x;
  if (s < ALIGHT_LEAVE_S) return 3000;
  return 3000 + (s - ALIGHT_LEAVE_S) * BUS_MPS;
}

function node(x: number): { nodeId: string; nodeOrd: number } {
  if (x < 0) return { nodeId: 'S_prev', nodeOrd: 9 };
  if (x < 3000) return { nodeId: 'S_board', nodeOrd: 10 };
  if (x < 3600) return { nodeId: 'S_alight', nodeOrd: 15 };
  return { nodeId: 'S_next', nodeOrd: 16 };
}

function vehicle(vehicleno: string, routeNo: string, x: number, y = 0): VehiclePos {
  return { vehicleno, routeNo, ...pos(x, y), ...node(x) };
}

interface Scenario {
  /** 사용자 위치 (초 → [x, y]) */
  user(s: number): [number, number];
  /** 이 시각 조회하면 받는 차량들 */
  vehicles(s: number): VehiclePos[];
  alight?: BusTrackInput['alight'];
  board?: LatLng | null;
  untilS?: number;
}

interface RunResult {
  state: BusTrackState;
  events: { s: number; event: BusTrackEvent }[];
  polls: number[];
}

function run(sc: Scenario): RunResult {
  let state = newBusTrack(T0);
  let lastPollAt = 0;
  const fixes: BusFix[] = [];
  const events: RunResult['events'] = [];
  const polls: number[] = [];
  const alight = sc.alight ?? { stationId: 'S_alight', point: ALIGHT };
  for (let s = 0; s <= (sc.untilS ?? 1200); s += 30) {
    const now = T0 + s * 1000;
    const [x, y] = sc.user(s);
    fixes.push({ ...pos(x, y), at: now, accuracy: 10 });
    while (fixes.length > 12) fixes.shift();
    let vehicles: VehiclePos[] | null = null;
    if (needsBusPoll(state, { now, fixes, lastPollAt, alight: alight.point })) {
      vehicles = sc.vehicles(s);
      lastPollAt = now;
      polls.push(s);
    }
    const r = stepBusTrack(state, { now, fixes, vehicles, board: sc.board === undefined ? BOARD : sc.board, alight });
    state = r.state;
    if (r.event) events.push({ s, event: r.event });
  }
  return { state, events, polls };
}

/** 정상 승차: 걸어서 정류장 → 기다림 → 버스 A → 하차 정류장에서 내려 북쪽으로 걸음 */
function rideUser(alightS = ALIGHT_ARRIVE_S + 6, alightX = 3000) {
  return (s: number): [number, number] => {
    if (s < 240) return [-300 + (s / 240) * 300, 0];
    if (s < BOARD_LEAVE_S) return [0, 0];
    if (s < alightS) return [busAX(s), 0];
    return [alightX, (s - alightS) * 1.3];
  };
}

const busA = (s: number) => vehicle('대전75자1001', '311', busAX(s - LAG_S));
/** 같은 노선의 멀리 있는 다른 버스 */
const farBus = (s: number) => vehicle('대전75자2002', '311', -4000 + s * BUS_MPS * 0.2, 0);

describe('busTrack helpers', () => {
  it('userSpeedKmh from fixes ≥20 s apart', () => {
    const fx: BusFix[] = [
      { ...pos(0), at: T0 },
      { ...pos(250), at: T0 + 30_000 },
    ];
    const v = userSpeedKmh(fx, T0 + 30_000)!;
    assert.ok(Math.abs(v - 30) < 0.5, String(v));
    assert.equal(userSpeedKmh(fx, T0 + 200_000), null);
  });

  it('vehicleGapM measures distance to my recent path (lag tolerant)', () => {
    const fx: BusFix[] = [
      { ...pos(0), at: T0 },
      { ...pos(250), at: T0 + 30_000 },
    ];
    // 10초 늦은 버스 위치 x=167 → 선분 위
    assert.ok(vehicleGapM(pos(167), fx, T0 + 30_000) < 1);
    assert.ok(Math.abs(vehicleGapM(pos(167, 100), fx, T0 + 30_000) - 100) < 2);
    // 25초 넘은 위치는 비교하지 않음 (창 앞 끝은 보간: 30초 시점에서 보면 x=42 부터)
    assert.ok(vehicleGapM(pos(0), fx, T0 + 70_000) === Infinity);
    assert.ok(Math.abs(vehicleGapM(pos(0), fx, T0 + 30_000) - 250 / 6) < 2);
  });
});

describe('stepBusTrack — boarding', () => {
  it('detects boarding the bus I ride with (two matches ≥60 s apart)', () => {
    const r = run({ user: rideUser(), vehicles: (s) => [farBus(s), busA(s)], untilS: 700 });
    const b = r.events.find((e) => e.event === 'boarded');
    assert.ok(b, JSON.stringify(r.events));
    assert.equal(r.state.phase, 'boarded');
    assert.equal(r.state.vehicleno, '대전75자1001');
    assert.equal(r.state.routeNo, '311');
    // 첫 일치 540초, 확정 600초
    assert.equal(b.s, 600);
    // 탑승 시각 = 정류장에 마지막으로 있던 위치 (510초) — 실제 출발 510초
    assert.equal(r.state.boardedAt, T0 + BOARD_LEAVE_S * 1000);
    assert.equal(r.state.boardOrd, 10);
  });

  it('makes no bus-location calls while walking or waiting at the stop', () => {
    const r = run({ user: rideUser(), vehicles: (s) => [busA(s)], untilS: 700 });
    assert.ok(r.polls.length > 0);
    assert.ok(r.polls[0] > BOARD_LEAVE_S, `first poll at ${r.polls[0]}`);
  });

  it('rejects a bus that passes the stop while I wait (I am not moving)', () => {
    // 버스 C(102) 가 300~400초에 정류장을 지나감, 나는 계속 정류장에 서 있음
    const busC = (s: number) => vehicle('대전75자3003', '102', (s - 330) * BUS_MPS);
    const r = run({ user: (s) => (s < 240 ? [-300 + (s / 240) * 300, 0] : [0, 0]), vehicles: (s) => [busC(s)], untilS: 900 });
    assert.equal(r.events.length, 0);
    assert.equal(r.state.phase, 'approach');
    assert.equal(r.state.candidate, undefined);
    assert.equal(r.polls.length, 0);
  });

  it('rejects a vehicle that is next to me only once (wrong vehicle), then picks the right one', () => {
    // 버스 B(같은 노선 다른 차량): 540초에는 바로 옆, 그 뒤 x=250 에 멈춤
    const busB = (s: number) => vehicle('대전75자4004', '311', s <= 540 ? busAX(s) : 250);
    const r = run({ user: rideUser(), vehicles: (s) => [busB(s), busA(s)], untilS: 800 });
    const b = r.events.find((e) => e.event === 'boarded');
    assert.ok(b);
    assert.equal(r.state.vehicleno, '대전75자1001');
    // B 후보는 600초에 버려지고 A 가 600초에 후보 → 660초 확정
    assert.equal(b.s, 660);
  });

  it('does not board when I drive alongside a bus only briefly (car next to bus)', () => {
    // 나는 차로 50km/h, 버스는 30km/h → 금방 멀어짐
    const r = run({
      user: (s) => (s < 240 ? [-300 + (s / 240) * 300, 0] : s < BOARD_LEAVE_S ? [0, 0] : [(s - BOARD_LEAVE_S) * (50 / 3.6), 0]),
      vehicles: (s) => [busA(s)],
      untilS: 900,
    });
    assert.equal(r.events.some((e) => e.event === 'boarded'), false);
  });
});

describe('stepBusTrack — alighting', () => {
  it('alights when the bus reaches my alight stop and I am there', () => {
    const r = run({ user: rideUser(), vehicles: (s) => [busA(s)] });
    const a = r.events.find((e) => e.event === 'alighted');
    assert.ok(a, JSON.stringify(r.events));
    assert.equal(r.state.phase, 'alighted');
    assert.equal(r.state.alightBy, 'stop');
    const trueAlight = T0 + (ALIGHT_ARRIVE_S + 6) * 1000;
    assert.ok(Math.abs(r.state.alightedAt! - trueAlight) <= 45_000, `${(r.state.alightedAt! - T0) / 1000}`);
    const rideSec = (r.state.alightedAt! - r.state.boardedAt!) / 1000;
    assert.ok(Math.abs(rideSec - (ALIGHT_ARRIVE_S + 6 - BOARD_LEAVE_S)) <= 45, String(rideSec));
    assert.equal(stopsFromOrd(r.state), 5);
  });

  it('alights when I walk away from the bus (got off elsewhere)', () => {
    // 2400m 지점에서 내려 북쪽으로 걸음, 하차 정류장 좌표는 모름
    const offS = BOARD_LEAVE_S + 2400 / BUS_MPS; // 798
    const r = run({
      user: rideUser(offS, 2400),
      vehicles: (s) => [busA(s)],
      alight: { stationId: 'S_unknown', point: null },
    });
    const a = r.events.find((e) => e.event === 'alighted');
    assert.ok(a, JSON.stringify(r.events));
    assert.equal(r.state.alightBy, 'apart');
    assert.ok(Math.abs(r.state.alightedAt! - (T0 + offS * 1000)) <= 30_000, `${(r.state.alightedAt! - T0) / 1000}`);
    assert.equal(stopsFromOrd(r.state), undefined);
  });

  it('stays boarded while the bus is stuck in traffic with me', () => {
    // 버스 A 가 700초부터 계속 x=1600 에 서 있고 나도 같이
    const stuckX = (s: number) => Math.min(busAX(s), s >= 700 ? busAX(700) : Infinity);
    const r = run({
      user: (s) => (s < 240 ? [-300 + (s / 240) * 300, 0] : s < BOARD_LEAVE_S ? [0, 0] : [stuckX(s), 0]),
      vehicles: (s) => [vehicle('대전75자1001', '311', stuckX(s - LAG_S))],
      untilS: 1500,
    });
    assert.equal(r.state.phase, 'boarded');
    assert.equal(r.events.some((e) => e.event === 'alighted'), false);
  });

  it('only polls the bus about once a minute mid-ride', () => {
    const r = run({ user: rideUser(), vehicles: (s) => [busA(s)] });
    const ride = r.polls.filter((s) => s > 600 && s < 760);
    // 600~760초 (하차 정류장 800m 밖) 60초 간격
    assert.deepEqual(ride, [660, 720]);
  });
});

describe('parseBusLocations (TAGO 버스위치정보)', () => {
  it('maps items and drops ones without coordinates', async () => {
    const { parseBusLocations, parseTagoResponse } = await import('../src/core/busApi');
    const body = JSON.stringify({
      response: {
        header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' },
        body: {
          items: {
            item: [
              { gpslati: 36.3501, gpslong: 127.3802, nodeid: 'DJB8001793', nodenm: '정부청사', nodeord: 12, routenm: '311', routetp: '간선버스', vehicleno: '대전75자1001' },
              { gpslati: 0, gpslong: 0, nodeid: 'DJB1', nodenm: 'x', nodeord: 3, routenm: '311', routetp: '간선버스', vehicleno: '대전75자2002' },
            ],
          },
        },
      },
    });
    const list = parseBusLocations(parseTagoResponse(body), '311');
    assert.equal(list.length, 1);
    assert.deepEqual(list[0], {
      routeNo: '311',
      vehicleno: '대전75자1001',
      latitude: 36.3501,
      longitude: 127.3802,
      nodeId: 'DJB8001793',
      nodeOrd: 12,
      nodeName: '정부청사',
    });
  });
});
