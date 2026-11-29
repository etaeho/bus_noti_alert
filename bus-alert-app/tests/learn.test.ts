import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  addRideSample,
  analyzeWalkTrack,
  combineUncertainty,
  departureUncertainty,
  detectBusPassed,
  estimateRide,
  rideUncertainty,
  updateWalkSpeed,
  walkSpeedFromTrack,
  walkUncertainty,
  type TrackPoint,
} from '../src/core/learn';
import type { RideStats } from '../src/core/trip.types';
import type { UnifiedArrival } from '../src/core/types';

const DAY = 24 * 3600 * 1000;
/** 로컬 시각 (timeBucket 이 로컬 시간을 쓰므로) */
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();

function statsOf(xs: { sec: number; at: number }[]): RideStats {
  let s: RideStats | undefined;
  for (const x of xs) s = addRideSample(s, x);
  return s!;
}

describe('addRideSample', () => {
  it('appends and keeps samples sorted by time', () => {
    const s = statsOf([{ sec: 600, at: at(3, 8) }, { sec: 620, at: at(2, 8) }]);
    assert.deepEqual(s.samples.map((x) => x.sec), [620, 600]);
  });

  it('rejects outliers (>3x or <1/3 median) only once 5 samples exist', () => {
    const base = [600, 610, 590, 620, 605].map((sec, i) => ({ sec, at: at(1 + i, 8) }));
    // 4개일 때는 큰 값도 받아들인다
    const four = statsOf(base.slice(0, 4));
    assert.equal(addRideSample(four, { sec: 2400, at: at(9, 8) }).samples.length, 5);
    const five = statsOf(base);
    assert.equal(addRideSample(five, { sec: 1900, at: at(9, 8) }).samples.length, 5, '>3x rejected');
    assert.equal(addRideSample(five, { sec: 150, at: at(9, 8) }).samples.length, 5, '<1/3 rejected');
    assert.equal(addRideSample(five, { sec: 1500, at: at(9, 8) }).samples.length, 6, '2.5x accepted');
    assert.equal(addRideSample(undefined, { sec: 5, at: at(9, 8) }).samples.length, 0, 'nonsense rejected');
    assert.equal(addRideSample(undefined, { sec: NaN, at: at(9, 8) }).samples.length, 0);
  });

  it('keeps the 40 newest samples', () => {
    const s = statsOf(Array.from({ length: 50 }, (_, i) => ({ sec: 600 + i, at: at(1, 8) + i * 60_000 })));
    assert.equal(s.samples.length, 40);
    assert.equal(s.samples[0].sec, 610);
    assert.equal(s.samples[39].sec, 649);
  });

  it('does not mutate the input', () => {
    const s = statsOf([{ sec: 600, at: at(1, 8) }]);
    addRideSample(s, { sec: 700, at: at(2, 8) });
    assert.equal(s.samples.length, 1);
  });
});

describe('estimateRide', () => {
  it('returns null without samples', () => {
    assert.equal(estimateRide(undefined, at(10, 8)), null);
    assert.equal(estimateRide({ samples: [] }, at(10, 8)), null);
  });

  it('uses the same time bucket (am-peak vs night differ)', () => {
    const am = [1500, 1440, 1560, 1520].map((sec, i) => ({ sec, at: at(2 + i, 8) }));
    const night = [900, 880, 920].map((sec, i) => ({ sec, at: at(2 + i, 23) }));
    const s = statsOf([...am, ...night]);
    const eAm = estimateRide(s, at(10, 8, 15))!;
    const eNight = estimateRide(s, at(10, 22, 30))!;
    assert.equal(eAm.basis, 'learned');
    assert.equal(eAm.sec, 1510);
    assert.ok(eAm.bucketOnly);
    assert.equal(eNight.sec, 900);
    assert.ok(eNight.bucketOnly);
    assert.ok(eAm.spreadSec >= 30 && eAm.spreadSec < 200, `spread ${eAm.spreadSec}`);
  });

  it('falls back to all samples when the bucket has fewer than 3', () => {
    const s = statsOf([
      { sec: 1500, at: at(2, 8) },
      { sec: 1500, at: at(3, 8) },
      { sec: 1500, at: at(4, 8) },
      { sec: 600, at: at(4, 13) },
    ]);
    const e = estimateRide(s, at(10, 13))!;
    assert.equal(e.bucketOnly, false);
    assert.equal(e.n, 4);
    assert.equal(e.sec, 1500);
  });

  it('weights recent samples (last 14 days) more', () => {
    const now = at(28, 8);
    const old = [1200, 1210, 1190, 1205, 1195].map((sec, i) => ({ sec, at: now - 60 * DAY + i * 60_000 }));
    const recent = [900, 910, 890].map((sec, i) => ({ sec, at: now - (i + 1) * DAY }));
    const s = statsOf([...old, ...recent]);
    const e = estimateRide(s, now)!;
    // 가중치 없이 8개 중앙값이면 ~1192
    assert.ok(Math.abs(e.sec - 900) <= 20, `got ${e.sec}`);
  });

  it('widens spread with few samples', () => {
    const one = estimateRide(statsOf([{ sec: 1000, at: at(2, 8) }]), at(3, 8))!;
    assert.equal(one.sec, 1000);
    assert.equal(one.spreadSec, 200);
  });
});

// ───── 걷는 속도 ─────
const M_PER_DEG_LAT = 111_195;
const START = { latitude: 36.35, longitude: 127.4 };
/** 북쪽으로 north m 이동한 점 */
const pt = (north: number, t: number, accuracy = 8, east = 0): TrackPoint => ({
  latitude: START.latitude + north / M_PER_DEG_LAT,
  longitude: START.longitude + east / (M_PER_DEG_LAT * Math.cos((START.latitude * Math.PI) / 180)),
  at: t,
  accuracy,
});

/** distM 을 sec 동안 5초 간격으로 걸은 기록, t0 부터, north0 에서 시작 */
function walk(north0: number, distM: number, sec: number, t0: number): TrackPoint[] {
  const out: TrackPoint[] = [];
  const n = Math.round(sec / 5);
  for (let i = 0; i <= n; i++) out.push(pt(north0 + (distM * i) / n, t0 + i * 5000));
  return out;
}

/** 한자리에서 sec 동안 (±3 m 흔들림) */
function stay(north: number, sec: number, t0: number): TrackPoint[] {
  const out: TrackPoint[] = [];
  for (let t = 5; t < sec; t += 5) out.push(pt(north + ((t / 5) % 2 ? 3 : -3), t0 + t * 1000, 10, (t / 5) % 3 - 1));
  return out;
}

describe('walkSpeedFromTrack', () => {
  const T0 = at(10, 8);

  it('400 m in 5 min ≈ 4.8 km/h', () => {
    const kmh = walkSpeedFromTrack(walk(0, 400, 300, T0))!;
    assert.ok(Math.abs(kmh - 4.8) < 0.05, `got ${kmh}`);
  });

  it('excludes a 3-minute stationary pause', () => {
    const track = [
      ...walk(0, 200, 150, T0),
      ...stay(200, 180, T0 + 150_000),
      ...walk(200, 200, 150, T0 + 330_000),
    ];
    const r = analyzeWalkTrack(track)!;
    assert.ok(r.pausedSec >= 170, `paused ${r.pausedSec}`);
    // 흔들림이 경로에 조금 섞여도 4.8 근처
    assert.ok(Math.abs(r.kmh - 4.8) < 0.3, `got ${r.kmh}`);
  });

  it('keeps a short traffic-light wait in the walking time', () => {
    const track = [
      ...walk(0, 200, 150, T0),
      ...stay(200, 40, T0 + 150_000),
      ...walk(200, 200, 150, T0 + 190_000),
    ];
    const r = analyzeWalkTrack(track)!;
    assert.equal(r.pausedSec, 0);
    // 400 m / 340 s ≈ 4.24 km/h (+ 흔들림 약간)
    assert.ok(r.kmh > 4.1 && r.kmh < 4.6, `got ${r.kmh}`);
  });

  it('ignores poor-accuracy points', () => {
    const track = walk(0, 400, 300, T0);
    for (let i = 1; i < 20; i += 3) track.push(pt(800, T0 + i * 15_000 + 2000, 200, 300));
    const kmh = walkSpeedFromTrack(track)!;
    assert.ok(Math.abs(kmh - 4.8) < 0.05, `got ${kmh}`);
  });

  it('drops a GPS jump (vehicle-speed segment)', () => {
    const track = walk(0, 400, 300, T0);
    track.splice(20, 0, pt(150, T0 + 97_500, 20, 120)); // 2.5초 만에 ~120 m 옆으로 튐
    const kmh = walkSpeedFromTrack(track)!;
    assert.ok(Math.abs(kmh - 4.8) < 0.3, `got ${kmh}`);
  });

  it('returns null for a too-short path', () => {
    assert.equal(walkSpeedFromTrack(walk(0, 120, 90, T0)), null);
    assert.equal(walkSpeedFromTrack([pt(0, T0)]), null);
    assert.equal(walkSpeedFromTrack([]), null);
  });

  it('returns null outside 2.5–7 km/h', () => {
    assert.equal(walkSpeedFromTrack(walk(0, 400, 60, T0)), null, '24 km/h (vehicle)');
    assert.equal(walkSpeedFromTrack(walk(0, 300, 600, T0)), null, '1.8 km/h');
  });
});

describe('updateWalkSpeed', () => {
  it('smooths with alpha 0.3', () => {
    assert.ok(Math.abs(updateWalkSpeed(4.5, 5.5) - 4.8) < 1e-9);
    assert.ok(Math.abs(updateWalkSpeed(4.5, 3.5) - 4.2) < 1e-9);
  });
  it('clamps to 3–6.5', () => {
    assert.equal(updateWalkSpeed(6.4, 7), 6.5);
    assert.equal(updateWalkSpeed(3.1, 2.5), 3);
    assert.equal(updateWalkSpeed(8, null), 6.5);
    assert.equal(updateWalkSpeed(4.2, null), 4.2);
    assert.equal(updateWalkSpeed(NaN, 5), 4.65);
  });
});

describe('uncertainty', () => {
  it('combines independent parts by root-sum-square', () => {
    assert.equal(combineUncertainty([30, 40]), 50);
    assert.equal(combineUncertainty([]), 0);
    assert.equal(combineUncertainty([60]), 60);
    assert.equal(combineUncertainty([30, NaN, -40]), 50);
    // 단순 합보다 작고, 가장 큰 항보다 크거나 같다
    const parts = [45, 120, 30];
    const c = combineUncertainty(parts);
    assert.ok(c < 195 && c >= 120);
  });
  it('typical parts', () => {
    assert.equal(walkUncertainty(600), 90);
    assert.equal(walkUncertainty(600, true), 60);
    assert.equal(walkUncertainty(30), 10);
    assert.equal(walkUncertainty(0), 0);
    assert.equal(departureUncertainty('realtime', 300), 60);
    assert.equal(departureUncertainty('realtime', 9999), 300);
    assert.equal(departureUncertainty('realtime', 300, 'subway'), 20);
    assert.equal(departureUncertainty('timetable', 0, 'subway'), 60);
    assert.equal(departureUncertainty('timetable'), 180);
    assert.equal(departureUncertainty('estimate', 1200), 600);
    assert.equal(rideUncertainty(1200, 'measured'), 120);
    assert.equal(rideUncertainty(1200, 'learned', { spreadSec: 75 }), 75);
    assert.equal(rideUncertainty(1200, 'learned'), 180);
    assert.equal(rideUncertainty(1200, 'timetable', { mode: 'subway' }), 60);
    assert.equal(rideUncertainty(1200, 'estimate'), 300);
  });
});

describe('detectBusPassed', () => {
  const a = (p: Partial<UnifiedArrival>): UnifiedArrival => ({
    regionLabel: '대전', stopName: '명석고등학교', stopNo: '11690', routeNo: '311', arrSec: 60,
    prevStationCnt: '1', vehicleType: '', vehicleIdOrPlate: '', extraInfo: '', ...p,
  });
  const t0 = at(10, 8);
  const t1 = t0 + 60_000;

  it('detects by plate disappearing', () => {
    const r = detectBusPassed([a({ vehicleIdOrPlate: '대전75자1234', arrSec: 40 })], [a({ vehicleIdOrPlate: '대전75자5678', arrSec: 600 })], '311', t0, t1);
    assert.deepEqual(r, { routeNo: '311', vehicle: '대전75자1234', passedAt: t0 + 40_000 });
  });
  it('not passed while the same bus is still coming', () => {
    assert.equal(detectBusPassed([a({ vehicleIdOrPlate: 'A', arrSec: 100 })], [a({ vehicleIdOrPlate: 'A', arrSec: 40 })], '311', t0, t1), null);
  });
  it('detects by arrival time jump without plate', () => {
    assert.ok(detectBusPassed([a({ arrSec: 50 })], [a({ arrSec: 540 })], '311', t0, t1));
    assert.ok(detectBusPassed([a({ arrSec: 50 })], [], '311', t0, t1));
    assert.equal(detectBusPassed([a({ arrSec: 90 })], [a({ arrSec: 40 })], '311', t0, t1), null);
  });
  it('ignores far buses and other routes', () => {
    assert.equal(detectBusPassed([a({ arrSec: 400 })], [], '311', t0, t1), null);
    assert.equal(detectBusPassed([a({ routeNo: '102', arrSec: 30 })], [], '311', t0, t1), null);
  });
});
