import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LOG_MAX_ENTRIES,
  entryLevel,
  formatEntry,
  formatLogForShare,
  makeErrorEntry,
  makeInfoEntry,
  pushEntry,
  sanitizeLogText,
  stackHead,
  type LogEntry,
} from '../src/core/errorLog';

describe('민감 정보 지우기', () => {
  it('URL 쿼리(서비스 키 포함) 를 지운다', () => {
    const s = sanitizeLogText('GET http://apis.data.go.kr/1613000/ArvlInfo/getList?serviceKey=AbC%2B123&cityCode=25 실패');
    assert.equal(s, 'GET http://apis.data.go.kr/1613000/ArvlInfo/getList?… 실패');
    assert.ok(!s.includes('AbC'));
  });
  it('key=값 · token: 값 형태를 가린다', () => {
    assert.equal(sanitizeLogText('serviceKey=abcdef&x=1'), 'serviceKey=***&x=1');
    assert.equal(sanitizeLogText('appKey: "zzz" 오류'), 'appKey=*** 오류');
    assert.equal(sanitizeLogText('access_token=tok123'), 'access_token=***');
  });
  it('평범한 문구는 그대로', () => {
    assert.equal(sanitizeLogText('출근길 구간1 도착정보 실패: 요청 시간 초과'), '출근길 구간1 도착정보 실패: 요청 시간 초과');
  });
});

describe('오류 항목', () => {
  it('Error: 메시지 · 문맥 · 스택 앞부분 (첫 줄 중복 제거, 최대 6줄)', () => {
    const err = new Error('boom');
    err.stack = ['Error: boom', ...Array.from({ length: 10 }, (_, i) => `    at f${i} (http://x/index.bundle?platform=android&dev=false:1:${i})`)].join('\n');
    const e = makeErrorEntry('백그라운드 태스크', err, 1000);
    assert.equal(e.level, 'error');
    assert.equal(e.context, '백그라운드 태스크');
    assert.equal(e.msg, 'boom');
    assert.equal(e.at, 1000);
    const lines = e.stack!.split('\n');
    assert.equal(lines.length, 5);
    assert.equal(lines[0], 'at f0 (http://x/index.bundle?…)');
  });
  it('Error 가 아닌 값', () => {
    assert.equal(makeErrorEntry('x', 'str').msg, 'str');
    assert.equal(makeErrorEntry('x', { message: 'obj' }).msg, 'obj');
    assert.equal(makeErrorEntry('x', { code: 1 }).msg, '{"code":1}');
    assert.equal(makeErrorEntry('x', undefined).msg, 'undefined');
    assert.equal(makeErrorEntry('x', 'm').stack, undefined);
  });
  it('메시지 속 서비스 키도 지운다', () => {
    const e = makeErrorEntry('API', new Error('HTTP 500 https://a.kr/x?serviceKey=SECRET'));
    assert.ok(!e.msg.includes('SECRET'));
  });
  it('stackHead: 빈 값', () => {
    assert.equal(stackHead(undefined), undefined);
    assert.equal(stackHead('\n\n'), undefined);
  });
});

describe('활동 기록 · 목록', () => {
  it('실패/오류 문구는 error 로 분류', () => {
    assert.equal(makeInfoEntry('출근길 판단 실패: x').level, 'error');
    assert.equal(makeInfoEntry('하차 알림 완료: 311번').level, 'info');
    // 예전 기록(level 없음)
    assert.equal(entryLevel({ at: 0, msg: '경로 지오펜스 등록 실패: x' }), 'error');
    assert.equal(entryLevel({ at: 0, msg: '출퇴근 설정 1개를 v2 경로로 옮겼습니다' }), 'info');
  });
  it('최신이 앞, 최대 300개', () => {
    let list: LogEntry[] = [];
    for (let i = 0; i < LOG_MAX_ENTRIES + 20; i++) list = pushEntry(list, { at: i, msg: String(i) });
    assert.equal(list.length, LOG_MAX_ENTRIES);
    assert.equal(list[0].at, LOG_MAX_ENTRIES + 19);
  });
  it('공유 문구', () => {
    const at = new Date(2026, 11, 2, 8, 5, 9).getTime();
    const e: LogEntry = { at, level: 'error', context: '위치 태스크', msg: 'oops', stack: 'at a\nat b' };
    assert.equal(formatEntry(e), '2026-12-02 08:05:09 E [위치 태스크] oops\n    at a\n    at b');
    const text = formatLogForShare([e, { at, msg: '완료' }], '버스 알리미 1.0.0');
    assert.ok(text.startsWith('버스 알리미 1.0.0\n기록 2개\n'));
    assert.ok(text.endsWith('2026-12-02 08:05:09 I 완료'));
  });
});
