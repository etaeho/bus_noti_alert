/**
 * 출퇴근 설정: 집 · 직장 · 타는 정류장 · 내리는 정류장 · 노선 · 걷는 속도 · 차 비교 · 자동 판단 시간대
 */
import * as Location from 'expo-location';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button, Card, Chip, Field, Icon, Label, ListRow, Muted, SectionTitle, TimeStepper, ToggleRow, useTheme } from '../../components/ui';
import { stopRoutes } from '../../core/busApi';
import { walkSec, minText, type CommutePlace, type CommuteProfile } from '../../core/commute';
import { distanceM } from '../../core/decide';
import { WEEKDAY_LABELS, type StopCandidate, type Weekday } from '../../core/types';
import { requestLocationPermissions } from '../../services/background';
import { syncCommuteGeofences } from '../../services/commute';
import { displayStopName, takePickedStop } from '../../services/pickerStore';
import { deleteCommute, getApiKey, getCommutes, upsertCommute } from '../../services/storage';

const SPEEDS = [
  { v: 3.5, label: '천천히' },
  { v: 4.5, label: '보통' },
  { v: 5.5, label: '빠르게' },
];

const EMPTY_STOP: StopCandidate = { region: 'daejeon', cityCode: '', stopNo: '', stopName: '', stationId: '' };
const EMPTY_PLACE: CommutePlace = { name: '', latitude: 0, longitude: 0 };

function newCommute(label: string): CommuteProfile {
  const evening = label.includes('퇴근');
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    label,
    enabled: true,
    home: { ...EMPTY_PLACE, name: evening ? '회사' : '집' },
    work: { ...EMPTY_PLACE, name: evening ? '집' : '회사' },
    board: EMPTY_STOP,
    alight: EMPTY_STOP,
    routes: [],
    walkSpeedKmh: 4.5,
    hasCar: true,
    windowStart: evening ? { hour: 17, minute: 30 } : { hour: 6, minute: 30 },
    windowEnd: evening ? { hour: 20, minute: 0 } : { hour: 9, minute: 30 },
    days: [1, 2, 3, 4, 5],
    homeRadiusM: 150,
    createdAt: Date.now(),
  };
}

const hasPlace = (p: CommutePlace) => !!(p.latitude && p.longitude);
const hasStop = (s: StopCandidate) => !!(s.stationId || s.stopNo);

export default function CommuteEditScreen() {
  const t = useTheme();
  const { id, label } = useLocalSearchParams<{ id: string; label?: string }>();
  const isNew = !id || id === 'new';
  const [c, setC] = useState<CommuteProfile | null>(isNew ? newCommute(label || '출근길') : null);
  const [routes, setRoutes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (isNew) return;
    void getCommutes().then((l) => setC(l.find((x) => x.id === id) ?? newCommute('출근길')));
  }, [id, isNew]);

  // 정류장 선택에서 돌아오면
  useFocusEffect(
    useCallback(() => {
      for (const which of ['board', 'alight'] as const) {
        const picked = takePickedStop(`commute-${which}`);
        if (!picked) continue;
        const stop: StopCandidate = { ...picked.stop, stopName: displayStopName(picked) };
        setC((p) => {
          if (!p) return p;
          const next = { ...p, [which]: stop, legs: undefined };
          // 직장 위치를 아직 안 정했으면 내리는 정류장 위치로
          if (which === 'alight' && !hasPlace(p.work) && stop.latitude && stop.longitude) {
            next.work = { ...p.work, latitude: stop.latitude, longitude: stop.longitude };
          }
          return next;
        });
      }
    }, []),
  );

  // 두 정류장을 모두 지나는 노선
  const stopsKey = c ? `${c.board.stationId}|${c.board.stopNo}|${c.alight.stationId}|${c.alight.stopNo}` : '';
  useEffect(() => {
    if (!c || !hasStop(c.board)) return;
    let alive = true;
    setRoutes(null);
    void (async () => {
      try {
        const key = await getApiKey();
        const a = await stopRoutes(key, c.board);
        const b = hasStop(c.alight) ? await stopRoutes(key, c.alight).catch(() => [] as string[]) : [];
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
  }, [stopsKey]);

  if (!c) return <ActivityIndicator style={{ marginTop: 40 }} />;
  const set = (patch: Partial<CommuteProfile>) => setC({ ...c, ...patch });

  const setFromHere = async (which: 'home' | 'work') => {
    setBusy(which);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('위치 권한 필요', '현재 위치를 쓰려면 위치 권한을 허용해 주세요.');
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      set({ [which]: { ...c[which], latitude: pos.coords.latitude, longitude: pos.coords.longitude } } as Partial<CommuteProfile>);
    } catch (e) {
      Alert.alert('위치를 가져오지 못했습니다', (e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const useStopAsPlace = (which: 'home' | 'work') => {
    const s = which === 'home' ? c.board : c.alight;
    if (s.latitude && s.longitude) set({ [which]: { ...c[which], latitude: s.latitude, longitude: s.longitude } } as Partial<CommuteProfile>);
  };

  const pick = (which: 'board' | 'alight') =>
    router.push({ pathname: '/stop-picker', params: { purpose: `commute-${which}` } });

  const toggleRoute = (r: string) => set({ routes: c.routes.includes(r) ? c.routes.filter((x) => x !== r) : [...c.routes, r] });
  const toggleDay = (d: Weekday) => set({ days: c.days.includes(d) ? c.days.filter((x) => x !== d) : [...c.days, d].sort() as Weekday[] });

  const save = async () => {
    if (!hasPlace(c.home)) return Alert.alert('출발지 필요', `${c.home.name || '출발지'} 위치를 정해 주세요.`);
    if (!hasStop(c.board)) return Alert.alert('타는 정류장 필요', '버스를 타는 정류장을 골라 주세요.');
    if (!hasStop(c.alight)) return Alert.alert('내리는 정류장 필요', '버스에서 내리는 정류장을 골라 주세요.');
    const final = { ...c, work: hasPlace(c.work) ? c.work : { ...c.work, latitude: c.alight.latitude ?? 0, longitude: c.alight.longitude ?? 0 } };
    await upsertCommute(final);
    if (final.enabled) {
      const perm = await requestLocationPermissions();
      if (!perm.background) {
        Alert.alert(
          '위치 "항상 허용"이 필요해요',
          `${final.home.name}을(를) 나설 때 자동으로 알려 드리려면 위치를 "항상 허용"으로 바꿔 주세요. 앱을 열면 언제든 판단을 볼 수 있습니다.`,
        );
      }
    }
    await syncCommuteGeofences();
    router.back();
  };

  const remove = () =>
    Alert.alert('삭제', `${c.label}을(를) 삭제할까요?`, [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: async () => {
          await deleteCommute(c.id);
          await syncCommuteGeofences();
          router.back();
        },
      },
    ]);

  const walkInfo =
    hasPlace(c.home) && c.board.latitude && c.board.longitude
      ? (() => {
          const m = distanceM(c.home.latitude, c.home.longitude, c.board.latitude!, c.board.longitude!);
          return `${c.home.name}에서 약 ${Math.round(m)}m · 걸어서 ${minText(walkSec(c.home, { latitude: c.board.latitude!, longitude: c.board.longitude! }, c.walkSpeedKmh))}`;
        })()
      : '';

  const placeRow = (which: 'home' | 'work', title: string) => {
    const p = c[which];
    return (
      <View>
        <ListRow
          icon={which === 'home' ? 'home-outline' : 'business-outline'}
          title={`${title}: ${p.name}`}
          subtitle={hasPlace(p) ? `위치 저장됨 (${p.latitude.toFixed(4)}, ${p.longitude.toFixed(4)})` : '위치를 정해 주세요'}
          right={hasPlace(p) ? <Icon name="checkmark-circle" size={20} color={t.success} /> : undefined}
          last
        />
        <View style={styles.rowBtns}>
          <Button title={busy === which ? '확인 중…' : '지금 위치로'} icon="locate" small variant="secondary" onPress={() => void setFromHere(which)} style={{ flex: 1 }} />
          <Button
            title={which === 'home' ? '타는 정류장 위치' : '내리는 정류장 위치'}
            small
            variant="ghost"
            onPress={() => useStopAsPlace(which)}
            disabled={!(which === 'home' ? c.board.latitude : c.alight.latitude)}
            style={{ flex: 1, marginLeft: 8 }}
          />
        </View>
      </View>
    );
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Stack.Screen options={{ title: isNew ? `${c.label} 설정` : c.label }} />
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 60 }} keyboardShouldPersistTaps="handled">
        <Muted style={{ marginHorizontal: 4, marginBottom: 4 }}>
          {c.home.name}을(를) 나서는 순간, 지금 걸어가면 탈 수 있는 버스와 {c.work.name} 도착 시각을 알려 드려요.
        </Muted>

        <SectionTitle>이름</SectionTitle>
        <Card>
          <Field value={c.label} onChangeText={(v) => set({ label: v })} placeholder="예: 출근길" />
          <View style={[styles.wrap, { marginTop: 10 }]}>
            {['출근길', '퇴근길', '등교길'].map((x) => (
              <Chip key={x} label={x} selected={c.label === x} onPress={() => set({ label: x })} />
            ))}
          </View>
        </Card>

        <SectionTitle>출발지 · 도착지</SectionTitle>
        <Card>
          {placeRow('home', '출발')}
          <View style={{ height: 14 }} />
          {placeRow('work', '도착')}
        </Card>

        <SectionTitle>버스</SectionTitle>
        <Card>
          <ListRow
            icon="log-in-outline"
            title={hasStop(c.board) ? c.board.stopName : '타는 정류장 고르기'}
            subtitle={walkInfo || '집에서 가까운 정류장'}
            onPress={() => pick('board')}
          />
          <ListRow
            icon="log-out-outline"
            title={hasStop(c.alight) ? c.alight.stopName : '내리는 정류장 고르기'}
            subtitle="직장에서 가까운 정류장"
            onPress={() => pick('alight')}
            last
          />
          {hasStop(c.board) ? (
            <>
              <Label hint={routes && routes.length ? '두 정류장을 모두 지나는 노선 · 아무것도 고르지 않으면 전부' : undefined}>탈 노선</Label>
              {routes === null ? (
                <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 8 }} />
              ) : routes.length ? (
                <View style={styles.wrap}>
                  {routes.map((r) => (
                    <Chip key={r} label={r} selected={c.routes.includes(r)} onPress={() => toggleRoute(r)} />
                  ))}
                </View>
              ) : (
                <Muted>노선 정보를 불러오지 못했습니다. 정류장의 모든 노선으로 판단합니다.</Muted>
              )}
            </>
          ) : null}
        </Card>

        <SectionTitle>걷는 속도 · 차</SectionTitle>
        <Card>
          <View style={styles.wrap}>
            {SPEEDS.map((s) => (
              <Chip key={s.v} label={`${s.label} (${s.v}km/h)`} selected={c.walkSpeedKmh === s.v} onPress={() => set({ walkSpeedKmh: s.v })} />
            ))}
          </View>
          <ToggleRow
            label="차로 가는 것과 비교"
            hint="버스로 잰 실제 이동 시간을 바탕으로 차 도착 시각을 추정해 함께 보여 줍니다"
            value={c.hasCar}
            onChange={(v) => set({ hasCar: v })}
          />
        </Card>

        <SectionTitle>집을 나설 때 자동 알림</SectionTitle>
        <Card>
          <ToggleRow
            label="자동 알림 켜기"
            hint={`이 시간대에 ${c.home.name} 반경 ${c.homeRadiusM}m를 벗어나면 하루 한 번 알려 드려요`}
            value={c.enabled}
            onChange={(v) => set({ enabled: v })}
          />
          <View style={styles.timeRow}>
            <View style={{ alignItems: 'center' }}>
              <Muted>부터</Muted>
              <TimeStepper value={c.windowStart} onChange={(v) => set({ windowStart: v })} />
            </View>
            <Text style={{ color: t.sub, fontSize: 24 }}>~</Text>
            <View style={{ alignItems: 'center' }}>
              <Muted>까지</Muted>
              <TimeStepper value={c.windowEnd} onChange={(v) => set({ windowEnd: v })} />
            </View>
          </View>
          <View style={[styles.wrap, { marginTop: 10 }]}>
            {WEEKDAY_LABELS.map((lbl, i) => (
              <Chip key={lbl} label={lbl} selected={c.days.includes(i as Weekday)} onPress={() => toggleDay(i as Weekday)} />
            ))}
          </View>
          <Label>집 반경</Label>
          <View style={styles.wrap}>
            {[100, 150, 250].map((r) => (
              <Chip key={r} label={`${r}m`} selected={c.homeRadiusM === r} onPress={() => set({ homeRadiusM: r })} />
            ))}
          </View>
        </Card>

        <Button title="저장" icon="checkmark" onPress={() => void save()} style={{ marginTop: 8 }} />
        {!isNew ? <Button title="삭제" variant="ghost" onPress={remove} style={{ marginTop: 8 }} /> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  rowBtns: { flexDirection: 'row', marginTop: 4 },
  timeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', marginTop: 8 },
});
