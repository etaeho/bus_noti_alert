import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  DAEJEON_LINE1_STATIONS as ST,
  DJ1_HOP_SEC,
  clearSubwayCaches,
  dayTypeOf,
  destinationLabel,
  directionOf,
  findNearestStations,
  findStationByName,
  modelDepartures,
  parseHhmmss,
  parseSeoulRealtime,
  rideSecBetween,
  subwayDepartures,
  subwaySegmentData,
  tagoItemsToBoardTimes,
  terminalDeparturesMin,
} from '../src/core/subway';
import type { Station, SubwaySegment } from '../src/core/trip.types';

const byName = (n: string): Station => {
  const s = findStationByName(n);
  assert.ok(s, n);
  return s;
};
const seg = (board: string, alight: string): SubwaySegment => ({
  mode: 'subway', region: 'daejeon', lineId: 'daejeon-1', board: byName(board), alight: byName(alight),
});
// 2026-11-30 은 월요일, 2026-11-28 토요일, 2026-11-29 일요일
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m, 0).getTime();

describe('대전 1호선 역 목록', () => {
  it('22개 역, 순서 0..21, 반석 → 판암, id·순서 중복 없음', () => {
    assert.equal(ST.length, 22);
    assert.deepEqual(ST.map((s) => s.order), [...Array(22).keys()]);
    assert.equal(ST[0].name, '반석');
    assert.equal(ST[21].name, '판암');
    assert.equal(new Set(ST.map((s) => s.id)).size, 22);
    assert.equal(new Set(ST.map((s) => s.name)).size, 22);
    assert.ok(ST.every((s) => s.lineId === 'daejeon-1'));
  });

  it('좌표가 대전 안이고 이웃 역 간격이 0.4~2.5 km', () => {
    for (const s of ST) {
      assert.ok(s.latitude > 36.2 && s.latitude < 36.5, s.name);
      assert.ok(s.longitude > 127.25 && s.longitude < 127.55, s.name);
    }
    for (const sec of DJ1_HOP_SEC) assert.ok(sec > 50 && sec < 200, String(sec));
  });

  it('가까운 역', () => {
    const near = findNearestStations({ latitude: 36.3505, longitude: 127.387 }, 3);
    assert.equal(near.length, 3);
    assert.equal(near[0].station.name, '시청');
    assert.ok(near[0].distanceM < 300);
    assert.ok(near[0].distanceM <= near[1].distanceM && near[1].distanceM <= near[2].distanceM);
    assert.equal(findNearestStations({ latitude: 36.332, longitude: 127.4345 }, 1)[0].station.name, '대전역');
    assert.equal(byName('대전역').name, '대전역');
    assert.equal(findStationByName('유성온천역')?.name, '유성온천');
  });
});

describe('소요시간', () => {
  it('같은 역 0, 대칭, 역 수에 따라 증가', () => {
    assert.equal(rideSecBetween(ST[5], ST[5]), 0);
    assert.equal(rideSecBetween(ST[3], ST[10]), rideSecBetween(ST[10], ST[3]));
    let prev = 0;
    for (let i = 1; i < ST.length; i++) {
      const t = rideSecBetween(ST[0], ST[i]);
      assert.ok(t > prev, `${i}`);
      prev = t;
    }
  });

  it('전 구간 35~48분, 역당 평균 약 2분', () => {
    const full = rideSecBetween(ST[0], ST[21]) / 60;
    assert.ok(full > 35 && full < 48, String(full));
  });

  it('다른 노선이면 오류', () => {
    assert.throws(() => rideSecBetween(ST[0], { ...ST[1], lineId: 'seoul-2' }));
  });
});

describe('운행간격 모델', () => {
  it('방향 = 역 순서', () => {
    assert.equal(directionOf(byName('시청'), byName('대전역')), 'to-panam');
    assert.equal(directionOf(byName('대전역'), byName('시청')), 'to-banseok');
    assert.equal(destinationLabel('to-panam'), '판암행');
    assert.equal(destinationLabel('to-banseok'), '반석행');
  });

  it('요일 구분', () => {
    assert.equal(dayTypeOf(new Date(2026, 10, 30)), 'weekday');
    assert.equal(dayTypeOf(new Date(2026, 10, 28)), 'saturday');
    assert.equal(dayTypeOf(new Date(2026, 10, 29)), 'holiday');
    assert.equal(dayTypeOf(new Date(2026, 11, 25)), 'holiday');
    assert.equal(dayTypeOf(new Date(2026, 11, 1), ['2026-12-01']), 'holiday');
  });

  it('평일 출근 시간대가 주말보다 촘촘', () => {
    assert.ok(terminalDeparturesMin('weekday').length > terminalDeparturesMin('saturday').length);
    assert.ok(terminalDeparturesMin('saturday').length >= terminalDeparturesMin('holiday').length);
  });

  it('평일 07:40 시청 → 대전역: 판암행, 미래, 오름차순, 출근 간격 5분대', () => {
    const now = at(30, 7, 40);
    const deps = modelDepartures(seg('시청', '대전역'), now);
    assert.equal(deps.length, 4);
    assert.ok(deps.every((d) => d.line === '판암행' && d.source === 'estimate' && d.inSec >= 0));
    for (let i = 1; i < deps.length; i++) assert.equal(deps[i].inSec - deps[i - 1].inSec, 300);
    assert.ok(deps[0].inSec <= 300);
  });

  it('반대 방향은 반석행', () => {
    const deps = modelDepartures(seg('대전역', '시청'), at(30, 12));
    assert.ok(deps.length > 0 && deps.every((d) => d.line === '반석행'));
    assert.ok(deps[1].inSec - deps[0].inSec >= 480);
  });

  it('첫차 전에는 첫차까지 기다림', () => {
    const now = at(30, 4, 0);
    const deps = modelDepartures(seg('반석', '시청'), now);
    // 반석 첫차 05:30 → 90분 뒤
    assert.equal(deps[0].inSec, 90 * 60);
    const mid = modelDepartures(seg('시청', '판암'), now);
    assert.ok(mid[0].inSec > 90 * 60, '중간역은 첫차가 더 늦게 온다');
  });

  it('막차 뒤에는 다음날 첫차 (자정 넘은 시각 포함)', () => {
    for (const now of [at(30, 23, 50), at(30, 0, 30), at(30, 2, 0)]) {
      const deps = modelDepartures(seg('판암', '대전역'), now);
      const first = new Date(now + deps[0].inSec * 1000);
      assert.equal(first.getHours(), 5, new Date(now).toString());
      assert.equal(first.getMinutes(), 30);
    }
    // 판암 막차 23:30 → 반석 쪽 중간역에는 자정 근처에도 열차가 온다
    const late = modelDepartures(seg('유성온천', '반석'), at(30, 23, 55));
    assert.ok(late[0].inSec < 30 * 60, String(late[0].inSec));
  });

  it('같은 역이면 차편 없음', () => {
    assert.deepEqual(modelDepartures(seg('시청', '시청'), at(30, 8)), []);
  });
});

describe('TAGO 시간표 파싱·폴백', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    clearSubwayCaches();
  });

  it('HHMMSS 파싱', () => {
    assert.equal(parseHhmmss('073015'), 7 * 3600 + 30 * 60 + 15);
    assert.equal(parseHhmmss('2405'), 24 * 3600 + 300);
    assert.equal(parseHhmmss(''), null);
  });

  it('행선으로 방향을 거른다', () => {
    const items = [
      { depTime: '074000', endSubwayStationNm: '판암' },
      { depTime: '074200', endSubwayStationNm: '반석' },
      { depTime: '074500', endSubwayStationNm: '판암역' },
    ];
    const day = new Date(2026, 10, 30);
    const t = tagoItemsToBoardTimes(items, seg('시청', '대전역'), day);
    assert.deepEqual(t, [at(30, 7, 40), at(30, 7, 45)]);
  });

  it('API 가 되면 timetable, 실패하면 estimate', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      const body = String(url).includes('getKwrdFndSubwaySttnList')
        ? { response: { header: { resultCode: '00' }, body: { items: { item: [{ subwayStationId: 'X111', subwayStationName: '시청', subwayRouteName: '대전 1호선' }] } } } }
        : { response: { header: { resultCode: '00' }, body: { items: { item: [{ depTime: '074300', endSubwayStationNm: '판암' }, { depTime: '075100', endSubwayStationNm: '판암' }] } } } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const deps = await subwayDepartures('test-key', seg('시청', '대전역'), at(30, 7, 40), { useApi: true });
    assert.deepEqual(deps.map((d) => [d.line, d.inSec, d.source]), [['판암행', 180, 'timetable'], ['판암행', 660, 'timetable']]);
    assert.ok(calls.every((u) => u.startsWith('http://apis.data.go.kr/1613000/SubwayInfoService/')));

    clearSubwayCaches();
    let err: Error | null = null;
    globalThis.fetch = (async () => new Response('<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>', { status: 200 })) as typeof fetch;
    const fb = await subwayDepartures('test-key', seg('시청', '대전역'), at(30, 7, 40), { useApi: true, onApiError: (e) => (err = e) });
    assert.ok(fb.length > 0 && fb.every((d) => d.source === 'estimate'));
    assert.ok(err);
  });

  it('키가 없으면 네트워크 없이 모델', async () => {
    globalThis.fetch = (async () => { throw new Error('호출되면 안 됨'); }) as typeof fetch;
    const deps = await subwayDepartures('', seg('시청', '대전역'), at(30, 7, 40));
    assert.ok(deps.length > 0 && deps[0].source === 'estimate');
  });
});

describe('subwaySegmentData', () => {
  it('행선별 rideSec + 근거', async () => {
    const d = await subwaySegmentData('', seg('시청', '대전역'), at(30, 7, 40));
    assert.deepEqual(Object.keys(d.rideSec), ['판암행']);
    assert.equal(d.rideSec['판암행'], rideSecBetween(byName('시청'), byName('대전역')));
    assert.equal(d.rideBasis?.['판암행'], 'estimate');
  });

  it('학습 표본 3개 이상이면 중앙값', async () => {
    const s = { ...seg('시청', '대전역'), learned: { samples: [{ sec: 900, at: 0 }, { sec: 1000, at: 0 }, { sec: 1100, at: 0 }] } };
    const d = await subwaySegmentData('', s, at(30, 7, 40));
    assert.equal(d.rideSec['판암행'], 1000);
    assert.equal(d.rideBasis?.['판암행'], 'learned');
  });
});

describe('서울 실시간 파서 (별도 키)', () => {
  it('노선·방향으로 거르고 초 단위로', () => {
    const text = JSON.stringify({
      errorMessage: { code: 'INFO-000' },
      realtimeArrivalList: [
        { subwayId: '1002', updnLine: '내선', trainLineNm: '성수행 - 시청방면', bstatnNm: '성수', barvlDt: '240' },
        { subwayId: '1002', updnLine: '외선', trainLineNm: '신도림행 - 을지로입구방면', bstatnNm: '신도림', barvlDt: '60' },
        { subwayId: '1001', updnLine: '상행', trainLineNm: '소요산행', bstatnNm: '소요산', barvlDt: '30' },
      ],
    });
    const deps = parseSeoulRealtime(text, 'seoul-2', '내선');
    assert.deepEqual(deps, [{ line: '성수행', inSec: 240, source: 'realtime' }]);
    assert.equal(parseSeoulRealtime(text, 'seoul-2').length, 2);
  });
});
