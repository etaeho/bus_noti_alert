/**
 * 정류장 탭 (첫 화면) - 지도 + 바텀시트
 *  - 화면 전체가 지도: 즐겨찾기 · 가까운 정류장이 핀으로 표시되고, 누르면 아래 시트에 실시간 도착 정보
 *  - 시트 위쪽 칩: 즐겨찾기(이름) → 바로 전환, "주변 N" → 가까운 정류장 목록
 *  - 시트는 손잡이를 끌어 올리거나 내릴 수 있음
 */
import { router, useFocusEffect } from 'expo-router';
import { setStatusBarStyle } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  PanResponder,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TripCard, TripSetupCard } from '../../components/TripCard';
import { LiveArrivals } from '../../components/LiveArrivals';
import { NamePrompt } from '../../components/NamePrompt';
import { StopMap, type MapStop, type StopMapHandle } from '../../components/StopMap';
import { Button, Icon, useTheme } from '../../components/ui';
import { useFavorites } from '../../components/useFavorites';
import { distanceM } from '../../core/decide';
import type { Trip } from '../../core/trip.types';
import type { RideAlert, RideRuntimeState, StopCandidate, StopDirection } from '../../core/types';
import { resolveDirection } from '../../services/directionCache';
import { setPickedStop } from '../../services/pickerStore';
import { openStopDetail } from '../../services/stopNav';
import {
  getApiKey,
  getFavorites,
  getRide,
  getRideState,
  isStaleDirection,
  moveFavorite,
  removeFavorite,
  renameFavorite,
  stopKeyOf,
  type FavoriteStop,
} from '../../services/storage';
import { pickTripsForNow, getTrips } from '../../services/trips';
import { useNearbyStops } from '../../services/useNearbyStops';

function formatDist(m?: number): string {
  if (m === undefined || !Number.isFinite(m)) return '';
  return m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`;
}

function withDirSuffix(label: string): string {
  if (!label) return '';
  return /방면$/.test(label) ? label : `${label} 방면`;
}

type Mode = 'list' | 'stop';

export default function StopsScreen() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const mapRef = useRef<StopMapHandle>(null);
  const fav = useFavorites();
  const nearby = useNearbyStops(8);

  const [favorites, setFavorites] = useState<FavoriteStop[]>([]);
  const [hasKey, setHasKey] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('list');
  const [renaming, setRenaming] = useState<FavoriteStop | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [dir, setDir] = useState<StopDirection | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [areaH, setAreaH] = useState(0);
  const [ride, setRide] = useState<RideAlert | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [rideSt, setRideSt] = useState<RideRuntimeState | null>(null);

  // ── 데이터 ──
  const load = useCallback(async () => {
    const [f, k, rd, rds, tr] = await Promise.all([
      getFavorites(),
      getApiKey(),
      getRide(),
      getRideState(),
      getTrips().catch(() => [] as Trip[]),
    ]);
    setTrips(tr);
    setFavorites(f);
    setHasKey(!!k);
    setRide(rd);
    setRideSt(rds);
    await fav.refresh();
  }, [fav]);

  useFocusEffect(
    useCallback(() => {
      void load();
      // 지도 위에서는 상태 표시줄 아이콘을 어둡게
      setStatusBarStyle('dark');
      return () => setStatusBarStyle('auto');
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );

  useEffect(() => {
    void nearby.load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void getFavorites().then(setFavorites);
  }, [fav.keys]);

  // 하차 알림 진행 중이면 남은 정거장 갱신
  useEffect(() => {
    if (!ride?.active) return;
    const id = setInterval(async () => {
      const [rd, rds] = await Promise.all([getRide(), getRideState()]);
      setRide(rd);
      setRideSt(rds);
    }, 5000);
    return () => clearInterval(id);
  }, [ride?.active]);

  // 예전 버전이 저장한 추정 방면은 실제 방면으로 다시 확인
  const refreshingDirs = useRef(false);
  useEffect(() => {
    const stale = favorites.filter((f) => isStaleDirection(f.directionLabel));
    if (!stale.length || refreshingDirs.current || !hasKey) return;
    refreshingDirs.current = true;
    void (async () => {
      for (const f of stale) {
        try {
          await resolveDirection(f.stop);
        } catch {
          // 다음 기회에
        }
      }
      setFavorites(await getFavorites());
      refreshingDirs.current = false;
    })();
  }, [favorites, hasKey]);

  // 지금 보여 줄 경로 (지금 위치·시간대에 맞는 것, 최대 2개)
  const shownTrips = useMemo(() => {
    try {
      return pickTripsForNow(trips, nearby.me, Date.now()).slice(0, 2);
    } catch {
      return trips.filter((x) => x.enabled).slice(0, 2);
    }
  }, [trips, nearby.me]);

  // 지도에 올릴 정류장 = 즐겨찾기 + 가까운 정류장
  const allStops = useMemo(() => {
    const m = new Map<string, { stop: StopCandidate; label: string }>();
    for (const f of favorites) m.set(f.key, { stop: f.stop, label: f.nickname || f.stop.stopName });
    for (const s of nearby.stops) {
      const k = stopKeyOf(s);
      if (!m.has(k)) m.set(k, { stop: s, label: s.stopName });
    }
    return m;
  }, [favorites, nearby.stops]);

  const mapStops: MapStop[] = useMemo(
    () =>
      [...allStops.entries()]
        .filter(([, v]) => v.stop.latitude != null && v.stop.longitude != null)
        .map(([id, v]) => ({ id, latitude: v.stop.latitude!, longitude: v.stop.longitude!, label: v.label })),
    [allStops],
  );

  const userPicked = useRef(false);

  const selected = selectedKey ? allStops.get(selectedKey) : undefined;
  const selectedFav = favorites.find((f) => f.key === selectedKey);

  // 선택 정류장의 방면 (지도 화살표 · 머리말)
  useEffect(() => {
    setDir(null);
    setUpdatedAt(null);
    if (!selected || !hasKey) return;
    let alive = true;
    void resolveDirection(selected.stop, nearby.stops, 6 * 3600_000)
      .then((d) => alive && setDir(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, hasKey]);

  const dirLabel = (() => {
    if (selectedFav && !isStaleDirection(selectedFav.directionLabel)) return selectedFav.directionLabel;
    const nd = selectedKey ? nearby.directions[selectedKey] : undefined;
    if (nd && typeof nd === 'object' && nd.label) return nd.label;
    return dir?.label ?? '';
  })();

  const dist =
    selected?.stop.distanceM ??
    (nearby.me && selected?.stop.latitude != null && selected.stop.longitude != null
      ? distanceM(nearby.me.latitude, nearby.me.longitude, selected.stop.latitude, selected.stop.longitude)
      : undefined);

  const arrowTo =
    dir?.nextLatitude != null && dir.nextLongitude != null ? { latitude: dir.nextLatitude, longitude: dir.nextLongitude } : null;

  // ── 바텀시트 ──
  const expandedTop = insets.top + 76; // 검색창 아래
  const collapsedTop = Math.max(expandedTop + 40, Math.round(areaH * 0.43));
  const travel = Math.max(0, collapsedTop - expandedTop);
  const y = useRef(new Animated.Value(0)).current; // 0 = 펼침, travel = 접힘
  const yNow = useRef(0);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const id = y.addListener(({ value }) => (yNow.current = value));
    return () => y.removeListener(id);
  }, [y]);

  useEffect(() => {
    if (!travel) return;
    y.setValue(expanded ? 0 : travel);
    // 높이가 정해졌을 때 한 번만
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [travel]);

  const snap = useCallback(
    (open: boolean) => {
      setExpanded(open);
      Animated.spring(y, { toValue: open ? 0 : travel, useNativeDriver: true, bounciness: 2, speed: 16 }).start();
    },
    [travel, y],
  );

  const startY = useRef(0);
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderGrant: () => {
          y.stopAnimation();
          startY.current = yNow.current;
        },
        onPanResponderMove: (_, g) => y.setValue(Math.min(travel, Math.max(0, startY.current + g.dy))),
        onPanResponderRelease: (_, g) => {
          const end = startY.current + g.dy;
          snap(g.vy < -0.4 ? true : g.vy > 0.4 ? false : end < travel / 2);
        },
        onPanResponderTerminate: () => snap(yNow.current < travel / 2),
      }),
    [travel, y, snap],
  );

  // ── 동작 ──
  const select = (key: string) => {
    userPicked.current = true;
    setSelectedKey(key);
    setMode('stop');
    const s = allStops.get(key)?.stop;
    if (s?.latitude != null && s.longitude != null) mapRef.current?.focus(s.latitude, s.longitude, 17);
  };

  const backToList = () => {
    setMode('list');
    setSelectedKey(null);
    if (nearby.me) mapRef.current?.focus(nearby.me.latitude, nearby.me.longitude, 16);
  };

  const toggleStar = () => {
    if (!selected) return;
    void fav.toggle(selected.stop, dirLabel);
  };

  const favMenu = (f: FavoriteStop, i: number) =>
    Alert.alert(f.nickname || f.stop.stopName, f.stop.stopName, [
      { text: '이름 바꾸기', onPress: () => setRenaming(f) },
      ...(i > 0
        ? [
            {
              text: '앞으로 옮기기',
              onPress: async () => {
                await moveFavorite(f.key, -1);
                await load();
              },
            },
          ]
        : []),
      {
        text: '즐겨찾기 삭제',
        style: 'destructive' as const,
        onPress: async () => {
          await removeFavorite(f.key);
          await load();
        },
      },
      { text: '닫기', style: 'cancel' as const },
    ]);

  const goMyLocation = () => {
    if (nearby.me) mapRef.current?.focus(nearby.me.latitude, nearby.me.longitude, 17);
    void nearby.load(true);
  };

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    await nearby.load(false);
    setRefreshKey((k) => k + 1);
    setRefreshing(false);
  };

  const onLayout = (e: LayoutChangeEvent) => setAreaH(e.nativeEvent.layout.height);
  const visibleSheetH = areaH - collapsedTop;
  const starOn = !!selectedKey && fav.keys.has(selectedKey);

  return (
    <View style={{ flex: 1, backgroundColor: '#E9EDF1' }} onLayout={onLayout}>
      {/* 지도 */}
      {areaH > 0 && (nearby.me || selected || nearby.attempted) ? (
        <View style={StyleSheet.absoluteFill}>
          <StopMap
            ref={mapRef}
            flat
            height={areaH}
            stops={mapStops}
            selectedId={selectedKey}
            me={nearby.me}
            arrowTo={arrowTo}
            bottomInset={visibleSheetH}
            onSelect={select}
          />
        </View>
      ) : null}

      {/* 떠 있는 검색창 */}
      <View style={[styles.topBar, { top: insets.top + 12 }]}>
        <Pressable
          onPress={() => router.push({ pathname: '/stop-picker', params: { purpose: 'view', focus: '1' } })}
          style={[styles.searchPill, styles.float]}
          accessibilityRole="search"
        >
          <Icon name="search" size={19} color="#6E7681" />
          <Text style={styles.searchText}>정류장 검색</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            backToList();
            snap(true);
          }}
          style={[styles.roundBtn, styles.float]}
          accessibilityLabel="즐겨찾기"
        >
          <Icon name="star" size={21} color="#FFB800" />
        </Pressable>
      </View>

      {/* 하차 알림 진행 중 */}
      {ride?.active ? (
        <Pressable
          onPress={() => router.push('/ride')}
          style={[styles.rideBanner, styles.float, { top: insets.top + 70, backgroundColor: t.text }]}
          accessibilityRole="button"
          accessibilityLabel="하차 알림 보기"
        >
          <Icon name="flag" size={16} color={t.card} />
          <Text style={[styles.rideText, { color: t.card }]} numberOfLines={1}>
            {ride.routeNo}번 · {ride.stopName || ride.stopNo}
          </Text>
          <Text style={[styles.rideCnt, { color: t.card }]}>
            {rideSt?.lastCnt != null ? (rideSt.lastCnt <= 0 ? '곧 도착' : `${rideSt.lastCnt}정거장 전`) : '확인 중'}
          </Text>
          <Icon name="chevron-forward" size={16} color={t.card} />
        </Pressable>
      ) : null}

      {/* 내 위치 */}
      <Animated.View
        style={[styles.myLoc, { top: collapsedTop - 60, opacity: y.interpolate({ inputRange: [0, Math.max(1, travel)], outputRange: [0, 1] }) }]}
        pointerEvents={expanded ? 'none' : 'auto'}
      >
        <Pressable onPress={goMyLocation} style={[styles.roundBtn, styles.float, { width: 46, height: 46 }]} accessibilityLabel="내 위치">
          {nearby.loading ? <ActivityIndicator size="small" /> : <Icon name="navigate" size={20} color={t.primary} />}
        </Pressable>
      </Animated.View>

      {/* 바텀시트 */}
      {areaH > 0 ? (
        <Animated.View
          style={[
            styles.sheet,
            { top: expandedTop, backgroundColor: t.card, shadowColor: t.shadow, transform: [{ translateY: y }] },
          ]}
        >
          <View {...pan.panHandlers}>
            <Pressable onPress={() => snap(!expanded)} style={styles.grabArea} accessibilityLabel={expanded ? '시트 내리기' : '시트 올리기'}>
              <View style={[styles.grabber, { backgroundColor: t.border }]} />
            </Pressable>

            {mode === 'stop' && selected ? (
              <View style={styles.sheetHead}>
                <Pressable onPress={backToList} hitSlop={10} style={[styles.backBtn, { backgroundColor: t.chip }]} accessibilityLabel="즐겨찾는 정류장 목록으로">
                  <Icon name="chevron-back" size={20} color={t.text} />
                </Pressable>
                <Pressable style={{ flex: 1 }} onPress={() => openStopDetail(selected.stop, dirLabel)}>
                  <Text style={[styles.stopTitle, { color: t.text }]} numberOfLines={1}>
                    {selectedFav?.nickname || selected.stop.stopName}
                  </Text>
                  <Text style={[styles.stopSub, { color: t.sub }]} numberOfLines={1}>
                    {[
                      selectedFav?.nickname ? selected.stop.stopName : '',
                      selected.stop.stopNo,
                      withDirSuffix(dirLabel),
                      formatDist(dist),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={toggleStar}
                  style={[styles.starBtn, { backgroundColor: starOn ? '#FFF6DB' : t.chip }]}
                  accessibilityLabel={starOn ? '즐겨찾기 해제' : '즐겨찾기 추가'}
                >
                  <Icon name={starOn ? 'star' : 'star-outline'} size={21} color={starOn ? '#FFB800' : t.sub} />
                </Pressable>
              </View>
            ) : (
              <View style={[styles.sheetHead, { paddingBottom: 8 }]}>
                <Text style={[styles.stopTitle, { color: t.text, flex: 1 }]}>{trips.length ? '오늘의 이동' : '즐겨찾는 정류장'}</Text>
              </View>
            )}
          </View>

          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: travel + 32 }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
          >
            {!hasKey ? (
              <Pressable onPress={() => router.push('/settings')} style={[styles.notice, { backgroundColor: t.warningSoft }]}>
                <Text style={{ color: t.text, fontWeight: '700', fontSize: 15 }}>API 키를 먼저 입력해 주세요</Text>
                <Text style={{ color: t.sub, marginTop: 2 }}>설정 탭에서 공공데이터포털 인증키를 입력하면 버스 정보를 볼 수 있습니다.</Text>
              </Pressable>
            ) : null}

            {mode === 'stop' ? (
              selected ? (
                hasKey ? (
                  <>
                    <LiveArrivals
                      key={`${selectedKey}-${refreshKey}`}
                      sheet
                      intervalSec={20}
                      onUpdated={setUpdatedAt}
                      query={{
                        region: selected.stop.region,
                        stopNo: selected.stop.stopNo,
                        stationId: selected.stop.stationId,
                        cityCode: selected.stop.cityCode,
                        stopName: selected.stop.stopName,
                      }}
                    />
                    <View style={styles.footRow}>
                      <Text style={{ color: t.sub, fontSize: 12 }}>
                        {updatedAt ? `${updatedAt.toLocaleTimeString('ko-KR', { hour12: false })} 기준 · 20초마다 갱신` : ''}
                      </Text>
                      <Pressable onPress={() => openStopDetail(selected.stop, dirLabel)} hitSlop={8}>
                        <Text style={{ color: t.primary, fontWeight: '700', fontSize: 13 }}>정류장 자세히</Text>
                      </Pressable>
                    </View>
                    <View style={styles.actions}>
                      <Pressable
                        onPress={() => {
                          setPickedStop('alarm', { stop: selected.stop, direction: dir });
                          router.push('/alarm/new');
                        }}
                        style={({ pressed }) => [styles.action, { backgroundColor: t.primarySoft, opacity: pressed ? 0.7 : 1 }]}
                        accessibilityRole="button"
                      >
                        <Icon name="alarm-outline" size={18} color={t.primary} />
                        <Text style={[styles.actionText, { color: t.primary }]}>도착 알림 만들기</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          if (!ride?.active) setPickedStop('ride', { stop: selected.stop, direction: dir });
                          router.push('/ride');
                        }}
                        style={({ pressed }) => [styles.action, { backgroundColor: t.chip, opacity: pressed ? 0.7 : 1, marginLeft: 8 }]}
                        accessibilityRole="button"
                      >
                        <Icon name="flag-outline" size={18} color={t.text} />
                        <Text style={[styles.actionText, { color: t.text }]}>{ride?.active ? '하차 알림 보기' : '여기서 내리기'}</Text>
                      </Pressable>
                    </View>
                  </>
                ) : null
              ) : (
                <View style={{ paddingVertical: 24, alignItems: 'center' }}>
                  {nearby.needsPermission ? (
                    <>
                      <Text style={{ color: t.sub, marginBottom: 12, textAlign: 'center' }}>
                        위치를 허용하면 가까운 정류장을 지도에 바로 보여 드립니다.
                      </Text>
                      <Button title="위치 권한 허용" icon="location" small onPress={() => void nearby.load(true)} />
                    </>
                  ) : nearby.error ? (
                    hasKey ? <Text style={{ color: t.danger }}>{nearby.error}</Text> : null
                  ) : (
                    <ActivityIndicator />
                  )}
                </View>
              )
            ) : (
              <>
                {hasKey ? (
                  trips.length ? (
                    shownTrips.map((tr) => <TripCard key={`${tr.id}-${refreshKey}`} trip={tr} />)
                  ) : (
                    <TripSetupCard />
                  )
                ) : null}
                {trips.length ? (
                  <View style={styles.nearHead}>
                    <Text style={{ color: t.sub, fontSize: 13, fontWeight: '700', flex: 1 }}>즐겨찾는 정류장</Text>
                    {favorites.length ? <Text style={{ color: t.sub, fontSize: 12 }}>길게 눌러 편집</Text> : null}
                  </View>
                ) : null}
                {favorites.length === 0 ? (
                  <View style={[styles.favEmpty, { backgroundColor: t.bg }]}>
                    <Icon name="star-outline" size={22} color={t.sub} />
                    <Text style={{ color: t.sub, marginLeft: 10, flex: 1, lineHeight: 19 }}>
                      지도나 아래 목록에서 정류장을 고른 뒤 별 버튼을 누르면 여기에 모아 보여 드려요.
                    </Text>
                  </View>
                ) : (
                  favorites.map((f, i) => {
                    const dirOk = f.directionLabel && !isStaleDirection(f.directionLabel);
                    return (
                      <Pressable
                        key={f.key}
                        onPress={() => select(f.key)}
                        onLongPress={() => favMenu(f, i)}
                        style={({ pressed }) => [styles.favCard, { backgroundColor: t.bg, opacity: pressed ? 0.75 : 1 }]}
                        accessibilityRole="button"
                      >
                        <View style={styles.favHead}>
                          <View style={{ flex: 1 }}>
                            <Text style={{ color: t.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
                              {f.nickname || f.stop.stopName}
                            </Text>
                            <Text style={{ color: t.sub, fontSize: 12.5, marginTop: 1 }} numberOfLines={1}>
                              {[f.nickname ? f.stop.stopName : '', f.stop.stopNo, dirOk ? withDirSuffix(f.directionLabel) : '']
                                .filter(Boolean)
                                .join(' · ')}
                            </Text>
                          </View>
                          <Icon name="chevron-forward" size={18} color={t.sub} />
                        </View>
                        {hasKey && i < 3 ? (
                          <LiveArrivals
                            key={`${f.key}-${refreshKey}`}
                            sheet
                            maxRows={2}
                            intervalSec={30}
                            query={{
                              region: f.stop.region,
                              stopNo: f.stop.stopNo,
                              stationId: f.stop.stationId,
                              cityCode: f.stop.cityCode,
                              stopName: f.stop.stopName,
                            }}
                          />
                        ) : (
                          <Text style={{ color: t.primary, fontSize: 13, fontWeight: '600', marginTop: 6 }}>눌러서 도착 정보 보기</Text>
                        )}
                      </Pressable>
                    );
                  })
                )}

                <View style={styles.nearHead}>
                  <Text style={{ color: t.sub, fontSize: 13, fontWeight: '700', flex: 1 }}>내 주변 정류장</Text>
                  <Pressable onPress={() => void nearby.load(true)} hitSlop={10} accessibilityLabel="주변 정류장 새로고침">
                    {nearby.loading ? <ActivityIndicator size="small" /> : <Icon name="refresh" size={18} color={t.sub} />}
                  </Pressable>
                </View>
                {nearby.needsPermission ? (
                  <View style={{ paddingVertical: 8 }}>
                    <Text style={{ color: t.sub, marginBottom: 10 }}>현재 위치를 허용하면 주변 정류장을 지도에 보여 드립니다.</Text>
                    <Button title="위치 권한 허용" icon="location" small onPress={() => void nearby.load(true)} />
                  </View>
                ) : nearby.error ? (
                  hasKey ? <Text style={{ color: t.danger, paddingVertical: 8 }}>{nearby.error}</Text> : null
                ) : nearby.stops.length === 0 ? (
                  [0, 1].map((i) => <View key={i} style={[styles.skeleton, { backgroundColor: t.chip }]} />)
                ) : (
                  nearby.stops.map((s, i) => {
                    const k = stopKeyOf(s);
                    const d = nearby.directions[k];
                    const sub = d && typeof d === 'object' ? (d.label ? withDirSuffix(d.label) : d.routes.slice(0, 6).join(' · ')) : '';
                    const on = fav.keys.has(k);
                    return (
                      <Pressable
                        key={k}
                        onPress={() => select(k)}
                        style={[styles.nearRow, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: t.border }]}
                      >
                        <View style={[styles.pinDot, { backgroundColor: t.primarySoft }]}>
                          <Icon name="location" size={15} color={t.primary} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={{ color: t.text, fontWeight: '600', fontSize: 15 }} numberOfLines={1}>
                            {s.stopName}
                          </Text>
                          {sub ? (
                            <Text style={{ color: t.sub, fontSize: 12.5 }} numberOfLines={1}>
                              {sub}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={{ color: t.sub, fontSize: 13, marginRight: 6 }}>{formatDist(s.distanceM)}</Text>
                        <Pressable
                          onPress={() => void fav.toggle(s, d && typeof d === 'object' ? d.label : '')}
                          hitSlop={10}
                          style={{ padding: 4 }}
                          accessibilityLabel={on ? '즐겨찾기 해제' : '즐겨찾기 추가'}
                        >
                          <Icon name={on ? 'star' : 'star-outline'} size={21} color={on ? '#FFB800' : t.sub} />
                        </Pressable>
                      </Pressable>
                    );
                  })
                )}
              </>
            )}
          </ScrollView>
        </Animated.View>
      ) : null}

      {fav.prompt}
      <NamePrompt
        visible={!!renaming}
        title="즐겨찾기 이름 바꾸기"
        message={renaming ? `${renaming.stop.stopName}${renaming.directionLabel ? `\n→ ${renaming.directionLabel}` : ''}` : ''}
        initial={renaming?.nickname ?? ''}
        placeholder={renaming?.stop.stopName}
        suggestions={['집 앞', '회사', '학교', '출근길', '퇴근길']}
        onCancel={() => setRenaming(null)}
        onSubmit={async (name) => {
          if (renaming) await renameFavorite(renaming.key, name);
          setRenaming(null);
          await load();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  float: {
    shadowColor: '#111418',
    shadowOpacity: 0.12,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 5,
  },
  topBar: { position: 'absolute', left: 16, right: 16, flexDirection: 'row' },
  searchPill: {
    flex: 1,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#FFFFFF',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    marginRight: 10,
  },
  searchText: { color: '#6E7681', fontSize: 15.5, marginLeft: 8 },
  roundBtn: { width: 48, height: 48, borderRadius: 24, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' },
  myLoc: { position: 'absolute', right: 16 },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    shadowOpacity: 0.1,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: -6 },
    elevation: 12,
  },
  grabArea: { alignItems: 'center', paddingTop: 8, paddingBottom: 6 },
  grabber: { width: 38, height: 5, borderRadius: 3 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingTop: 6 },
  stopTitle: { fontSize: 20, fontWeight: '800', letterSpacing: -0.5 },
  stopSub: { fontSize: 13, marginTop: 1 },
  starBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', marginLeft: 10 },
  chips: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 6 },
  chip: { flexDirection: 'row', alignItems: 'center', height: 40, paddingHorizontal: 16, borderRadius: 20, marginRight: 8 },
  chipText: { fontSize: 13.5, maxWidth: 140 },
  notice: { borderRadius: 14, padding: 14, marginTop: 8 },
  footRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 },
  nearRow: { flexDirection: 'row', alignItems: 'center', minHeight: 60, paddingVertical: 8 },
  pinDot: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  skeleton: { height: 50, borderRadius: 10, marginVertical: 6 },
  backBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', marginRight: 10 },
  favEmpty: { flexDirection: 'row', alignItems: 'center', borderRadius: 14, padding: 14, marginTop: 4 },
  favCard: { borderRadius: 16, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 6, marginTop: 10 },
  favHead: { flexDirection: 'row', alignItems: 'center' },
  nearHead: { flexDirection: 'row', alignItems: 'center', marginTop: 22, marginBottom: 2 },
  rideBanner: {
    position: 'absolute',
    left: 16,
    right: 16,
    height: 44,
    borderRadius: 22,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  rideText: { flex: 1, fontSize: 14, fontWeight: '600', marginLeft: 8 },
  rideCnt: { fontSize: 14, fontWeight: '800', marginRight: 4, fontVariant: ['tabular-nums'] },
  actions: { flexDirection: 'row', marginTop: 14 },
  action: { flex: 1, height: 48, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  actionText: { fontSize: 14.5, fontWeight: '700', marginLeft: 6 },
  moreBtn: { alignItems: 'center', justifyContent: 'center', height: 46, borderRadius: 14, marginTop: 14 },
});
