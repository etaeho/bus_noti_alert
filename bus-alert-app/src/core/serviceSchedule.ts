/**
 * 출퇴근 위치 서비스("출퇴근 안내 중" 상시 알림) 를 켜 둘 구간 계산 — 순수 로직 (Expo/RN 의존 없음)
 *
 *  - 출발 알림을 켠 경로(departAlertOn) 의 시간대마다 [시작 − SERVICE_LEAD_MS, 끝) 을 서비스 구간으로 본다.
 *  - 구간 사이 간격이 SERVICE_MERGE_GAP_MS 이하이면 하나로 합친다 (짧게 껐다가 다시 켜 달라고 하지 않도록).
 *  - 자정을 넘기는 시간대(끝 <= 시작) 와 요일(시작하는 날 기준, 비어 있으면 매일) 은 core/schedule.ts 와 같은 규칙.
 *  - 공휴일은 모름 (요일만 봄).
 *
 * 서비스 쪽(background.ts)은 지금이 구간 안이면 서비스를 켜고/유지하고, 구간 밖이면 끈다.
 * 다음 구간 시작 시각(nextArmTimes) 에는 예약 알림으로 "눌러서 안내 켜기" 를 띄운다 (serviceArm.ts).
 */
import { departAlertOn } from './depart';
import type { Trip } from './trip.types';
import type { Weekday } from './types';

/** 시간대 시작 이만큼 전부터 서비스를 켠다 */
export const SERVICE_LEAD_MS = 15 * 60_000;
/** 두 구간 사이가 이 이하이면 합친다 */
export const SERVICE_MERGE_GAP_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface ServiceInterval {
  /** 서비스를 켤 시각 (시간대 시작 − lead) epoch ms */
  start: number;
  /** 서비스를 끌 시각 (시간대 끝) epoch ms */
  end: number;
  /** 이 구간에 들어 있는 경로 id (중복 없음, 처음 나온 순서) */
  tripIds: string[];
}

export interface ServiceScheduleOptions {
  leadMs?: number;
  mergeGapMs?: number;
}

type WindowTrip = Pick<Trip, 'id' | 'windowStart' | 'windowEnd' | 'days'>;

/** from~to 와 겹치는 한 경로의 시간대 회차들 (서비스 구간 기준, 합치기 전) */
function tripIntervals(t: WindowTrip, from: number, to: number, leadMs: number): ServiceInterval[] {
  const out: ServiceInterval[] = [];
  const sh = t.windowStart.hour;
  const sm = t.windowStart.minute;
  const overnight = t.windowEnd.hour * 60 + t.windowEnd.minute <= sh * 60 + sm;
  const d0 = new Date(from - DAY_MS - leadMs); // 어제 시작해서 자정을 넘긴 회차까지
  const days = Math.ceil((to - d0.getTime()) / DAY_MS) + 1;
  for (let i = 0; i <= days; i++) {
    const base = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + i);
    if (t.days.length && !t.days.includes(base.getDay() as Weekday)) continue;
    const start = new Date(base.getFullYear(), base.getMonth(), base.getDate(), sh, sm).getTime();
    const end = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + (overnight ? 1 : 0),
      t.windowEnd.hour,
      t.windowEnd.minute,
    ).getTime();
    const s = start - leadMs;
    if (end <= from || s >= to) continue;
    out.push({ start: s, end, tripIds: [t.id] });
  }
  return out;
}

/** 시작 순으로 정렬해 겹치거나 mergeGap 이하로 붙은 구간을 합친다 */
export function mergeIntervals(list: ServiceInterval[], mergeGapMs = SERVICE_MERGE_GAP_MS): ServiceInterval[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: ServiceInterval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end + mergeGapMs) {
      last.end = Math.max(last.end, iv.end);
      for (const id of iv.tripIds) if (!last.tripIds.includes(id)) last.tripIds.push(id);
    } else {
      out.push({ start: iv.start, end: iv.end, tripIds: [...iv.tripIds] });
    }
  }
  return out;
}

/** from~to 와 겹치는 서비스 구간 (출발 알림을 켠 경로만, 합친 뒤) */
export function serviceIntervals(trips: Trip[], from: number, to: number, opts: ServiceScheduleOptions = {}): ServiceInterval[] {
  const leadMs = opts.leadMs ?? SERVICE_LEAD_MS;
  // 합칠 때 범위 밖 이웃 구간이 영향을 주도록 앞뒤로 하루씩 더 보고 마지막에 자른다
  const all = trips.filter(departAlertOn).flatMap((t) => tripIntervals(t, from - DAY_MS, to + DAY_MS, leadMs));
  return mergeIntervals(all, opts.mergeGapMs ?? SERVICE_MERGE_GAP_MS).filter((iv) => iv.end > from && iv.start < to);
}

/** 지금 출퇴근 위치 서비스가 켜져 있어야 하는지 (서비스 구간 안) — 들어 있는 구간을 돌려줌 */
export function currentServiceInterval(trips: Trip[], now: number, opts: ServiceScheduleOptions = {}): ServiceInterval | null {
  return serviceIntervals(trips, now, now + 1, opts).find((iv) => iv.start <= now && now < iv.end) ?? null;
}

export function serviceWantedAt(trips: Trip[], now: number, opts: ServiceScheduleOptions = {}): boolean {
  return currentServiceInterval(trips, now, opts) !== null;
}

/**
 * 지금 이후에 서비스를 다시 켜야 하는 시각들 (구간 시작 > now) — 예약 알림용.
 * 지금 들어 있는 구간은 빠진다 (이미 시작됨). horizonDays 안, 최대 max 개.
 */
export function nextArmTimes(
  trips: Trip[],
  now: number,
  { horizonDays = 7, max = 20, ...opts }: ServiceScheduleOptions & { horizonDays?: number; max?: number } = {},
): ServiceInterval[] {
  return serviceIntervals(trips, now, now + horizonDays * DAY_MS, opts)
    .filter((iv) => iv.start > now)
    .slice(0, max);
}
