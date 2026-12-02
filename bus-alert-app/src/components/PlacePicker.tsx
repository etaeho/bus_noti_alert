/**
 * 지도에서 장소 고르기 (집 · 회사)
 *  - 지도 가운데 고정 핀 (마커가 아니라 지도 위에 겹친 View) — 지도를 움직여 핀을 맞춘다
 *  - 주소·장소 검색: 기기 지오코더(Location.geocodeAsync, API 키 불필요) → 첫 결과로 이동
 *  - 현재 위치 버튼
 *  - 핀 아래에 가운데 지점의 짧은 주소 (Location.reverseGeocodeAsync, 0.6초 디바운스)
 * Google 지도(키가 있는 빌드) / Leaflet 지도 모두 StopMap 의 onMoved · focus 로 동작한다.
 */
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import type { LatLng } from '../core/trip.types';
import { StopMap, type StopMapHandle } from './StopMap';
import { Icon, useTheme } from './ui';

export interface PickedPlace extends LatLng {
  /** 짧은 주소 (모르면 '') */
  label: string;
}

/** 대전시청 근처 (처음 위치를 모를 때) */
const DEFAULT_CENTER: LatLng = { latitude: 36.3504, longitude: 127.3845 };
const NO_STOPS: never[] = [];

/** 역지오코딩 결과 → 짧은 주소 (예: '서구 둔산로 100', '유성구 봉명동') */
export function shortAddress(a: Location.LocationGeocodedAddress | undefined): string {
  if (!a) return '';
  const area = a.district || a.subregion || a.city || '';
  const road = a.street ? `${a.street}${a.streetNumber ? ` ${a.streetNumber}` : ''}` : '';
  const name = a.name && !/^\d/.test(a.name) && a.name !== a.street ? a.name : '';
  const parts = [area, road || name].filter(Boolean);
  if (parts.length) return [...new Set(parts)].join(' ');
  return (a.formattedAddress ?? '').replace(/^대한민국\s*/, '');
}

export function PlacePicker({
  value,
  onChange,
  height = 380,
  placeholder = '주소나 건물 이름 검색',
}: {
  value?: LatLng | null;
  onChange: (p: PickedPlace) => void;
  height?: number;
  placeholder?: string;
}) {
  const t = useTheme();
  const map = useRef<StopMapHandle>(null);
  const [initial] = useState<LatLng>(() => (value && (value.latitude || value.longitude) ? value : DEFAULT_CENTER));
  const [center, setCenter] = useState<LatLng>(initial);
  const [label, setLabel] = useState('');
  const [resolving, setResolving] = useState(false);
  const [me, setMe] = useState<LatLng | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // 처음 위치를 모르면 (권한이 이미 있을 때만) 최근 위치로
  useEffect(() => {
    if (value && (value.latitude || value.longitude)) return;
    let alive = true;
    (async () => {
      const perm = await Location.getForegroundPermissionsAsync().catch(() => null);
      if (!perm?.granted) return;
      const pos = await Location.getLastKnownPositionAsync({ maxAge: 10 * 60_000 }).catch(() => null);
      if (alive && pos) map.current?.focus(pos.coords.latitude, pos.coords.longitude, 17);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 가운데 주소 (디바운스)
  useEffect(() => {
    let alive = true;
    setResolving(true);
    onChangeRef.current({ ...center, label: '' });
    const id = setTimeout(async () => {
      const [addr] = await Location.reverseGeocodeAsync(center).catch(() => [] as Location.LocationGeocodedAddress[]);
      if (!alive) return;
      const l = shortAddress(addr);
      setLabel(l);
      setResolving(false);
      onChangeRef.current({ ...center, label: l });
    }, 600);
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [center]);

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    Keyboard.dismiss();
    setSearching(true);
    try {
      const [first] = await Location.geocodeAsync(q);
      if (!first) {
        Alert.alert('찾지 못했어요', '다른 주소나 건물 이름으로 검색하거나, 지도를 움직여 핀을 맞춰 주세요.');
        return;
      }
      map.current?.focus(first.latitude, first.longitude, 17);
    } catch {
      Alert.alert('검색하지 못했어요', '지도를 움직여 핀을 맞춰 주세요.');
    } finally {
      setSearching(false);
    }
  };

  const locate = async () => {
    setLocating(true);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('위치 권한 필요', '현재 위치로 이동하려면 위치 권한을 허용해 주세요.');
        return;
      }
      const pos =
        (await Location.getLastKnownPositionAsync({ maxAge: 60_000 })) ??
        (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
      const p = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
      setMe(p);
      map.current?.focus(p.latitude, p.longitude, 17);
    } catch {
      Alert.alert('현재 위치를 찾지 못했어요', '잠시 후 다시 시도하거나 지도를 움직여 주세요.');
    } finally {
      setLocating(false);
    }
  };

  return (
    <View>
      <View style={[styles.search, { backgroundColor: t.inputBg, borderColor: t.border }]}>
        <Icon name="search" size={18} color={t.sub} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={placeholder}
          placeholderTextColor={t.sub}
          returnKeyType="search"
          onSubmitEditing={search}
          style={[styles.searchInput, { color: t.text }]}
          accessibilityLabel="주소 검색"
        />
        {searching ? (
          <ActivityIndicator size="small" color={t.primary} />
        ) : query ? (
          <Pressable onPress={search} hitSlop={8} accessibilityRole="button" accessibilityLabel="검색">
            <Text style={{ color: t.primary, fontWeight: '700' }}>검색</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={{ height, marginTop: 10 }}>
        <StopMap
          ref={map}
          stops={NO_STOPS}
          me={me}
          height={height}
          initialCenter={initial}
          onMoved={(c) => setCenter({ latitude: c.latitude, longitude: c.longitude })}
        />
        {/* 가운데 고정 핀: 핀 끝이 지도 중심 */}
        <View pointerEvents="none" style={styles.pinWrap}>
          <Icon name="location-sharp" size={44} color={t.danger} style={styles.pin} />
        </View>
        <View pointerEvents="none" style={styles.bubbleWrap}>
          <View style={[styles.bubble, { backgroundColor: t.card }]}>
            {resolving && !label ? (
              <ActivityIndicator size="small" color={t.sub} />
            ) : (
              <Text style={{ color: t.text, fontSize: 13, fontWeight: '700' }} numberOfLines={1}>
                {label || '지도를 움직여 핀을 맞춰 주세요'}
              </Text>
            )}
          </View>
        </View>
        <Pressable
          onPress={locate}
          accessibilityRole="button"
          accessibilityLabel="현재 위치"
          style={({ pressed }) => [styles.locate, { backgroundColor: t.card, opacity: pressed ? 0.8 : 1 }]}
        >
          {locating ? <ActivityIndicator size="small" color={t.primary} /> : <Icon name="locate" size={18} color={t.primary} />}
          <Text style={{ color: t.primary, fontWeight: '700', fontSize: 13, marginLeft: 4 }}>현재 위치</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    minHeight: 46,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 10, marginLeft: 8 },
  pinWrap: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  // 아이콘 아래 끝이 가운데에 오도록 위로 반만큼 올림
  pin: { marginBottom: 44, textShadowColor: 'rgba(0,0,0,0.25)', textShadowRadius: 3 },
  bubbleWrap: { position: 'absolute', left: 16, right: 16, top: '50%', marginTop: 8, alignItems: 'center' },
  bubble: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
    maxWidth: '100%',
    minHeight: 30,
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  locate: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    height: 36,
    borderRadius: 18,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
});
