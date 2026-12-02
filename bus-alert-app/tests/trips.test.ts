import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planTrip } from '../src/core/trip';
import type { BusSegment, RideStats, SubwaySegment, Trip } from '../src/core/trip.types';
import {
  LEARN_THROTTLE_MS,
  busSegmentData,
  learnFromMeasured,
  newTrip,
  nextWindowStart,
  pickTripsForNow,
  subwayLearnedOverride,
  walkSpeedFromExit,
} from '../src/core/tripData';
import type { StopCandidate, UnifiedArrival } from '../src/core/types';

// ── 대전 좌표 ──
const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const WORK = { latitude: 36.3469, longitude: 127.4137, name: '회사' };
const GYM = { latitude: 36.3622, longitude: 127.3446, name: '헬스장' }; // 회사에서 6km+
const ACADEMY = { latitude: 36.3512, longitude: 127.3851, name: '영어학원' };

const stop = (stationId: string, stopName: string, latitude: number, longitude: number): StopCandidate => ({
  region: 'daejeon',
  cityCode: '25',
  stopNo: stationId,
  stopName,
  stationId,
  latitude,
  longitude,
});
const BOARD = stop('DJB1', '명석고등학교', 36.354073, 127.45417);
const ALIGHT = stop('DJB2', '한국폴리텍대학', 36.3475, 127.4155);

const arr = (routeNo: string, arrSec: number, prev: number, plate = ''): UnifiedArrival => ({
  regionLabel: '대전',
  stopName: '',
  stopNo: '',
  routeNo,
  arrSec,
  prevStationCnt: String(prev),
  vehicleType: '',
  vehicleIdOrPlate: plate,
  extraInfo: '',
});

function trip(over: Partial<Trip>): Trip {
  return { ...newTrip('home'), ...over };
}

// 2026-11-30 은 월요일
const at = (h: number, m = 0) => new Date(2026, 10, 30, h, m, 0).getTime();

describe('newTrip', () => {
  it('출근 기본값', () => {
    const t = newTrip('work');
    assert.equal(t.kind, 'work');
    assert.equal(t.label, '출근길');
    assert.deepEqual(t.windowStart, { hour: 6, minute: 30 });
    assert.deepEqual(t.windowEnd, { hour: 9, minute: 30 });
    assert.deepEqual(t.days, [1, 2, 3, 4, 5]);
    assert.equal(t.originRadiusM, 150);
    assert.equal(t.walkSpeedKmh, 4.5);
    assert.equal(t.hasCar, true);
    assert.equal(t.enabled, true);
    assert.equal(t.origin.name, '집');
    assert.equal(t.destination.name, '회사');
    assert.deepEqual(t.segments, []);
  });
  it('퇴근 기본값 · 라벨 지정 · id 고유', () => {
    const t = newTrip('home', ' 퇴근길(헬스장) ');
    assert.equal(t.label, '퇴근길(헬스장)');
    assert.deepEqual(t.windowStart, { hour: 17, minute: 0 });
    assert.deepEqual(t.windowEnd, { hour: 23, minute: 0 });
    assert.equal(t.origin.name, '회사');
    assert.equal(t.destination.name, '집');
    assert.notEqual(newTrip('home').id, newTrip('home').id);
  });
});

describe('pickTripsForNow', () => {
  const work = trip({ id: 'work', kind: 'work', label: '출근길', origin: HOME, destination: WORK, windowStart: { hour: 6, minute: 30 }, windowEnd: { hour: 9, minute: 30 } });
  const fromOffice = trip({ id: 'office', label: '퇴근길(회사)', origin: WORK, destination: HOME });
  const fromGym = trip({ id: 'gym', label: '퇴근길(헬스장)', origin: GYM, destination: HOME, windowStart: { hour: 19, minute: 0 } });
  const fromAcademy = trip({ id: 'academy', label: '퇴근길(학원)', origin: ACADEMY, destination: HOME, originRadiusM: 200 });
  const all = [work, fromOffice, fromGym, fromAcademy];

  it('저녁 헬스장에서는 헬스장 출발 경로가 먼저', () => {
    const ids = pickTripsForNow(all, { latitude: GYM.latitude + 0.0005, longitude: GYM.longitude }, at(21)).map((t) => t.id);
    assert.equal(ids[0], 'gym');
    assert.ok(!ids.includes('work'));
  });
  it('학원 반경 안이면 학원 경로, 그다음 3km 안 회사', () => {
    const ids = pickTripsForNow(all, { latitude: ACADEMY.latitude + 0.001, longitude: ACADEMY.longitude }, at(20)).map((t) => t.id);
    assert.equal(ids[0], 'academy');
    assert.equal(ids[1], 'office'); // 회사 ~2.6km
  });
  it('18시: 헬스장 경로는 아직 시간대 밖', () => {
    const ids = pickTripsForNow(all, { latitude: WORK.latitude, longitude: WORK.longitude }, at(18)).map((t) => t.id);
    assert.deepEqual(ids.sort(), ['academy', 'office']);
    assert.equal(pickTripsForNow(all, WORK, at(18))[0].id, 'office');
  });
  it('위치 모르면 원래 순서', () => {
    assert.deepEqual(pickTripsForNow(all, null, at(21)).map((t) => t.id), ['office', 'gym', 'academy']);
  });
  it('모두 멀면(3km 밖) 원래 순서 유지', () => {
    const far = { latitude: 36.5, longitude: 127.2 };
    assert.deepEqual(pickTripsForNow(all, far, at(21)).map((t) => t.id), ['office', 'gym', 'academy']);
  });
  it('꺼진 경로 제외', () => {
    const ids = pickTripsForNow([...all.slice(0, 2), { ...fromGym, enabled: false }, fromAcademy], GYM, at(21)).map((t) => t.id);
    assert.ok(!ids.includes('gym'));
  });
  it('열린 시간대가 없으면 다음 시작 순', () => {
    // 월 23:30 → 화 06:30 출근, 화 17:00 퇴근, 화 19:00 헬스장
    const ids = pickTripsForNow([fromGym, fromOffice, work], HOME, at(23, 30)).map((t) => t.id);
    assert.deepEqual(ids, ['work', 'office', 'gym']);
  });
  it('nextWindowStart: 금요일 밤 → 월요일', () => {
    const fri = new Date(2026, 11, 4, 22, 0).getTime();
    assert.equal(nextWindowStart(work, fri), new Date(2026, 11, 7, 6, 30).getTime());
  });
});

describe('busSegmentData', () => {
  const seg: BusSegment = { mode: 'bus', board: BOARD, alight: ALIGHT, routes: ['311', '106'] };
  const now = at(7, 40);

  it('노선 필터 · 실시간 측정이 있으면 measured', () => {
    const board = [arr('311', 300, 3, 'A'), arr('102', 60, 1), arr('106', 500, 5)];
    const alight = [arr('311', 300 + 900, 3 + 10)];
    const d = busSegmentData(seg, board, alight, now);
    assert.deepEqual(d.departures.map((x) => x.line), ['311', '106']);
    assert.equal(d.departures[0].source, 'realtime');
    assert.equal(d.departures[0].prevStops, 3);
    assert.equal(d.rideSec['311'], 900);
    assert.equal(d.rideBasis?.['311'], 'measured');
    assert.equal(d.measured['311'].stops, 10);
    assert.equal(d.measuredBoardAt['311'], now + 300_000);
    // 106: 측정도 학습도 없음 → planner 가 추정
    assert.equal(d.rideSec['106'], undefined);
  });

  it('측정 없으면 학습값 (시간대별)', () => {
    const samples = [1000, 1100, 1050].map((sec, i) => ({ sec, at: at(7, 30) - (i + 1) * 86_400_000 }));
    const s2: BusSegment = { ...seg, learned: { '106': { samples } } };
    const d = busSegmentData(s2, [arr('106', 400, 4)], [], now);
    assert.equal(d.rideBasis?.['106'], 'learned');
    assert.equal(d.rideSec['106'], 1050);
    assert.deepEqual(d.measured, {});
  });

  it('도착정보가 없는 노선도 학습값을 넘겨 다음 구간 추정에 쓴다', () => {
    const s2: BusSegment = { ...seg, learned: { '311': { samples: [{ sec: 800, at: now - 86_400_000 }] } } };
    const d = busSegmentData(s2, [], [], now);
    assert.deepEqual(d.departures, []);
    assert.equal(d.rideSec['311'], 800);
  });

  it('routes 비우면 모든 노선', () => {
    const d = busSegmentData({ ...seg, routes: [] }, [arr('102', 60, 1), arr('311', 30, 1)], [], now);
    assert.deepEqual(d.departures.map((x) => x.line), ['311', '102']);
  });

  it('planTrip 에 그대로 넘겨 계산된다', () => {
    const t = trip({ origin: HOME, destination: WORK, segments: [seg] });
    const d = busSegmentData(seg, [arr('311', 600, 5)], [arr('311', 1500, 15)], now);
    const plan = planTrip({ now, from: HOME, trip: t, data: [d] });
    assert.ok(plan.best);
    const ride = plan.best.steps.find((s) => s.kind === 'ride')!;
    assert.equal((ride.endAt - ride.startAt) / 1000, 900);
  });
});

describe('subwayLearnedOverride', () => {
  const PANAM = { id: 'DJ101', name: '판암', lineId: 'daejeon-1', order: 0, latitude: 36.3245, longitude: 127.46 };
  const CITYHALL = { id: 'DJ113', name: '시청', lineId: 'daejeon-1', order: 10, latitude: 36.3505, longitude: 127.387 };
  const seg: SubwaySegment = { mode: 'subway', region: 'daejeon', lineId: 'daejeon-1', board: PANAM, alight: CITYHALL };
  const data = { departures: [{ line: '반석행', inSec: 120, source: 'estimate' as const }], rideSec: { 반석행: 1100 }, rideBasis: { 반석행: 'estimate' as const } };
  it('표본 없으면 그대로', () => {
    assert.equal(subwayLearnedOverride(seg, data, at(8)), data);
  });
  it('표본 있으면 learned 로 덮어씀', () => {
    const d = subwayLearnedOverride({ ...seg, learned: { samples: [{ sec: 1200, at: at(8) - 86_400_000 }] } }, data, at(8));
    assert.equal(d.rideSec['반석행'], 1200);
    assert.equal(d.rideBasis?.['반석행'], 'learned');
  });
});

describe('learnFromMeasured', () => {
  const leg = { stops: 10, roadM: 0, rideSec: 900 };
  const now = at(7, 40);
  it('새 표본 추가', () => {
    const out = learnFromMeasured(undefined, { '311': leg }, { '311': now + 60_000 }, now)!;
    assert.deepEqual(out['311'].samples, [{ sec: 900, at: now + 60_000, stops: 10 }]);
  });
  it('10분 안 같은 노선은 건너뜀', () => {
    const learned: Record<string, RideStats> = { '311': { samples: [{ sec: 880, at: now - 5 * 60_000 }] } };
    assert.equal(learnFromMeasured(learned, { '311': leg }, {}, now), null);
    const later = learnFromMeasured(learned, { '311': leg }, {}, now + LEARN_THROTTLE_MS)!;
    assert.equal(later['311'].samples.length, 2);
  });
});

describe('walkSpeedFromExit', () => {
  const board = { latitude: BOARD.latitude!, longitude: BOARD.longitude! };
  // 탑승지에서 북쪽 약 333m
  const exit = { latitude: board.latitude + 0.003, longitude: board.longitude, at: at(7, 30) };
  it('직선 × 1.3 / 걸린 시간', () => {
    const kmh = walkSpeedFromExit([exit, { ...board, at: exit.at + 6 * 60_000 }], board)!;
    // 333m × 1.3 ≈ 433m / 6분 ≈ 4.3km/h
    assert.ok(kmh > 4 && kmh < 4.7, String(kmh));
  });
  it('아직 탑승지 밖이면 null', () => {
    assert.equal(walkSpeedFromExit([exit, { latitude: board.latitude + 0.0015, longitude: board.longitude, at: exit.at + 3 * 60_000 }], board), null);
  });
  it('탑승지에 처음 들어온 점까지만 (기다린 시간 제외)', () => {
    const kmh = walkSpeedFromExit(
      [exit, { ...board, at: exit.at + 6 * 60_000 }, { ...board, at: exit.at + 15 * 60_000 }],
      board,
    )!;
    assert.ok(kmh > 4 && kmh < 4.7, String(kmh));
  });
  it('너무 느리면(오래 머묾) null', () => {
    assert.equal(walkSpeedFromExit([exit, { ...board, at: exit.at + 19 * 60_000 }], board), null);
  });
});
