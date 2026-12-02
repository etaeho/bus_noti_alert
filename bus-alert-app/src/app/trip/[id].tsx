/**
 * 경로 설정 (출근길 · 퇴근길 · 기타)
 *  출발지 → 구간들(버스 / 대전 1호선) → 도착지, 걷는 속도, 차 비교, 자동 안내 시간대 · 요일 · 출발지 반경
 *  퇴근 후 운동·학원에서 출발하는 경로는 출발지를 바꿔 따로 만든다 → 그곳을 나설 때 안내
 *  차로 가는 날: 목표 도착 시각 · 요일 · 날짜 · 캘린더 키워드 · 역까지 차 구간
 */
import * as Location from 'expo-location';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { Button, Card, Chip, Field, Icon, Label, ListRow, Muted, SectionTitle, TimeStepper, ToggleRow, useTheme, type Theme } from '../../components/ui';
import { stopRoutes } from '../../core/busApi';
import { minText } from '../../core/commute';
import { distanceM } from '../../core/decide';
import { DAEJEON_LINE1, DAEJEON_LINE1_STATIONS, findNearestStations } from '../../core/subway';
import { DEPART_LEAD_CHOICES, departLeadMin } from '../../core/depart';
import { DEFAULT_CAR_KEYWORDS, localDateKey } from '../../core/modes';
import { lineLabel, parkRideIndex, walkSecBetween } from '../../core/trip';
import type { BusSegment, LatLng, Place, Station, SubwaySegment, TransitSegment, Trip, TripKind } from '../../core/trip.types';
import { WEEKDAY_LABELS, type StopCandidate, type Weekday } from '../../core/types';
import { requestLocationPermissions } from '../../services/background';
import { displayStopName, takePickedStop } from '../../services/pickerStore';
import { applyMonitoringChanges } from '../../services/runtime';
import { getApiKey } from '../../services/storage';
import { deleteTrip, getTrips, newTrip, syncTripGeofences, upsertTrip } from '../../services/trips';

const SPEEDS = [
  { v: 3.5, label: '천천히' },
  { v: 4.5, label: '보통' },
  { v: 5.5, label: '빠르게' },
];
const KINDS: { kind: TripKind; label: string }[] = [
  { kind: 'work', label: '출근길' },
  { kind: 'home', label: '퇴근길' },
  { kind: 'other', label: '기타' },
];
const DEFAULT_LABELS = ['', '출근길', '퇴근길', '기타', '이동'];
const ORIGIN_NAMES = ['집', '회사', '헬스장', '학원'];
const DEST_NAMES = ['회사', '집', '학교'];
const RADII = [100, 150, 250, 400];

const EMPTY_STOP: StopCandidate = { region: 'daejeon', cityCode: '', stopNo: '', stopName: '', stationId: '' };

const hasPlace = (p: Place) => !!(p.latitude && p.longitude);
const hasStop = (s: StopCandidate) => !!(s.stationId || s.stopNo);
const stopPoint = (s: StopCandidate): LatLng | null =>
  s.latitude != null && s.longitude != null && (s.latitude || s.longitude) ? { latitude: s.latitude, longitude: s.longitude } : null;

function segBoardPoint(seg: TransitSegment): LatLng | null {
  return seg.mode === 'bus' ? stopPoint(seg.board) : seg.board;
}
function segAlightPoint(seg: TransitSegment): LatLng | null {
  return seg.mode === 'bus' ? stopPoint(seg.alight) : seg.alight;
}
function stationName(s: Station): string {
  return /역$/.test(s.name) ? s.name : `${s.name}역`;
}
function fmtDist(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`;
}
function segComplete(seg: TransitSegment): boolean {
  return seg.mode === 'bus' ? hasStop(seg.board) && hasStop(seg.alight) : !!seg.board && !!seg.alight && seg.board.id !== seg.alight.id;
}

/** 역 고르기 (모달) 상태 */
interface StationPick {
  /** 편집할 구간 번호, 'new' 면 새 구간 */
  seg: number | 'new';
  which: 'board' | 'alight';
  /** 가까운 역을 먼저 보여 줄 기준점 */
  ref: LatLng | null;
  /** 새 구간: 먼저 고른 타는 역 */
  board?: Station;
}

export default function TripEditScreen() {
  const t = useTheme();
  const params = useLocalSearchParams<{ id: string; kind?: string; label?: string }>();
  const isNew = !params.id || params.id === 'new';
  const initKind: TripKind = params.kind === 'home' || params.kind === 'other' ? params.kind : 'work';
  const [trip, setTrip] = useState<Trip | null>(() => (isNew ? newTrip(initKind, params.label || undefined) : null));
  const [busy, setBusy] = useState('');
  const [saving, setSaving] = useState(false);
  const [stationPick, setStationPick] = useState<StationPick | null>(null);
  const tripRef = useRef(trip);
  tripRef.current = trip;

  useEffect(() => {
    if (isNew) return;
    void getTrips()
      .then((l) => {
        const found = l.find((x) => x.id === params.id);
        setTrip(found ?? newTrip(initKind, params.label || undefined));
      })
      .catch((e) => Alert.alert('경로를 불러오지 못했습니다', (e as Error).message));
  }, [params.id, isNew, initKind, params.label]);

  // 정류장 선택에서 돌아오면 (purpose: trip-<i>-board / trip-<i>-alight)
  useFocusEffect(
    useCallback(() => {
      const cur = tripRef.current;
      if (!cur) return;
      cur.segments.forEach((_, i) => {
        for (const which of ['board', 'alight'] as const) {
          const picked = takePickedStop(`trip-${i}-${which}`);
          if (!picked) continue;
          const stop: StopCandidate = { ...picked.stop, stopName: displayStopName(picked) };
          setTrip((p) => {
            if (!p) return p;
            const seg = p.segments[i];
            if (!seg || seg.mode !== 'bus') return p;
            const nextSeg: BusSegment = { ...seg, [which]: stop, routes: [], learned: undefined };
            const segments = p.segments.map((s, j) => (j === i ? nextSeg : s));
            const next: Trip = { ...p, segments };
            // 도착지를 아직 안 정했으면 마지막 하차 정류장 위치로
            const pt = stopPoint(stop);
            if (which === 'alight' && i === p.segments.length - 1 && !hasPlace(p.destination) && pt) {
              next.destination = { ...p.destination, ...pt };
            }
            return next;
          });
        }
      });
    }, []),
  );

  if (!trip) return <ActivityIndicator style={{ marginTop: 40 }} />;
  const set = (patch: Partial<Trip>) => setTrip({ ...trip, ...patch });
  const setSegments = (segments: TransitSegment[]) => set({ segments });

  /** 구간 i 를 타기 전 위치 (출발지 또는 앞 구간 하차 위치) */
  const pointBefore = (i: number): LatLng | null =>
    i === 0 ? (hasPlace(trip.origin) ? trip.origin : null) : segAlightPoint(trip.segments[i - 1]);
  /** 구간 i 에서 내린 뒤 갈 위치 (다음 구간 탑승 위치 또는 도착지) */
  const pointAfter = (i: number): LatLng | null =>
    i < trip.segments.length - 1 ? segBoardPoint(trip.segments[i + 1]) : hasPlace(trip.destination) ? trip.destination : null;

  const setPlaceFromHere = async (which: 'origin' | 'destination') => {
    setBusy(which);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('위치 권한 필요', '현재 위치를 쓰려면 위치 권한을 허용해 주세요.');
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      setTrip((p) => (p ? { ...p, [which]: { ...p[which], latitude: pos.coords.latitude, longitude: pos.coords.longitude } } : p));
    } catch (e) {
      Alert.alert('위치를 가져오지 못했습니다', (e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const firstBoard = trip.segments.length ? segBoardPoint(trip.segments[0]) : null;
  const lastAlight = trip.segments.length ? segAlightPoint(trip.segments[trip.segments.length - 1]) : null;
  const usePoint = (which: 'origin' | 'destination', pt: LatLng | null) => {
    if (pt) set({ [which]: { ...trip[which], latitude: pt.latitude, longitude: pt.longitude } } as Partial<Trip>);
  };

  const setKind = (kind: TripKind) => {
    const def = KINDS.find((k) => k.kind === kind)!.label;
    set({ kind, label: DEFAULT_LABELS.includes(trip.label.trim()) ? (kind === 'other' ? '이동' : def) : trip.label });
  };

  // ── 구간 ──
  const pickStop = (i: number, which: 'board' | 'alight') =>
    router.push({ pathname: '/stop-picker', params: { purpose: `trip-${i}-${which}` } });

  const addBus = () => {
    const i = trip.segments.length;
    const seg: BusSegment = { mode: 'bus', board: EMPTY_STOP, alight: EMPTY_STOP, routes: [] };
    setSegments([...trip.segments, seg]);
    pickStop(i, 'board');
  };

  const addSubway = () => setStationPick({ seg: 'new', which: 'board', ref: pointBefore(trip.segments.length) });

  const editStation = (i: number, which: 'board' | 'alight') =>
    setStationPick({ seg: i, which, ref: which === 'board' ? pointBefore(i) : pointAfter(i) });

  const onStation = (st: Station) => {
    const pick = stationPick;
    if (!pick) return;
    if (pick.seg === 'new') {
      if (pick.which === 'board') {
        const dest = hasPlace(trip.destination) ? trip.destination : null;
        setStationPick({ seg: 'new', which: 'alight', ref: dest, board: st });
        return;
      }
      const seg: SubwaySegment = { mode: 'subway', region: 'daejeon', lineId: DAEJEON_LINE1, board: pick.board!, alight: st };
      const next: Trip = { ...trip, segments: [...trip.segments, seg] };
      if (!hasPlace(trip.destination)) next.destination = { ...trip.destination, latitude: st.latitude, longitude: st.longitude };
      setTrip(next);
      setStationPick(null);
      return;
    }
    const i = pick.seg;
    setSegments(
      trip.segments.map((s, j) => (j === i && s.mode === 'subway' ? { ...s, [pick.which]: st, learned: undefined } : s)),
    );
    setStationPick(null);
  };

  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= trip.segments.length) return;
    const segs = [...trip.segments];
    [segs[i], segs[j]] = [segs[j], segs[i]];
    const pr = trip.parkRideSegment;
    set({ segments: segs, parkRideSegment: pr === i ? j : pr === j ? i : pr });
  };

  const removeSeg = (i: number) =>
    Alert.alert('구간 삭제', `${i + 1}번째 구간을 삭제할까요?`, [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: () =>
          setTrip((p) =>
            p ? { ...p, segments: p.segments.filter((_, j) => j !== i), parkRideSegment: p.parkRideSegment === i ? undefined : p.parkRideSegment != null && p.parkRideSegment > i ? p.parkRideSegment - 1 : p.parkRideSegment } : p,
          ),
      },
    ]);

  const toggleRoute = (i: number, r: string) =>
    setSegments(
      trip.segments.map((s, j) =>
        j === i && s.mode === 'bus' ? { ...s, routes: s.routes.includes(r) ? s.routes.filter((x) => x !== r) : [...s.routes, r] } : s,
      ),
    );

  const toggleDay = (d: Weekday) =>
    set({ days: trip.days.includes(d) ? trip.days.filter((x) => x !== d) : ([...trip.days, d].sort() as Weekday[]) });

  // ── 저장 / 삭제 ──
  const save = async () => {
    if (!trip.label.trim()) return Alert.alert('이름 필요', '경로 이름을 입력해 주세요.');
    if (!hasPlace(trip.origin)) return Alert.alert('출발지 필요', `${trip.origin.name || '출발지'} 위치를 정해 주세요.`);
    if (!trip.segments.length) return Alert.alert('구간 필요', '버스 구간이나 지하철 구간을 하나 이상 추가해 주세요.');
    const bad = trip.segments.findIndex((s) => !segComplete(s));
    if (bad >= 0) return Alert.alert('구간 확인', `${bad + 1}번째 구간의 타는 곳과 내리는 곳을 모두 골라 주세요.`);
    const todayKey = localDateKey(Date.now());
    const final: Trip = {
      ...trip,
      // 지난 날짜는 정리
      carDates: trip.carDates?.filter((d) => d >= todayKey),
      label: trip.label.trim(),
      origin: { ...trip.origin, name: trip.origin.name.trim() || '출발지' },
      destination: hasPlace(trip.destination)
        ? { ...trip.destination, name: trip.destination.name.trim() || '도착지' }
        : { name: trip.destination.name.trim() || '도착지', latitude: lastAlight?.latitude ?? 0, longitude: lastAlight?.longitude ?? 0 },
    };
    setSaving(true);
    try {
      await upsertTrip(final);
      if (final.enabled) {
        const perm = await requestLocationPermissions();
        if (!perm.background) {
          Alert.alert(
            '위치 "항상 허용"이 필요해요',
            `${final.origin.name}을(를) 나설 때 자동으로 알려 드리려면 위치를 "항상 허용"으로 바꿔 주세요. 앱을 열면 언제든 안내를 볼 수 있습니다.`,
          );
        }
      }
      await syncTripGeofences();
      void applyMonitoringChanges().catch(() => {});
      router.back();
    } catch (e) {
      Alert.alert('저장하지 못했습니다', (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = () =>
    Alert.alert('삭제', `${trip.label}을(를) 삭제할까요?`, [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteTrip(trip.id);
            await syncTripGeofences();
            void applyMonitoringChanges().catch(() => {});
            router.back();
          } catch (e) {
            Alert.alert('삭제하지 못했습니다', (e as Error).message);
          }
        },
      },
    ]);

  // ── 화면 조각 ──
  const placeCard = (which: 'origin' | 'destination') => {
    const p = trip[which];
    const isOrigin = which === 'origin';
    const alt = isOrigin ? firstBoard : lastAlight;
    return (
      <Card>
        <ListRow
          icon={isOrigin ? 'radio-button-on' : 'flag-outline'}
          title={isOrigin ? '출발지' : '도착지'}
          subtitle={hasPlace(p) ? `위치 저장됨 (${p.latitude.toFixed(4)}, ${p.longitude.toFixed(4)})` : isOrigin ? '위치를 정해 주세요' : '비우면 마지막 하차 위치'}
          right={hasPlace(p) ? <Icon name="checkmark-circle" size={20} color={t.success} /> : undefined}
          last
        />
        <Field value={p.name} onChangeText={(v) => set({ [which]: { ...p, name: v } } as Partial<Trip>)} placeholder={isOrigin ? '예: 집, 회사, 헬스장' : '예: 회사, 집'} />
        <View style={[styles.wrap, { marginTop: 10 }]}>
          {(isOrigin ? ORIGIN_NAMES : DEST_NAMES).map((n) => (
            <Chip key={n} label={n} selected={p.name === n} onPress={() => set({ [which]: { ...p, name: n } } as Partial<Trip>)} />
          ))}
        </View>
        <View style={styles.rowBtns}>
          <Button
            title={busy === which ? '확인 중…' : '지금 위치로'}
            icon="locate"
            small
            variant="secondary"
            onPress={() => void setPlaceFromHere(which)}
            style={styles.flexBtn}
          />
          <Button
            title={isOrigin ? '첫 탑승 위치' : '마지막 하차 위치'}
            small
            variant="ghost"
            onPress={() => usePoint(which, alt)}
            disabled={!alt}
            style={[styles.flexBtn, { marginLeft: 8 }]}
          />
        </View>
      </Card>
    );
  };

  const walkHint = (a: LatLng | null, b: LatLng | null, what: string): string => {
    if (!a || !b) return '';
    const m = distanceM(a.latitude, a.longitude, b.latitude, b.longitude);
    return `${what} 약 ${fmtDist(m)} · 걸어서 ${minText(walkSecBetween(a, b, trip.walkSpeedKmh))}`;
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 60 }} keyboardShouldPersistTaps="handled">
        <Muted style={{ marginHorizontal: 4, marginBottom: 4 }}>
          {trip.origin.name || '출발지'}을(를) 나서는 순간, 지금 출발하면 무엇을 타고 어디서 갈아타서 {trip.destination.name || '도착지'}에 몇 시에 도착하는지 알려 드려요.
        </Muted>

        <SectionTitle>이름 · 종류</SectionTitle>
        <Card>
          <Field value={trip.label} onChangeText={(v) => set({ label: v })} placeholder="예: 출근길, 퇴근길(헬스장)" />
          <View style={[styles.wrap, { marginTop: 10 }]}>
            {KINDS.map((k) => (
              <Chip key={k.kind} label={k.label} selected={trip.kind === k.kind} onPress={() => setKind(k.kind)} />
            ))}
          </View>
          {trip.kind !== 'work' ? (
            <Muted>
              퇴근 후 운동·학원에 들렀다 집에 가는 경우, 그곳을 출발지로 한 경로를 따로 만들어 두면 그곳을 나설 때 맞는 경로로 안내해 드려요.
            </Muted>
          ) : null}
        </Card>

        <SectionTitle>출발</SectionTitle>
        {placeCard('origin')}

        <SectionTitle>구간</SectionTitle>
        {trip.segments.length === 0 ? (
          <Card>
            <Muted>타는 순서대로 버스·지하철 구간을 추가해 주세요. 구간 사이 환승 걷기는 자동으로 계산합니다.</Muted>
          </Card>
        ) : null}
        {trip.segments.map((seg, i) => (
          <View key={i}>
            {i > 0 ? (
              <View style={styles.transfer}>
                <Icon name="walk" size={14} color={t.sub} />
                <Muted style={{ marginLeft: 6 }}>
                  {walkHint(segAlightPoint(trip.segments[i - 1]), segBoardPoint(seg), '환승 걷기') || '환승'}
                </Muted>
              </View>
            ) : null}
            <Card>
              <View style={styles.segHead}>
                <View style={[styles.segIcon, { backgroundColor: t.primarySoft }]}>
                  <Icon name={seg.mode === 'bus' ? 'bus-outline' : 'subway-outline'} size={18} color={t.primary} />
                </View>
                <Text style={[styles.segTitle, { color: t.text }]}>
                  {i + 1}. {seg.mode === 'bus' ? '버스' : `지하철 · 대전 ${lineLabel(seg, '')}`}
                </Text>
                <IconBtn t={t} icon="chevron-up" label="위로" onPress={() => move(i, -1)} disabled={i === 0} />
                <IconBtn t={t} icon="chevron-down" label="아래로" onPress={() => move(i, 1)} disabled={i === trip.segments.length - 1} />
                <IconBtn t={t} icon="trash-outline" label="구간 삭제" onPress={() => removeSeg(i)} color={t.danger} />
              </View>
              {seg.mode === 'bus' ? (
                <>
                  <ListRow
                    icon="log-in-outline"
                    title={hasStop(seg.board) ? seg.board.stopName : '타는 정류장 고르기'}
                    subtitle={walkHint(pointBefore(i), stopPoint(seg.board), i === 0 ? '출발지에서' : '') || '타는 정류장'}
                    onPress={() => pickStop(i, 'board')}
                  />
                  <ListRow
                    icon="log-out-outline"
                    title={hasStop(seg.alight) ? seg.alight.stopName : '내리는 정류장 고르기'}
                    subtitle="내리는 정류장"
                    onPress={() => pickStop(i, 'alight')}
                    last
                  />
                  {hasStop(seg.board) ? <BusRoutes seg={seg} onToggle={(r) => toggleRoute(i, r)} /> : null}
                </>
              ) : (
                <>
                  <ListRow
                    icon="log-in-outline"
                    title={stationName(seg.board)}
                    subtitle={walkHint(pointBefore(i), seg.board, i === 0 ? '출발지에서' : '') || '타는 역'}
                    onPress={() => editStation(i, 'board')}
                  />
                  <ListRow
                    icon="log-out-outline"
                    title={stationName(seg.alight)}
                    subtitle={`내리는 역 · ${Math.abs(seg.alight.order - seg.board.order)}개 역`}
                    onPress={() => editStation(i, 'alight')}
                    last
                  />
                </>
              )}
            </Card>
          </View>
        ))}
        <View style={styles.rowBtns}>
          <Button title="버스 구간" icon="bus-outline" variant="secondary" onPress={addBus} style={styles.flexBtn} />
          <Button title="지하철 구간" icon="subway-outline" variant="secondary" onPress={addSubway} style={[styles.flexBtn, { marginLeft: 8 }]} />
        </View>

        <SectionTitle>도착</SectionTitle>
        {placeCard('destination')}

        <SectionTitle>걷는 속도 · 차</SectionTitle>
        <Card>
          <View style={styles.wrap}>
            {SPEEDS.map((s) => (
              <Chip key={s.v} label={`${s.label} (${s.v}km/h)`} selected={trip.walkSpeedKmh === s.v} onPress={() => set({ walkSpeedKmh: s.v })} />
            ))}
          </View>
          <Muted>실제로 걸은 기록이 쌓이면 걷는 속도를 자동으로 보정합니다.</Muted>
          <ToggleRow
            label="차로 가는 것과 비교"
            hint="차로 가는 편이 확실히 빠르면 차를 권해 드려요"
            value={trip.hasCar}
            onChange={(v) => set({ hasCar: v })}
          />
        </Card>

        <CarDaysSection t={t} trip={trip} set={set} />

        <SectionTitle>출발지를 나설 때 자동 안내</SectionTitle>
        <Card>
          <ToggleRow
            label="자동 안내 켜기"
            hint={`이 시간대에 ${trip.origin.name || '출발지'} 반경 ${trip.originRadiusM}m를 벗어나면 하루 한 번 알려 드려요`}
            value={trip.enabled}
            onChange={(v) => set({ enabled: v })}
          />
          <View style={styles.timeRow}>
            <View style={{ alignItems: 'center' }}>
              <Muted>부터</Muted>
              <TimeStepper value={trip.windowStart} onChange={(v) => set({ windowStart: v })} />
            </View>
            <Text style={{ color: t.sub, fontSize: 24 }}>~</Text>
            <View style={{ alignItems: 'center' }}>
              <Muted>까지</Muted>
              <TimeStepper value={trip.windowEnd} onChange={(v) => set({ windowEnd: v })} />
            </View>
          </View>
          <View style={[styles.wrap, { marginTop: 10 }]}>
            {WEEKDAY_LABELS.map((lbl, i) => (
              <Chip key={lbl} label={lbl} selected={trip.days.includes(i as Weekday)} onPress={() => toggleDay(i as Weekday)} />
            ))}
          </View>
          <Label>출발지 반경</Label>
          <View style={styles.wrap}>
            {RADII.map((r) => (
              <Chip key={r} label={`${r}m`} selected={trip.originRadiusM === r} onPress={() => set({ originRadiusM: r })} />
            ))}
          </View>
          <View style={{ height: 8 }} />
          <ToggleRow
            label="출발 알림"
            hint={`이 시간대에 ${trip.origin.name || '출발지'}에 있으면, 탈 차편에 맞춰 나가야 할 때 "지금 출발하세요"라고 하루 한 번 알려 드려요`}
            value={trip.departAlert !== false}
            onChange={(v) => set({ departAlert: v })}
          />
          {trip.departAlert !== false ? (
            <>
              <Label>나가야 하는 시각 몇 분 전에</Label>
              <View style={styles.wrap}>
                {DEPART_LEAD_CHOICES.map((m) => (
                  <Chip key={m} label={`${m}분 전`} selected={departLeadMin(trip) === m} onPress={() => set({ departLeadMin: m })} />
                ))}
              </View>
            </>
          ) : null}
        </Card>

        <Button title={saving ? '저장 중…' : '저장'} icon="checkmark" onPress={() => void save()} disabled={saving} style={{ marginTop: 8 }} />
        {!isNew ? <Button title="삭제" variant="ghost" onPress={remove} style={{ marginTop: 8 }} /> : null}
      </ScrollView>

      <StationPicker
        t={t}
        pick={stationPick}
        onPick={onStation}
        onClose={() => setStationPick(null)}
        exclude={stationPick?.seg === 'new' ? stationPick.board : stationPick ? (() => {
          const s = trip.segments[stationPick.seg as number];
          return s?.mode === 'subway' ? (stationPick.which === 'board' ? s.alight : s.board) : undefined;
        })() : undefined}
      />
    </KeyboardAvoidingView>
  );
}

/** 차로 가는 날: 목표 도착 시각 · 요일 · 날짜 · 캘린더 키워드 · 역까지 차 구간 */
function CarDaysSection({ t, trip, set }: { t: Theme; trip: Trip; set: (patch: Partial<Trip>) => void }) {
  const [kwDraft, setKwDraft] = useState('');
  const today = new Date();
  const todayKey = localDateKey(today.getTime());
  // 이번 주 일요일부터 5주
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
  const days = Array.from({ length: 35 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  const weeks = Array.from({ length: 5 }, (_, w) => days.slice(w * 7, w * 7 + 7));
  const carDates = trip.carDates ?? [];
  const carWeekdays = trip.carWeekdays ?? [];
  const keywords = trip.carKeywords?.length ? trip.carKeywords : null;
  const last = days[days.length - 1];

  const toggleWeekday = (d: Weekday) =>
    set({ carWeekdays: carWeekdays.includes(d) ? carWeekdays.filter((x) => x !== d) : ([...carWeekdays, d].sort() as Weekday[]) });
  const toggleDate = (key: string) =>
    set({ carDates: carDates.includes(key) ? carDates.filter((x) => x !== key) : [...carDates, key].sort() });
  const addKeyword = () => {
    const k = kwDraft.trim();
    if (!k) return;
    const cur = trip.carKeywords ?? DEFAULT_CAR_KEYWORDS;
    if (!cur.some((x) => x.toLowerCase() === k.toLowerCase())) set({ carKeywords: [...cur, k] });
    setKwDraft('');
  };
  const removeKeyword = (k: string) => set({ carKeywords: (trip.carKeywords ?? DEFAULT_CAR_KEYWORDS).filter((x) => x !== k) });

  const prIndex = parkRideIndex(trip);
  const segName = (seg: TransitSegment) =>
    seg.mode === 'bus' ? (hasStop(seg.board) ? seg.board.stopName : '타는 정류장') : stationName(seg.board);
  const segLine = (seg: TransitSegment) =>
    seg.mode === 'bus' ? (seg.routes.length ? seg.routes.map((r) => `${r}번`).join(' · ') : '버스') : `대전 ${lineLabel(seg, '')}`;

  return (
    <>
      <SectionTitle>차로 가는 날</SectionTitle>
      <Card>
        <Muted style={{ marginTop: 0 }}>당직처럼 차로 가는 날은 캘린더 일정 제목에 &apos;당직&apos;이 있으면 자동으로 차 안내로 바뀝니다.</Muted>
        {!trip.hasCar ? (
          <Text style={{ color: t.warning, fontSize: 13, marginTop: 6 }}>위의 &apos;차로 가는 것과 비교&apos;를 켜야 차 안내가 나옵니다.</Text>
        ) : null}

        <ToggleRow
          label="도착 목표 시각"
          hint="대중교통으로 늦을 것 같으면 차나 역까지 차를 먼저 권해 드려요"
          value={!!trip.targetArrive}
          onChange={(v) => set({ targetArrive: v ? (trip.kind === 'work' ? { hour: 9, minute: 0 } : { hour: 19, minute: 0 }) : undefined })}
        />
        {trip.targetArrive ? (
          <View style={{ alignItems: 'center', marginBottom: 4 }}>
            <TimeStepper value={trip.targetArrive} onChange={(v) => set({ targetArrive: v })} />
          </View>
        ) : null}

        <Label hint="매주 이 요일은 차로 안내">차로 가는 요일</Label>
        <View style={styles.wrap}>
          {WEEKDAY_LABELS.map((lbl, i) => (
            <Chip key={lbl} label={lbl} selected={carWeekdays.includes(i as Weekday)} onPress={() => toggleWeekday(i as Weekday)} />
          ))}
        </View>

        <Label hint="날짜를 눌러 차로 가는 날로 표시">
          {`차로 가는 날짜 · ${start.getMonth() + 1}월 ${start.getDate()}일 ~ ${last.getMonth() + 1}월 ${last.getDate()}일`}
        </Label>
        <View style={styles.calRow}>
          {WEEKDAY_LABELS.map((lbl, i) => (
            <Text key={lbl} style={[styles.calHead, { color: i === 0 ? t.danger : t.sub }]}>
              {lbl}
            </Text>
          ))}
        </View>
        {weeks.map((week, w) => (
          <View key={w} style={styles.calRow}>
            {week.map((d) => {
              const key = localDateKey(d.getTime());
              const past = key < todayKey;
              const sel = carDates.includes(key);
              const byWeekday = carWeekdays.includes(d.getDay() as Weekday);
              const isToday = key === todayKey;
              const showMonth = d.getDate() === 1 || (w === 0 && d.getDay() === 0);
              return (
                <Pressable
                  key={key}
                  onPress={() => toggleDate(key)}
                  disabled={past}
                  accessibilityRole="button"
                  accessibilityState={{ selected: sel, disabled: past }}
                  accessibilityLabel={`${d.getMonth() + 1}월 ${d.getDate()}일${sel ? ', 차로 가는 날' : ''}`}
                  style={({ pressed }) => [styles.calCell, { opacity: past ? 0.3 : pressed ? 0.6 : 1 }]}
                >
                  <View
                    style={[
                      styles.calDay,
                      sel ? { backgroundColor: t.primary } : byWeekday ? { backgroundColor: t.primarySoft } : null,
                      isToday && !sel ? { borderWidth: 1.5, borderColor: t.primary } : null,
                    ]}
                  >
                    <Text
                      style={{
                        color: sel ? t.primaryText : byWeekday ? t.primary : t.text,
                        fontSize: showMonth ? 11.5 : 14,
                        fontWeight: sel || isToday ? '800' : '600',
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {showMonth ? `${d.getMonth() + 1}/${d.getDate()}` : d.getDate()}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
        <View style={styles.legend}>
          <View style={[styles.legendDot, { backgroundColor: t.primary }]} />
          <Muted style={{ marginTop: 0, marginRight: 12 }}>표시한 날</Muted>
          <View style={[styles.legendDot, { backgroundColor: t.primarySoft }]} />
          <Muted style={{ marginTop: 0 }}>차로 가는 요일</Muted>
        </View>

        <Label hint="카카오 톡캘린더 · 휴대폰 캘린더 일정 제목에 이 단어가 있으면 차로 가는 날">캘린더 키워드</Label>
        <View style={styles.wrap}>
          {(keywords ?? DEFAULT_CAR_KEYWORDS).map((k) => (
            <Pressable
              key={k}
              onPress={keywords ? () => removeKeyword(k) : undefined}
              disabled={!keywords}
              accessibilityRole="button"
              accessibilityLabel={keywords ? `${k} 키워드 삭제` : `${k} (기본 키워드)`}
              hitSlop={{ top: 5, bottom: 5 }}
              style={({ pressed }) => [styles.kwChip, { backgroundColor: t.chip, opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={{ color: t.text, fontWeight: '600', fontSize: 13.5 }}>
                {k}
                {keywords ? '' : ' (기본)'}
              </Text>
              {keywords ? <Icon name="close-circle" size={16} color={t.sub} style={{ marginLeft: 4 }} /> : null}
            </Pressable>
          ))}
        </View>
        <View style={styles.kwAdd}>
          <View style={{ flex: 1 }}>
            <Field value={kwDraft} onChangeText={setKwDraft} placeholder="예: 당직, 야간, 출장" onSubmitEditing={addKeyword} returnKeyType="done" />
          </View>
          <Button title="추가" small variant="secondary" onPress={addKeyword} disabled={!kwDraft.trim()} style={{ marginLeft: 8 }} />
        </View>
        {!keywords && trip.carKeywords ? <Muted>키워드를 모두 지우면 기본 &apos;당직&apos;으로 찾습니다.</Muted> : null}
      </Card>

      {trip.hasCar && trip.segments.length ? (
        <>
          <SectionTitle>역까지 차</SectionTitle>
          <Card style={{ paddingVertical: 4 }}>
            <Muted style={{ marginTop: 10, marginBottom: 2 }}>이 구간의 타는 곳까지 차로 가서 주차하고, 그다음부터 대중교통으로 갑니다.</Muted>
            {trip.segments.map((seg, i) => (
              <ListRow
                key={i}
                icon={seg.mode === 'bus' ? 'bus-outline' : 'subway-outline'}
                title={`${segName(seg)}까지 차`}
                subtitle={`${i + 1}번째 구간 · ${segLine(seg)}부터 대중교통`}
                onPress={() => set({ parkRideSegment: i })}
                right={
                  <Icon
                    name={prIndex === i ? 'checkmark-circle' : 'ellipse-outline'}
                    size={22}
                    color={prIndex === i ? t.primary : t.border}
                  />
                }
                last={i === trip.segments.length - 1}
              />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

function IconBtn({
  t,
  icon,
  label,
  onPress,
  disabled,
  color,
}: {
  t: Theme;
  icon: 'chevron-up' | 'chevron-down' | 'trash-outline';
  label: string;
  onPress: () => void;
  disabled?: boolean;
  color?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.iconBtn, { opacity: disabled ? 0.3 : pressed ? 0.6 : 1 }]}
    >
      <Icon name={icon} size={20} color={color ?? t.sub} />
    </Pressable>
  );
}

/** 두 정류장을 모두 지나는 노선 칩 */
function BusRoutes({ seg, onToggle }: { seg: BusSegment; onToggle: (r: string) => void }) {
  const [routes, setRoutes] = useState<string[] | null>(null);
  const key = `${seg.board.stationId}|${seg.board.stopNo}|${seg.alight.stationId}|${seg.alight.stopNo}`;
  useEffect(() => {
    let alive = true;
    setRoutes(null);
    void (async () => {
      try {
        const apiKey = await getApiKey();
        const a = await stopRoutes(apiKey, seg.board);
        const b = hasStop(seg.alight) ? await stopRoutes(apiKey, seg.alight).catch(() => [] as string[]) : [];
        const common = b.length ? a.filter((r) => b.includes(r)) : a;
        if (alive) setRoutes(common.length ? common : a);
      } catch {
        if (alive) setRoutes([]);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return (
    <View style={{ marginTop: 10 }}>
      <Label hint={routes && routes.length ? '두 정류장을 모두 지나는 노선 · 고르지 않으면 전부' : undefined}>탈 노선</Label>
      {routes === null ? (
        <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 8 }} />
      ) : routes.length ? (
        <View style={styles.wrap}>
          {routes.map((r) => (
            <Chip key={r} label={r} selected={seg.routes.includes(r)} onPress={() => onToggle(r)} />
          ))}
        </View>
      ) : (
        <Muted>노선 정보를 불러오지 못했습니다. 정류장의 모든 노선으로 판단합니다.</Muted>
      )}
    </View>
  );
}

/** 대전 1호선 역 고르기 — 기준점에서 가까운 3개 역을 먼저 */
function StationPicker({
  t,
  pick,
  onPick,
  onClose,
  exclude,
}: {
  t: Theme;
  pick: StationPick | null;
  onPick: (s: Station) => void;
  onClose: () => void;
  exclude?: Station;
}) {
  const near = pick?.ref ? findNearestStations(pick.ref, 4).filter((n) => n.station.id !== exclude?.id).slice(0, 3) : [];
  const title = pick?.which === 'board' ? '타는 역 선택' : '내리는 역 선택';
  const row = (s: Station, sub: string | undefined, last: boolean) => (
    <ListRow key={s.id} icon="subway-outline" iconColor="#00A650" title={stationName(s)} subtitle={sub} onPress={() => onPick(s)} last={last} />
  );
  return (
    <Modal visible={!!pick} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: t.bg }}>
        <View style={styles.modalHead}>
          <Pressable onPress={onClose} accessibilityRole="button" hitSlop={8} style={styles.modalClose}>
            <Text style={{ color: t.primary, fontSize: 16, fontWeight: '600' }}>취소</Text>
          </Pressable>
          <Text style={[styles.modalTitle, { color: t.text }]}>{title}</Text>
          <View style={styles.modalClose} />
        </View>
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
          {pick?.seg === 'new' && pick.board ? <Muted style={{ marginHorizontal: 4, marginBottom: 6 }}>{stationName(pick.board)}에서 타고 어디서 내리나요?</Muted> : null}
          {near.length ? (
            <>
              <SectionTitle>{pick?.which === 'board' ? '앞 위치에서 가까운 역' : '다음 위치에서 가까운 역'}</SectionTitle>
              <Card style={{ paddingVertical: 4 }}>{near.map((n, i) => row(n.station, fmtDist(n.distanceM), i === near.length - 1))}</Card>
            </>
          ) : null}
          <SectionTitle>대전 1호선 (반석 → 판암)</SectionTitle>
          <Card style={{ paddingVertical: 4 }}>
            {DAEJEON_LINE1_STATIONS.filter((s) => s.id !== exclude?.id).map((s, i, arr) => row(s, undefined, i === arr.length - 1))}
          </Card>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  rowBtns: { flexDirection: 'row', marginTop: 8, marginBottom: 4 },
  flexBtn: { flex: 1 },
  timeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', marginTop: 8 },
  transfer: { flexDirection: 'row', alignItems: 'center', marginLeft: 20, marginTop: -4, marginBottom: 8 },
  segHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 2 },
  segIcon: { width: 32, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center', marginRight: 10 },
  segTitle: { flex: 1, fontSize: 15, fontWeight: '700' },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  modalHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, paddingTop: 14, paddingBottom: 6 },
  modalClose: { minWidth: 56, minHeight: 44, justifyContent: 'center' },
  modalTitle: { fontSize: 17, fontWeight: '700' },
  calRow: { flexDirection: 'row' },
  calHead: { flex: 1, textAlign: 'center', fontSize: 12, fontWeight: '700', paddingVertical: 4 },
  calCell: { flex: 1, height: 44, alignItems: 'center', justifyContent: 'center' },
  calDay: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  legend: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  legendDot: { width: 10, height: 10, borderRadius: 5, marginRight: 5 },
  kwChip: { flexDirection: 'row', alignItems: 'center', minHeight: 34, paddingHorizontal: 12, borderRadius: 17, marginRight: 8, marginBottom: 8 },
  kwAdd: { flexDirection: 'row', alignItems: 'center' },
});
