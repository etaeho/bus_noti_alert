import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BIAS_MIN_SAMPLES,
  JOURNEY_EXPIRE_MS,
  JOURNEY_MAX,
  accuracySummary,
  activeJourneyFor,
  applyArriveBias,
  arrivalBias,
  biasText,
  expireJourneys,
  markArrived,
  rawErrorSec,
  upsertJourney,
  type Journey,
  type JourneyInput,
} from '../src/core/accuracy';
import { hhmm } from '../src/core/commute';
import type { TripOption, TripPlan } from '../src/core/trip.types';

const MIN = 60_000;
/** 로컬 시각 (timeBucket 이 로컬 시간을 씀) */
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();

function input(over: Partial<JourneyInput> = {}): JourneyInput {
  const departedAt = over.departedAt ?? at(2, 8, 0);
  return {
    tripId: 'work',
    label: '출근길',
    mode: 'transit',
    departedAt,
    predictedArriveAt: departedAt + 40 * MIN,
    uncertaintySec: 180,
    lines: ['311'],
    steps: [{ kind: 'ride', title: '311번', startAt: departedAt, endAt: departedAt + 30 * MIN }],
    source: 'exit',
    ...over,
  };
}

/** 도착까지 끝난 기록 (errorSec 초 늦게) */
function arrivedJourney(day: number, errorSec: number, over: Partial<JourneyInput> = {}, id = `j${day}`): Journey {
  const { journey } = upsertJourney([], input({ departedAt: at(day, 8, 0), ...over }), id);
  return markArrived(journey!, journey!.predictedArriveAt + errorSec * 1000, 'geofence')!;
}

describe('upsertJourney', () => {
  it('creates a new active journey', () => {
    const r = upsertJourney([], input(), 'a');
    assert.equal(r.created, true);
    assert.equal(r.list.length, 1);
    assert.equal(r.journey?.status, 'active');
    assert.equal(r.journey?.day, '2026-11-02');
  });

  it("'app' does nothing when a journey is already active", () => {
    const first = upsertJourney([], input({ source: 'depart' }), 'a');
    const r = upsertJourney(first.list, input({ source: 'app', departedAt: at(2, 8, 5) }), 'b');
    assert.equal(r.journey, null);
    assert.equal(r.list, first.list);
  });

  it("'exit' after a depart alert updates departure time and prediction, keeps id", () => {
    const first = upsertJourney([], input({ source: 'depart' }), 'a');
    const r = upsertJourney(first.list, input({ source: 'exit', departedAt: at(2, 8, 4), predictedArriveAt: at(2, 8, 50) }), 'b');
    assert.equal(r.created, false);
    assert.equal(r.list.length, 1);
    assert.equal(r.journey?.id, 'a');
    assert.equal(r.journey?.departedAt, at(2, 8, 4));
    assert.equal(r.journey?.predictedArriveAt, at(2, 8, 50));
    assert.equal(r.journey?.source, 'exit');
  });

  it('keeps at most 200, newest first', () => {
    let list: Journey[] = [];
    for (let i = 0; i < JOURNEY_MAX + 5; i++) {
      // 매번 다른 경로 → 매번 새 기록
      list = upsertJourney(list, input({ tripId: `t${i}` }), `id${i}`).list;
    }
    assert.equal(list.length, JOURNEY_MAX);
    assert.equal(list[0].id, `id${JOURNEY_MAX + 4}`);
  });
});

describe('markArrived / expireJourneys', () => {
  it('sets actual arrival and error (positive = late)', () => {
    const { journey } = upsertJourney([], input(), 'a');
    const done = markArrived(journey!, journey!.predictedArriveAt + 150_000, 'location')!;
    assert.equal(done.status, 'arrived');
    assert.equal(done.errorSec, 150);
    assert.equal(done.arrivalBy, 'location');
  });

  it('ignores arrival right after departure and repeated arrival', () => {
    const { journey } = upsertJourney([], input(), 'a');
    assert.equal(markArrived(journey!, journey!.departedAt + 60_000, 'geofence'), null);
    const done = markArrived(journey!, journey!.predictedArriveAt, 'geofence')!;
    assert.equal(markArrived(done, done.predictedArriveAt + MIN, 'geofence'), null);
  });

  it('expires journeys without arrival after 3 h', () => {
    const { list } = upsertJourney([], input(), 'a');
    const t0 = list[0].departedAt;
    assert.equal(expireJourneys(list, t0 + JOURNEY_EXPIRE_MS - 1).expired.length, 0);
    const r = expireJourneys(list, t0 + JOURNEY_EXPIRE_MS);
    assert.equal(r.expired.length, 1);
    assert.equal(r.list[0].status, 'expired');
    assert.equal(activeJourneyFor(r.list, 'work', t0 + JOURNEY_EXPIRE_MS), null);
  });
});

describe('arrivalBias', () => {
  it('needs at least 5 samples', () => {
    const list = [1, 2, 3, 4].map((d) => arrivedJourney(d, 180));
    const b = arrivalBias(list, 'work', 'transit', at(10, 8, 0));
    assert.equal(b.n, 4);
    assert.equal(b.biasSec, 0);
    assert.equal(b.medianSec, 180);
  });

  it('applies the median when ≥5 samples and |median| > 60 s', () => {
    const list = [1, 2, 3, 4, 5].map((d, i) => arrivedJourney(d, [100, 120, 150, 200, 1500][i]));
    const b = arrivalBias(list, 'work', 'transit', at(10, 8, 0));
    assert.equal(b.n, BIAS_MIN_SAMPLES);
    assert.equal(b.biasSec, 150);
  });

  it('does not correct small errors', () => {
    const list = [1, 2, 3, 4, 5, 6].map((d) => arrivedJourney(d, 40));
    assert.equal(arrivalBias(list, 'work', 'transit', at(10, 8, 0)).biasSec, 0);
  });

  it('separates by trip, mode and time bucket', () => {
    const list = [1, 2, 3, 4, 5].map((d) => arrivedJourney(d, 180));
    assert.equal(arrivalBias(list, 'other', 'transit', at(10, 8, 0)).n, 0);
    assert.equal(arrivalBias(list, 'work', 'car', at(10, 8, 0)).n, 0);
    // 저녁 퇴근 시간대는 아침 기록을 쓰지 않음
    assert.equal(arrivalBias(list, 'work', 'transit', at(10, 18, 0)).n, 0);
  });

  it('uses the raw (pre-correction) error so the correction does not cancel itself', () => {
    // 보정 +3분을 적용한 예상과 거의 맞았다 → 계획 자체는 여전히 3분 늦음
    const list = [1, 2, 3, 4, 5].map((d) => arrivedJourney(d, 10, { biasSec: 180 }));
    assert.equal(rawErrorSec(list[0]), 190);
    assert.equal(arrivalBias(list, 'work', 'transit', at(10, 8, 0)).biasSec, 190);
  });
});

describe('applyArriveBias', () => {
  const now = at(2, 8, 0);
  const opt = (arriveAt: number): TripOption => ({
    lines: ['311'],
    steps: [
      { kind: 'ride', title: '311번', startAt: now, endAt: arriveAt - 5 * MIN },
      { kind: 'walk', title: '회사까지 걷기', startAt: arriveAt - 5 * MIN, endAt: arriveAt },
    ],
    leaveBy: now,
    slackSec: 60,
    state: 'ok',
    arriveAt,
    uncertaintySec: 120,
  });
  const a1 = at(2, 8, 40);
  const a2 = at(2, 8, 52);
  const o1 = opt(a1);
  const plan: TripPlan = {
    at: now,
    tripId: 'work',
    options: [o1, opt(a2)],
    best: o1,
    car: null,
    recommend: 'transit',
    headline: `311번 타세요 · ${hhmm(a1)} 도착 (±2분)`,
    detail: `정류장까지 걸어서 3분\n다음: 311번 → ${hhmm(a2)} 도착`,
  };

  it('shifts arrivals, the last step, the texts and adds the hint', () => {
    const p = applyArriveBias(plan, 120);
    assert.equal(p.best?.arriveAt, a1 + 2 * MIN);
    assert.equal(p.best, p.options[0]);
    assert.equal(p.options[1].arriveAt, a2 + 2 * MIN);
    assert.equal(p.options[0].steps[1].endAt, a1 + 2 * MIN);
    assert.equal(p.options[0].steps[0].endAt, a1 - 5 * MIN);
    assert.equal(p.headline, `311번 타세요 · ${hhmm(a1 + 2 * MIN)} 도착 (±2분)`);
    assert.match(p.detail, new RegExp(`${hhmm(a2 + 2 * MIN)} 도착`));
    assert.match(p.detail, /보정 \+2분/);
    assert.equal(p.arriveBiasSec, 120);
    // 원본은 그대로
    assert.equal(plan.best?.arriveAt, a1);
  });

  it('returns the same plan for zero bias', () => {
    assert.equal(applyArriveBias(plan, 0), plan);
  });

  it('formats negative corrections', () => {
    assert.equal(biasText(-180), '보정 −3분');
    assert.equal(biasText(20), '');
  });
});

describe('accuracySummary', () => {
  it('summarizes the last 14 days by mode', () => {
    const list = [
      arrivedJourney(20, 60),
      arrivedJourney(21, -90),
      arrivedJourney(22, 300),
      arrivedJourney(23, 30, { mode: 'car', tripId: 'w2' }, 'c'),
      // 15일 넘게 지난 기록은 빠짐
      arrivedJourney(1, 900, {}, 'old'),
      // 45분 넘는 오차는 들른 곳이 있던 것 → 제외
      arrivedJourney(24, 3600, { tripId: 'w3' }, 'outlier'),
    ];
    const s = accuracySummary(list, at(25, 12, 0), 14);
    assert.equal(s.n, 4);
    assert.equal(s.withinPct, 75);
    // |오차| 30, 60, 90, 300 → 중앙 75
    assert.equal(s.medianAbsSec, 75);
    assert.equal(s.byMode.transit?.n, 3);
    assert.equal(s.byMode.car?.n, 1);
    assert.equal(s.byMode['park-ride'], undefined);
  });

  it('counts expired journeys', () => {
    const { list } = upsertJourney([], input({ departedAt: at(20, 8) }), 'x');
    const s = accuracySummary(expireJourneys(list, at(20, 12)).list, at(21, 8));
    assert.equal(s.n, 0);
    assert.equal(s.expired, 1);
    assert.equal(s.medianAbsSec, null);
  });
});
