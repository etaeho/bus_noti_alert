import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CAR_OVERHEAD_SEC } from '../src/core/commute';
import { holidayErrorText, locdateToKey, parseHolidayResponse } from '../src/core/holidays';
import { planAllModes } from '../src/core/modes';
import { isWeekdaysOnly, skipForHoliday } from '../src/core/schedule';
import { parseTmapError, parseTmapRoute, tmapCacheKey, tmapErrorText, tmapRouteBody } from '../src/core/tmap';
import { PARK_RIDE_SEC, driveTime } from '../src/core/trip';
import type { BusSegment, SubwaySegment, Trip } from '../src/core/trip.types';

// ── TMAP ──
describe('TMAP 응답 해석', () => {
  it('features[0].properties.totalTime · totalDistance', () => {
    const json = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [127.43, 36.33] }, properties: { totalDistance: 6543, totalTime: 1080, totalFare: 0, taxiFare: 9000, index: 0, pointIndex: 0, pointType: 'S' } },
        { type: 'Feature', geometry: { type: 'LineString', coordinates: [] }, properties: { index: 1, distance: 100, time: 20 } },
      ],
    };
    assert.deepEqual(parseTmapRoute(json), { sec: 1080, distanceM: 6543 });
  });
  it('문자열 숫자 · 첫 feature 에 없으면 다음 feature', () => {
    assert.deepEqual(parseTmapRoute({ features: [{ properties: {} }, { properties: { totalTime: '600.4', totalDistance: '3000' } }] }), { sec: 600, distanceM: 3000 });
  });
  it('형식이 다르면 null', () => {
    assert.equal(parseTmapRoute(null), null);
    assert.equal(parseTmapRoute({}), null);
    assert.equal(parseTmapRoute({ features: 'x' }), null);
    assert.equal(parseTmapRoute({ features: [{ properties: { totalTime: 'abc' } }] }), null);
    assert.equal(parseTmapRoute({ error: { id: '401', category: 'gw', code: 'INVALID_API_KEY', message: 'Invalid' } }), null);
  });
  it('오류 응답 · 안내 문구', () => {
    const e = parseTmapError({ error: { id: '401', category: 'gw', code: 'INVALID_API_KEY', message: 'Invalid appKey' } });
    assert.deepEqual(e, { code: 'INVALID_API_KEY', message: 'Invalid appKey' });
    assert.match(tmapErrorText(401, e), /키가 올바르지 않거나/);
    assert.match(tmapErrorText(429, null), /사용량/);
    assert.match(tmapErrorText(500, null), /500/);
  });
  it('요청 본문: X = 경도, Y = 위도, WGS84GEO', () => {
    const b = tmapRouteBody({ latitude: 36.35, longitude: 127.45 }, { latitude: 36.33, longitude: 127.43 });
    assert.equal(b.startX, '127.45');
    assert.equal(b.startY, '36.35');
    assert.equal(b.endX, '127.43');
    assert.equal(b.reqCoordType, 'WGS84GEO');
    assert.equal(b.searchOption, '0');
  });
  it('캐시 키: 약 100m 안은 같은 키', () => {
    const a = tmapCacheKey({ latitude: 36.35012, longitude: 127.45021 }, { latitude: 36.33, longitude: 127.43 });
    const b = tmapCacheKey({ latitude: 36.35031, longitude: 127.44989 }, { latitude: 36.33, longitude: 127.43 });
    const c = tmapCacheKey({ latitude: 36.352, longitude: 127.45 }, { latitude: 36.33, longitude: 127.43 });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

// ── 실시간 운전 시간 → planner ──
const HOME = { latitude: 36.3561, longitude: 127.4552, name: '집' };
const OFFICE = { latitude: 36.3512, longitude: 127.3851, name: '회사' };
const busSeg: BusSegment = {
  mode: 'bus',
  board: { region: 'daejeon', cityCode: '25', stopNo: '11690', stopName: '명석고등학교', stationId: 'B1', latitude: 36.354073, longitude: 127.45417 },
  alight: { region: 'daejeon', cityCode: '25', stopNo: '21150', stopName: '판암역', stationId: 'B9', latitude: 36.3252, longitude: 127.4592 },
  routes: ['311'],
};
const subwaySeg: SubwaySegment = {
  mode: 'subway',
  region: 'daejeon',
  lineId: 'daejeon-1',
  board: { id: 'DJ101', name: '판암', lineId: 'daejeon-1', order: 0, latitude: 36.3245, longitude: 127.46 },
  alight: { id: 'DJ113', name: '시청', lineId: 'daejeon-1', order: 10, latitude: 36.3505, longitude: 127.387 },
};
const trip: Trip = {
  id: 't1', kind: 'work', label: '출근길', enabled: true, origin: HOME, destination: OFFICE,
  segments: [busSeg, subwaySeg], walkSpeedKmh: 4.5, hasCar: true,
  windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days: [1, 2, 3, 4, 5],
  originRadiusM: 150, createdAt: 0,
};
const NOW = new Date(2026, 10, 30, 7, 40, 0).getTime();
const data = [
  { departures: [{ line: '311', inSec: 600, source: 'realtime' as const }], rideSec: {} },
  { departures: [{ line: '반석행', inSec: 1800, source: 'timetable' as const }], rideSec: { 반석행: 1260 }, rideBasis: { 반석행: 'timetable' as const } },
];

describe('실시간 운전 시간 override', () => {
  it('driveTime: override 가 있으면 + 준비 6분, 오차 ±10% (최소 1분)', () => {
    assert.deepEqual(driveTime(1200, () => 9999), { sec: 1200 + CAR_OVERHEAD_SEC, unc: 120, live: true });
    assert.equal(driveTime(300, () => 9999).unc, 60);
    const est = driveTime(null, () => 1500);
    assert.equal(est.sec, 1500);
    assert.equal(est.live, false);
    assert.equal(driveTime(Number.NaN, () => 1500).live, false);
  });
  it('planCar / planTrip.car 가 TMAP 시간을 씀', () => {
    const plans = planAllModes({ now: NOW, from: HOME, trip, data, driveSecOverride: { car: 1500 } });
    const sec = 1500 + CAR_OVERHEAD_SEC;
    assert.equal(plans.car?.best?.arriveAt, NOW + sec * 1000);
    assert.equal(plans.car?.best?.uncertaintySec, 150);
    assert.equal(plans.car?.best?.estimated, false);
    assert.match(plans.car?.best?.steps[0].title ?? '', /실시간 교통/);
    assert.equal(plans.transit.car?.sec, sec);
  });
  it('역까지 차: parkRide override 로 운전 단계', () => {
    const plans = planAllModes({ now: NOW, from: HOME, trip, data, driveSecOverride: { parkRide: 420 } });
    const drive = plans.parkRide?.best?.steps[0];
    assert.equal(drive?.kind, 'drive');
    assert.equal(((drive?.endAt ?? 0) - NOW) / 1000, 420 + CAR_OVERHEAD_SEC);
    assert.match(drive?.title ?? '', /실시간 교통/);
    assert.ok(PARK_RIDE_SEC > 0);
  });
  it('override 가 없으면 예전과 같음 (추정)', () => {
    const a = planAllModes({ now: NOW, from: HOME, trip, data });
    const b = planAllModes({ now: NOW, from: HOME, trip, data, driveSecOverride: {} });
    assert.deepEqual(a, b);
    assert.match(a.car?.best?.steps[0].title ?? '', /추정/);
  });
});

// ── 공휴일 ──
describe('특일정보 응답 해석', () => {
  const ok = (item: unknown) => ({ response: { header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { items: { item }, numOfRows: 50, pageNo: 1, totalCount: 1 } } });

  it('locdate 20261225 → 2026-12-25', () => {
    assert.equal(locdateToKey(20261225), '2026-12-25');
    assert.equal(locdateToKey('20260101'), '2026-01-01');
    assert.equal(locdateToKey('2026-12-25'), null);
    assert.equal(locdateToKey(20261340), null);
  });
  it('item 이 객체 하나', () => {
    const r = parseHolidayResponse(ok({ dateKind: '01', dateName: '기독탄신일', isHoliday: 'Y', locdate: 20261225, seq: 1 }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.dates, ['2026-12-25']);
    assert.equal(r.names['2026-12-25'], '기독탄신일');
  });
  it('item 배열 · isHoliday N 은 제외 · 정렬 · 중복 제거', () => {
    const r = parseHolidayResponse(
      JSON.stringify(
        ok([
          { dateName: '추석', isHoliday: 'Y', locdate: 20260925 },
          { dateName: '추석', isHoliday: 'Y', locdate: 20260924 },
          { dateName: '추석', isHoliday: 'Y', locdate: 20260924 },
          { dateName: '국군의 날', isHoliday: 'N', locdate: 20261001 },
          { dateName: '대체공휴일', isHoliday: 'Y', locdate: '20260928' },
        ]),
      ),
    );
    assert.deepEqual(r.dates, ['2026-09-24', '2026-09-25', '2026-09-28']);
  });
  it('공휴일 없는 달: items 가 빈 문자열', () => {
    const r = parseHolidayResponse({ response: { header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { items: '', totalCount: 0 } } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.dates, []);
  });
  it('미승인 XML · 오류 코드', () => {
    const xml =
      '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>';
    const r = parseHolidayResponse(xml);
    assert.equal(r.ok, false);
    assert.equal(r.code, '30');
    assert.match(holidayErrorText(r.code, r.message), /승인되지 않았어요/);
    const bad = parseHolidayResponse({ response: { header: { resultCode: '22', resultMsg: 'LIMITED NUMBER OF SERVICE REQUESTS EXCEEDS ERROR.' } } });
    assert.equal(bad.ok, false);
    assert.match(holidayErrorText(bad.code, bad.message), /한도/);
    assert.equal(parseHolidayResponse('Forbidden').ok, false);
    assert.match(holidayErrorText('403', 'HTTP 403'), /승인되지 않았어요/);
  });
});

describe('공휴일 알림 건너뛰기', () => {
  const win = (days: Trip['days']) => ({ windowStart: { hour: 7, minute: 0 }, windowEnd: { hour: 9, minute: 0 }, days });
  const holidays = ['2026-12-25'];
  // 2026-12-25 는 금요일
  const xmas = new Date(2026, 11, 25, 7, 30);

  it('평일만 반복', () => {
    assert.equal(isWeekdaysOnly([1, 2, 3, 4, 5]), true);
    assert.equal(isWeekdaysOnly([1, 3]), true);
    assert.equal(isWeekdaysOnly([]), false);
    assert.equal(isWeekdaysOnly([1, 2, 3, 4, 5, 6]), false);
  });
  it('평일 경로는 공휴일에 건너뜀', () => {
    assert.equal(skipForHoliday(win([1, 2, 3, 4, 5]), xmas, holidays), true);
  });
  it('공휴일이 아니거나 목록이 비면 그대로', () => {
    assert.equal(skipForHoliday(win([1, 2, 3, 4, 5]), new Date(2026, 11, 24, 7, 30), holidays), false);
    assert.equal(skipForHoliday(win([1, 2, 3, 4, 5]), xmas, []), false);
  });
  it('매일 · 주말 포함 경로는 공휴일에도 알림', () => {
    assert.equal(skipForHoliday(win([]), xmas, holidays), false);
    assert.equal(skipForHoliday(win([0, 1, 2, 3, 4, 5, 6]), xmas, holidays), false);
    assert.equal(skipForHoliday(win([5, 6]), xmas, holidays), false);
  });
  it('자정을 넘는 시간대는 시작한 날 기준', () => {
    const night = { windowStart: { hour: 23, minute: 0 }, windowEnd: { hour: 1, minute: 0 }, days: [1, 2, 3, 4] as Trip['days'] };
    // 12-24(목) 23시에 시작한 회차 → 12-25 00:30 이어도 시작한 날(24일)은 공휴일 아님
    assert.equal(skipForHoliday(night, new Date(2026, 11, 25, 0, 30), holidays), false);
  });
});
