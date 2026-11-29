/**
 * 화면용: 경로 하나의 지금 판단을 주기적으로 갱신
 *  - 지금 위치(최근 60초 안의 마지막 위치, 없으면 현재 위치)가 출발지 3km 안이면 그 위치 기준, 아니면 출발지 기준
 *  - 화면이 보이고 앱이 활성일 때만 intervalSec 마다 갱신
 */
import * as Location from 'expo-location';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { distanceM } from '../core/decide';
import type { PlannedTrip } from '../core/trip';
import type { LatLng, Trip } from '../core/trip.types';
import { NEAR_ORIGIN_M, hasPlace } from '../core/tripData';
import { computeTripPlan } from './trips';

export interface TripPlanState {
  plan: PlannedTrip | null;
  error: string;
  /** 지금 위치 기준으로 계산했는지 (false 면 출발지 기준) */
  fromHere: boolean;
  refresh(): void;
}

async function currentPosition(): Promise<LatLng | null> {
  try {
    const perm = await Location.getForegroundPermissionsAsync();
    if (!perm.granted) return null;
    const pos =
      (await Location.getLastKnownPositionAsync({ maxAge: 60_000 })) ??
      (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
    return { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
  } catch {
    return null;
  }
}

export function useTripPlan(trip: Trip | null, intervalSec = 20): TripPlanState {
  const [plan, setPlan] = useState<PlannedTrip | null>(null);
  const [error, setError] = useState('');
  const [fromHere, setFromHere] = useState(false);
  const [focused, setFocused] = useState(true);
  const seq = useRef(0);
  // 부모가 매번 새 객체를 넘겨도 내용이 같으면 다시 부르지 않음
  const tripJson = trip ? JSON.stringify(trip) : '';
  const stable = useMemo(() => (tripJson ? (JSON.parse(tripJson) as Trip) : null), [tripJson]);

  const load = useCallback(async () => {
    const my = ++seq.current;
    const trip = stable;
    if (!trip) {
      setPlan(null);
      setError('');
      setFromHere(false);
      return;
    }
    let from: LatLng | null = null;
    const here = await currentPosition();
    if (here && hasPlace(trip.origin) && distanceM(here.latitude, here.longitude, trip.origin.latitude, trip.origin.longitude) < NEAR_ORIGIN_M) {
      from = here;
    }
    try {
      const p = await computeTripPlan(trip, from);
      if (my !== seq.current) return;
      setPlan(p);
      setFromHere(!!from);
      setError('');
    } catch (e) {
      if (my === seq.current) setError((e as Error).message);
    }
  }, [stable]);

  // 경로가 바뀌면 이전 판단을 지움
  useEffect(() => {
    setPlan(null);
    setError('');
  }, [stable?.id]);

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  useEffect(() => {
    if (!focused || !stable) return;
    void load();
    const id = setInterval(() => {
      if (AppState.currentState === 'active') void load();
    }, Math.max(5, intervalSec) * 1000);
    // 앱이 다시 활성화되면 바로 갱신
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') void load();
    });
    return () => {
      clearInterval(id);
      sub.remove();
    };
  }, [focused, load, intervalSec, stable]);

  const refresh = useCallback(() => void load(), [load]);
  return { plan, error, fromHere, refresh };
}
