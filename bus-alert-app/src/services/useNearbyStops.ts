/**
 * 현재 위치 주변 정류장 (가까운 순) + 방면
 */
import * as Location from 'expo-location';
import { useCallback, useRef, useState } from 'react';

import { nearbyStops, regionFromAddress } from '../core/busApi';
import { getCachedDirection, resolveDirection } from './directionCache';
import { distanceM } from '../core/decide';
import type { Region, StopCandidate, StopDirection } from '../core/types';
import { getApiKey, stopKeyOf } from './storage';

export type DirState = StopDirection | 'loading' | 'error';

export function useNearbyStops(limit = 6) {
  const [stops, setStops] = useState<StopCandidate[]>([]);
  const [directions, setDirections] = useState<Record<string, DirState>>({});
  const [me, setMe] = useState<{ latitude: number; longitude: number } | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [needsPermission, setNeedsPermission] = useState(false);
  /** 위치 조회를 한 번이라도 끝냈는지 (성공/실패 무관) */
  const [attempted, setAttempted] = useState(false);
  const busy = useRef(false);

  const load = useCallback(
    async (ask = false) => {
      if (busy.current) return;
      busy.current = true;
      setLoading(true);
      setError('');
      try {
        const key = await getApiKey();
        if (!key) {
          setError('버스 정보 서비스 키가 없는 설치 파일입니다. 최신 버전 앱을 설치해 주세요.');
          return;
        }
        const perm = ask ? await Location.requestForegroundPermissionsAsync() : await Location.getForegroundPermissionsAsync();
        if (!perm.granted) {
          setNeedsPermission(true);
          return;
        }
        setNeedsPermission(false);
        const pos =
          (await Location.getLastKnownPositionAsync({ maxAge: 2 * 60_000 })) ??
          (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
        const here = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
        setMe(here);
        let rg: Region = 'daejeon';
        try {
          const [addr] = await Location.reverseGeocodeAsync(here);
          rg = (addr && regionFromAddress([addr.region, addr.city, addr.subregion, addr.district])) || rg;
        } catch {
          // 기본 권역
        }
        setRegion(rg);
        const all = (await nearbyStops(key, rg, here.latitude, here.longitude)).map((s) => ({
          ...s,
          distanceM:
            s.distanceM ??
            (s.latitude && s.longitude ? distanceM(here.latitude, here.longitude, s.latitude, s.longitude) : undefined),
        }));
        all.sort((a, b) => (a.distanceM ?? 1e9) - (b.distanceM ?? 1e9));
        const top = all.slice(0, limit);
        setStops(top);
        // 방면: 저장된 값은 바로, 새로 묻는 건 가까운 2곳만 하나씩 (API 호출이 몰리지 않게)
        const toAsk: StopCandidate[] = [];
        for (const s of top) {
          const k = stopKeyOf(s);
          const c = await getCachedDirection(s);
          if (c) setDirections((d) => ({ ...d, [k]: c }));
          else if (toAsk.length < 2) {
            toAsk.push(s);
            setDirections((d) => ({ ...d, [k]: d[k] && d[k] !== 'error' ? d[k] : 'loading' }));
          } else setDirections((d) => ({ ...d, [k]: d[k] ?? 'error' }));
        }
        void (async () => {
          for (const s of toAsk) {
            const k = stopKeyOf(s);
            try {
              const dir = await resolveDirection(s, all, 6 * 3600_000);
              setDirections((d) => ({ ...d, [k]: dir }));
            } catch {
              setDirections((d) => ({ ...d, [k]: 'error' }));
            }
          }
        })();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        busy.current = false;
        setLoading(false);
        setAttempted(true);
      }
    },
    [limit],
  );

  return { stops, directions, me, region, loading, error, needsPermission, attempted, load };
}
