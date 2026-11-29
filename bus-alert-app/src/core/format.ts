import type { RideAlert, UnifiedArrival } from './types';

export function formatArrSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m === 0) return `${s}초`;
  return s === 0 ? `${m}분` : `${m}분 ${s}초`;
}

/** 하차 알림 */
export function formatRideMessage(ride: RideAlert, arr: UnifiedArrival, cnt: number): { title: string; body: string } {
  const name = ride.stopName || ride.stopNo;
  if (cnt <= 0) {
    return { title: '🚏 지금 내리세요!', body: `${name} 정류장에 곧 도착합니다. (${ride.routeNo}번)` };
  }
  return {
    title: `🔔 내릴 정류장까지 ${cnt}정거장`,
    body: `${name} · 약 ${formatArrSec(arr.arrSec)} 후 도착 (${ride.routeNo}번). 하차 준비하세요!`,
  };
}
