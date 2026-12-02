// 한국 시간 기준으로 검사 (안드로이드 종일 일정 UTC 0시 → KST 09시 문제 확인)
process.env.TZ = 'Asia/Seoul';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  eventDays,
  eventsToCarDays,
  findCarDayEvent,
  localDateKey,
  parseKakaoCalendarIds,
  parseKakaoEvents,
  splitRange,
  titleMatches,
  type CalendarEventLike,
} from '../src/core/calendarMatch';

describe('titleMatches', () => {
  it('기본 키워드는 당직, 대소문자 무시', () => {
    assert.equal(titleMatches('야간 당직', []), true);
    assert.equal(titleMatches('회의', undefined), false);
    assert.equal(titleMatches('ON-CALL week', ['on-call']), true);
    assert.equal(titleMatches('On-Call', ['  ON-CALL ']), true);
    assert.equal(titleMatches('당직', ['  ', '']), true); // 빈 키워드만 있으면 기본값
  });
});

describe('eventDays', () => {
  it('종일 일정: 끝 날짜 배타 (카카오 형식 UTC 0시)', () => {
    assert.deepEqual(
      eventDays({ title: '당직', start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z', allDay: true }),
      ['2026-12-01'],
    );
  });

  it('종일 일정: 안드로이드 epoch(UTC 0시)를 KST 로 바꿔도 하루 밀리지 않음', () => {
    const start = Date.UTC(2026, 11, 3);
    const end = Date.UTC(2026, 11, 4);
    assert.deepEqual(eventDays({ title: '당직', start, end, allDay: true }), ['2026-12-03']);
    assert.deepEqual(
      eventDays({ title: '당직', start: new Date(start), end: new Date(end), allDay: true }),
      ['2026-12-03'],
    );
  });

  it('종일 일정: 현지 0시(iOS 형식)', () => {
    const start = new Date(2026, 11, 5);
    const end = new Date(2026, 11, 6);
    assert.deepEqual(eventDays({ title: '당직', start, end, allDay: true }), ['2026-12-05']);
  });

  it('종일 일정: 끝이 시작과 같거나 없으면 하루', () => {
    assert.deepEqual(eventDays({ title: '당직', start: '2026-12-01', end: '2026-12-01', allDay: true }), ['2026-12-01']);
    assert.deepEqual(eventDays({ title: '당직', start: '2026-12-01', allDay: true }), ['2026-12-01']);
  });

  it('여러 날 종일 일정 (월 경계)', () => {
    assert.deepEqual(
      eventDays({ title: '당직', start: '2026-11-30T00:00:00Z', end: '2026-12-03T00:00:00Z', allDay: true }),
      ['2026-11-30', '2026-12-01', '2026-12-02'],
    );
  });

  it('시간 일정: 현지 시각으로 겹치는 날 (자정 넘김)', () => {
    // KST 12/1 18:00 ~ 12/2 09:00
    assert.deepEqual(
      eventDays({ title: '당직', start: '2026-12-01T09:00:00Z', end: '2026-12-02T00:00:00Z' }),
      ['2026-12-01', '2026-12-02'],
    );
  });

  it('시간 일정: 끝이 정확히 자정이면 다음 날 제외', () => {
    assert.deepEqual(
      eventDays({ title: '당직', start: '2026-12-01T20:00:00+09:00', end: '2026-12-02T00:00:00+09:00' }),
      ['2026-12-01'],
    );
  });

  it('시간 일정: UTC 로는 전날이지만 KST 로는 그 날', () => {
    // UTC 11/30 23:30 = KST 12/1 08:30
    assert.deepEqual(eventDays({ title: '당직', start: '2026-11-30T23:30:00Z', end: '2026-11-30T23:45:00Z' }), [
      '2026-12-01',
    ]);
  });

  it('끝이 없거나 잘못되면 시작한 날만, 시작이 잘못되면 없음', () => {
    assert.deepEqual(eventDays({ title: '당직', start: '2026-12-01T10:00:00+09:00', end: null }), ['2026-12-01']);
    assert.deepEqual(eventDays({ title: '당직', start: '2026-12-01T10:00:00+09:00', end: '2026-12-01T09:00:00+09:00' }), [
      '2026-12-01',
    ]);
    assert.deepEqual(eventDays({ title: '당직', start: 'not a date' }), []);
  });
});

describe('eventsToCarDays', () => {
  const events: CalendarEventLike[] = [
    { title: '회의', start: '2026-12-01T10:00:00+09:00', end: '2026-12-01T11:00:00+09:00' },
    { title: '야간 당직', start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z', allDay: true },
    { title: '당직 (대체)', start: '2026-12-01T18:00:00+09:00', end: '2026-12-02T08:00:00+09:00' },
    { title: '주말 당직', start: '2026-12-05', end: '2026-12-07', allDay: true },
  ];

  it('키워드가 든 일정의 날짜 → 첫 제목', () => {
    const days = eventsToCarDays(events, ['당직']);
    assert.deepEqual([...days.entries()].sort(), [
      ['2026-12-01', '야간 당직'],
      ['2026-12-02', '당직 (대체)'],
      ['2026-12-05', '주말 당직'],
      ['2026-12-06', '주말 당직'],
    ]);
  });

  it('다른 키워드', () => {
    const days = eventsToCarDays(events, ['회의']);
    assert.deepEqual([...days.keys()], ['2026-12-01']);
  });

  it('findCarDayEvent', () => {
    assert.equal(findCarDayEvent(events, new Date(2026, 11, 6, 7, 0), [])?.title, '주말 당직');
    assert.equal(findCarDayEvent(events, new Date(2026, 11, 3, 7, 0), []), null);
  });

  it('localDateKey', () => {
    assert.equal(localDateKey(new Date(2026, 0, 9, 23, 59)), '2026-01-09');
  });
});

describe('카카오 응답 파싱', () => {
  it('events[] → 일정, 이상한 항목은 건너뜀', () => {
    const parsed = parseKakaoEvents({
      events: [
        { id: 'a', title: '당직', time: { start_at: '2026-12-01T00:00:00Z', end_at: '2026-12-02T00:00:00Z', all_day: true } },
        { id: 'b', title: '점심', time: { start_at: '2026-12-01T03:00:00Z', end_at: '2026-12-01T04:00:00Z', all_day: false } },
        { id: 'c', title: '시간 없음' },
        null,
        'x',
      ],
      has_next_events: false,
    });
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      title: '당직',
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-02T00:00:00Z',
      allDay: true,
      source: 'kakao',
    });
    assert.equal(parsed[1].allDay, false);
    assert.deepEqual(parseKakaoEvents(null), []);
    assert.deepEqual(parseKakaoEvents({ events: 'nope' }), []);
  });

  it('calendars / subscribe_calendars → ID', () => {
    assert.deepEqual(
      parseKakaoCalendarIds({
        calendars: [{ id: 'primary', name: '내 캘린더' }, { id: 'user_1' }, { name: 'no id' }],
        subscribe_calendars: [{ id: 'sub_1' }, { id: 'primary' }],
      }),
      ['primary', 'user_1', 'sub_1'],
    );
    assert.deepEqual(parseKakaoCalendarIds(undefined), []);
  });

  it('splitRange: 31일씩', () => {
    const from = new Date(2026, 10, 28);
    const to = new Date(2026, 11, 31);
    const parts = splitRange(from, to, 31);
    assert.equal(parts.length, 2);
    assert.equal(parts[0][0].getTime(), from.getTime());
    assert.equal(parts[1][1].getTime(), to.getTime());
    assert.equal(parts[0][1].getTime(), parts[1][0].getTime());
  });
});
