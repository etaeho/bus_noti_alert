/**
 * 출퇴근 설정 (최소 선택): ① 집 ② 회사 를 지도에서 고르면 ③ 추천 경로 2–3개 중 하나만 누르면 끝.
 * 고른 경로로 출근길(집 → 회사)과 퇴근길(회사 → 집)을 함께 만든다 (이미 있으면 그 둘을 고친다).
 * 자세한 설정은 '직접 편집' (/trip/[id]).
 */
import { router, Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { PlacePicker, type PickedPlace } from '../components/PlacePicker';
import { openTripEditor } from '../components/TripCard';
import { Button, Icon, Muted, useTheme } from '../components/ui';
import { distanceM } from '../core/decide';
import type { LatLng, TransitSegment, Trip } from '../core/trip.types';
import { hasPlace } from '../core/tripData';
import { suggestRoutes, type SuggestedRoute } from '../services/autoRoute';
import { requestLocationPermissions } from '../services/background';
import { applyMonitoringChanges } from '../services/runtime';
import { getTrips, newTrip, syncTripGeofences, upsertTrip } from '../services/trips';

type Step = 0 | 1 | 2;
const STEP_LABELS = ['집', '회사', '추천 경로'] as const;

function segLine(segs: TransitSegment[]): string {
  return segs
    .map((s) => (s.mode === 'bus' ? `${s.board.stopName} → ${s.alight.stopName}` : `${s.board.name}역 → ${s.alight.name}역`.replace(/역역/g, '역')))
    .join(' · 환승 · ');
}

const minOf = (sec: number) => Math.max(1, Math.round(sec / 60));

function ask(title: string, body: string): Promise<void> {
  return new Promise((resolve) => Alert.alert(title, body, [{ text: '계속', onPress: () => resolve() }], { cancelable: true, onDismiss: () => resolve() }));
}

export default function SetupScreen() {
  const t = useTheme();
  const { height: winH } = useWindowDimensions();
  const [step, setStep] = useState<Step>(0);
  const [existing, setExisting] = useState<{ work?: Trip; home?: Trip } | null>(null);
  const [home, setHome] = useState<PickedPlace | null>(null);
  const [work, setWork] = useState<PickedPlace | null>(null);
  const [routes, setRoutes] = useState<SuggestedRoute[] | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [searchSeq, setSearchSeq] = useState(0);

  useEffect(() => {
    getTrips()
      .then((ts) => setExisting({ work: ts.find((x) => x.kind === 'work'), home: ts.find((x) => x.kind === 'home') }))
      .catch(() => setExisting({}));
  }, []);

  // 이미 있는 출근길/퇴근길의 집·회사로 시작
  const initialHome: LatLng | null = existing
    ? [existing.work?.origin, existing.home?.destination].find((p) => hasPlace(p)) ?? null
    : null;
  const initialWork: LatLng | null = existing
    ? [existing.work?.destination, existing.home?.origin].find((p) => hasPlace(p)) ?? null
    : null;

  // ③ 추천 경로 찾기
  useEffect(() => {
    if (step !== 2 || !home || !work) return;
    let alive = true;
    setRoutes(null);
    setError('');
    suggestRoutes(home, work)
      .then((r) => alive && setRoutes(r.routes))
      .catch((e) => {
        if (!alive) return;
        setError((e as Error).message || '경로를 찾지 못했어요');
        setRoutes([]);
      });
    return () => {
      alive = false;
    };
  }, [step, home, work, searchSeq]);

  const confirmHome = () => {
    if (!home) return;
    setStep(1);
  };
  const confirmWork = () => {
    if (!work || !home) return;
    if (distanceM(home.latitude, home.longitude, work.latitude, work.longitude) < 300) {
      Alert.alert('너무 가까워요', '집과 회사가 300m 안에 있어요. 회사 위치를 다시 맞춰 주세요.');
      return;
    }
    setStep(2);
  };

  const choose = async (c: SuggestedRoute) => {
    if (!home || !work || saving) return;
    setSaving(true);
    try {
      const trips = await getTrips();
      const homePlace = { name: '집', latitude: home.latitude, longitude: home.longitude };
      const workPlace = { name: '회사', latitude: work.latitude, longitude: work.longitude };
      const prevWork = trips.find((x) => x.kind === 'work');
      const prevHome = trips.find((x) => x.kind === 'home');
      const morning: Trip = {
        ...(prevWork ?? { ...newTrip('work', '출근길'), departAlert: true, hasCar: true }),
        enabled: true,
        origin: homePlace,
        destination: workPlace,
        segments: c.segments,
        parkRideSegment: undefined,
      };
      const evening: Trip = {
        ...(prevHome ?? { ...newTrip('home', '퇴근길'), departAlert: true, hasCar: true }),
        enabled: true,
        origin: workPlace,
        destination: homePlace,
        segments: c.evening.length ? c.evening : c.segments,
        parkRideSegment: undefined,
      };
      await upsertTrip(morning);
      await upsertTrip(evening);

      await ask(
        '위치 "항상 허용"을 부탁드려요',
        '집이나 회사를 나서는 순간 "지금 타면 몇 시 도착"을 알려 드리려면, 앱을 닫아 두어도 위치를 확인해야 해요. 위치는 집·회사를 벗어났는지 확인하는 데만 쓰고 밖으로 보내지 않아요.',
      );
      const perm = await requestLocationPermissions().catch(() => ({ foreground: false, background: false }));
      await syncTripGeofences().catch(() => {});
      void applyMonitoringChanges().catch(() => {});
      if (!perm.background) {
        Alert.alert('설정 완료', '위치가 "항상 허용"이 아니면 나설 때 자동 안내는 오지 않아요. 앱을 열면 언제든 안내를 볼 수 있어요.');
      }
      router.dismissTo('/');
    } catch (e) {
      Alert.alert('저장하지 못했습니다', (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const mapH = Math.max(260, Math.min(520, winH - 330));

  const progress = (
    <View style={styles.progress}>
      {STEP_LABELS.map((l, i) => {
        const done = i < step;
        const on = i === step;
        return (
          <Pressable
            key={l}
            disabled={!done}
            onPress={() => setStep(i as Step)}
            style={styles.stepItem}
            accessibilityRole="button"
            accessibilityLabel={`${i + 1}단계 ${l}`}
          >
            <View style={[styles.stepBar, { backgroundColor: done || on ? t.primary : t.border }]} />
            <Text style={{ color: on ? t.primary : done ? t.text : t.sub, fontWeight: on ? '800' : '600', fontSize: 13, marginTop: 6 }}>
              {i + 1} {l}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const editLink = (
    <Pressable
      onPress={() => openTripEditor('new', 'work', '출근길')}
      hitSlop={8}
      accessibilityRole="button"
      style={({ pressed }) => [styles.editLink, pressed && { opacity: 0.6 }]}
    >
      <Text style={{ color: t.sub, fontSize: 13, textDecorationLine: 'underline' }}>직접 편집</Text>
    </Pressable>
  );

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: '출퇴근 설정' }} />
      {existing === null ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={t.primary} />
      ) : step < 2 ? (
        <View style={styles.container}>
          {progress}
          <Text style={[styles.title, { color: t.text }]}>{step === 0 ? '집은 어디인가요?' : '회사는 어디인가요?'}</Text>
          <Muted style={{ marginBottom: 10 }}>지도를 움직여 빨간 핀을 맞추거나 주소로 검색하세요.</Muted>
          {step === 0 ? (
            <PlacePicker key="home" value={home ?? initialHome} onChange={setHome} height={mapH} />
          ) : (
            <PlacePicker key="work" value={work ?? initialWork} onChange={setWork} height={mapH} placeholder="회사 주소나 건물 이름 검색" />
          )}
          <Button
            title={step === 0 ? '여기가 집이에요' : '여기가 회사예요'}
            icon={step === 0 ? 'home' : 'briefcase'}
            onPress={step === 0 ? confirmHome : confirmWork}
            disabled={step === 0 ? !home : !work}
            style={{ marginTop: 14 }}
          />
          {editLink}
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.container}>
          {progress}
          <Text style={[styles.title, { color: t.text }]}>이렇게 가면 돼요</Text>
          <Muted style={{ marginBottom: 12 }}>하나를 누르면 출근길과 퇴근길이 함께 만들어져요.</Muted>
          {routes === null ? (
            <View style={styles.loading}>
              <ActivityIndicator color={t.primary} />
              <Muted style={{ marginTop: 10 }}>집과 회사 근처 버스·지하철을 찾는 중…</Muted>
            </View>
          ) : routes.length === 0 ? (
            <View style={[styles.card, { backgroundColor: t.card }]}>
              <Icon name="sad-outline" size={26} color={t.sub} />
              <Text style={{ color: t.text, fontWeight: '700', fontSize: 15, marginTop: 8 }}>바로 가는 경로를 찾지 못했어요</Text>
              <Muted style={{ marginTop: 4 }}>
                {error ? `${error}\n` : ''}집·회사 700m 안 정류장이나 1.2km 안 1호선 역으로 이어지는 경로가 없어요. 직접 정류장을 골라 주세요.
              </Muted>
              <View style={{ flexDirection: 'row', marginTop: 14 }}>
                <Button title="직접 편집" small onPress={() => openTripEditor('new', 'work', '출근길')} style={{ flex: 1, marginRight: 8 }} />
                <Button title="다시 찾기" small variant="secondary" onPress={() => setSearchSeq((n) => n + 1)} style={{ flex: 1 }} />
              </View>
            </View>
          ) : (
            routes.map((c, i) => (
              <Pressable
                key={`${c.label}-${i}`}
                disabled={saving}
                onPress={() => choose(c)}
                accessibilityRole="button"
                accessibilityLabel={`${c.label}, 약 ${minOf(c.totalSec)}분${i === 0 ? ', 추천' : ''}`}
                style={({ pressed }) => [
                  styles.card,
                  { backgroundColor: t.card, borderColor: i === 0 ? t.primary : 'transparent', opacity: pressed || saving ? 0.75 : 1 },
                ]}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <Icon
                    name={c.segments.some((s) => s.mode === 'subway') ? (c.segments.length > 1 ? 'swap-horizontal' : 'subway-outline') : 'bus-outline'}
                    size={20}
                    color={t.primary}
                  />
                  <Text style={{ color: t.text, fontWeight: '800', fontSize: 17, marginLeft: 8, flex: 1 }} numberOfLines={1}>
                    {c.label}
                  </Text>
                  {i === 0 ? (
                    <View style={[styles.badge, { backgroundColor: t.primary }]}>
                      <Text style={{ color: t.primaryText, fontSize: 12, fontWeight: '800' }}>추천</Text>
                    </View>
                  ) : null}
                </View>
                <Text style={{ color: t.text, fontSize: 15, marginTop: 6, fontWeight: '600' }}>
                  약 {minOf(c.totalSec)}분 · 걷기 {minOf(c.walkSec)}분
                </Text>
                <Muted style={{ marginTop: 2 }} numberOfLines={2}>
                  {segLine(c.segments)}
                </Muted>
              </Pressable>
            ))
          )}
          {saving ? <ActivityIndicator style={{ marginTop: 8 }} color={t.primary} /> : null}
          {routes && routes.length ? (
            <Muted style={{ marginTop: 6 }}>시간은 대략이에요. 실제 안내는 실시간 도착 정보로 계산해요.</Muted>
          ) : null}
          {editLink}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 32 },
  progress: { flexDirection: 'row', marginBottom: 16 },
  stepItem: { flex: 1, marginHorizontal: 3 },
  stepBar: { height: 4, borderRadius: 2 },
  title: { fontSize: 22, fontWeight: '800', marginBottom: 4 },
  loading: { alignItems: 'center', paddingVertical: 40 },
  card: { borderRadius: 16, padding: 16, marginBottom: 10, borderWidth: 2, borderColor: 'transparent' },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, marginLeft: 8 },
  editLink: { alignSelf: 'center', marginTop: 16, padding: 4 },
});
