/**
 * 홈 화면 출퇴근 판단 카드
 *  - 지금 위치(없으면 출발지)에서 정류장까지 걷는 시간
 *  - 탈 수 있는 버스 · 직장 도착 시각 · 차로 가면 도착 시각
 *  - 20초마다 갱신 (화면이 보일 때만)
 */
import * as Location from 'expo-location';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from 'react-native';

import { distanceM } from '../core/decide';
import { hhmm, minText, type CommutePlan, type CommuteProfile, type LatLng } from '../core/commute';
import { routeStyle } from '../core/routeStyle';
import { computePlan } from '../services/commute';
import { Icon, useTheme } from './ui';

const REFRESH_SEC = 20;

export function CommuteCard({ profile }: { profile: CommuteProfile }) {
  const t = useTheme();
  const [plan, setPlan] = useState<CommutePlan | null>(null);
  const [error, setError] = useState('');
  const [fromHere, setFromHere] = useState(false);
  const [focused, setFocused] = useState(true);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    let from: LatLng | null = null;
    try {
      const pos =
        (await Location.getLastKnownPositionAsync({ maxAge: 60_000 })) ??
        (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
      const here = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
      // 출발지에서 3km 안이면 지금 위치 기준, 아니면 출발지 기준 (회사에서 내일 출근길을 볼 때 등)
      if (distanceM(here.latitude, here.longitude, profile.home.latitude, profile.home.longitude) < 3000) from = here;
    } catch {
      // 출발지 기준
    }
    try {
      const p = await computePlan(profile, from);
      if (my !== seq.current) return;
      setPlan(p);
      setFromHere(!!from);
      setError('');
    } catch (e) {
      if (my === seq.current) setError((e as Error).message);
    }
  }, [profile]);

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  useEffect(() => {
    if (!focused) return;
    void load();
    const id = setInterval(() => {
      if (AppState.currentState === 'active') void load();
    }, REFRESH_SEC * 1000);
    return () => clearInterval(id);
  }, [focused, load]);

  const best = plan?.best;
  const car = plan?.car;
  const goCar = plan?.recommend === 'car';
  const tone = !plan ? t.sub : goCar ? t.warning : best?.state === 'hurry' ? t.danger : best ? t.success : t.danger;
  const others = (plan?.options ?? []).filter((o) => o !== best && o.state !== 'miss').slice(0, 3);

  return (
    <Pressable
      onPress={() => router.push({ pathname: '/commute/[id]', params: { id: profile.id } })}
      style={({ pressed }) => [styles.card, { backgroundColor: t.bg, opacity: pressed ? 0.85 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel={`${profile.label} 설정`}
    >
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: tone }]} />
        <Text style={[styles.label, { color: t.text }]}>{profile.label}</Text>
        <Text style={[styles.route, { color: t.sub }]} numberOfLines={1}>
          {profile.home.name} → {profile.work.name}
        </Text>
        <Icon name="settings-outline" size={16} color={t.sub} />
      </View>

      {!plan && !error ? <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 12 }} /> : null}
      {error && !plan ? <Text style={{ color: t.danger, marginTop: 8 }}>{error}</Text> : null}

      {plan ? (
        <>
          {goCar && car ? (
            <View style={styles.hero}>
              <Icon name="car-outline" size={30} color={t.warning} />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Text style={[styles.heroTitle, { color: t.text }]}>차로 가세요</Text>
                <Text style={{ color: t.sub, fontSize: 13 }}>약 {minText(car.sec)}</Text>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={[styles.arrive, { color: t.text }]}>{hhmm(car.workArriveAt)}</Text>
                <Text style={{ color: t.sub, fontSize: 12 }}>{profile.work.name} 도착</Text>
              </View>
            </View>
          ) : best ? (
            <View style={styles.hero}>
              <View style={[styles.pill, { backgroundColor: routeStyle(best.routeType, best.routeNo).color }]}>
                <Text style={styles.pillText}>{best.routeNo}</Text>
              </View>
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Text style={[styles.heroTitle, { color: best.state === 'hurry' ? t.danger : t.text }]}>
                  {best.state === 'hurry' ? '서두르면 탈 수 있어요' : best.slackSec < 120 ? '지금 출발하세요' : `${minText(best.slackSec)} 안에 출발`}
                </Text>
                <Text style={{ color: t.sub, fontSize: 13 }}>
                  버스 {minText(best.arrSec)} 뒤 · {best.prevStationCnt}정거장 전
                </Text>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={[styles.arrive, { color: t.text }]}>{hhmm(best.workArriveAt)}</Text>
                <Text style={{ color: t.sub, fontSize: 12 }}>{profile.work.name} 도착</Text>
              </View>
            </View>
          ) : (
            <Text style={[styles.heroTitle, { color: t.danger, marginTop: 10 }]}>{plan.headline}</Text>
          )}

          <View style={[styles.steps, { borderColor: t.border }]}>
            <Step icon="walk" text={`${fromHere ? '여기서' : profile.home.name + '에서'} 정류장까지 ${minText(plan.walkToStopSec)}`} t={t} />
            {best ? <Step icon="bus-outline" text={`버스 타고 약 ${minText(best.rideSec)}`} t={t} /> : null}
            <Step icon="walk" text={`내려서 ${profile.work.name}까지 ${minText(plan.walkToWorkSec)}`} t={t} />
          </View>

          {others.length || (car && !goCar) || (goCar && best) ? (
            <View style={styles.alts}>
              {others.map((o) => (
                <View key={`${o.routeNo}-${o.arrSec}`} style={[styles.alt, { backgroundColor: t.card }]}>
                  <Text style={[styles.altRoute, { color: routeStyle(o.routeType, o.routeNo).color }]}>{o.routeNo}</Text>
                  <Text style={{ color: t.text, fontSize: 12.5 }}>{hhmm(o.workArriveAt)} 도착</Text>
                </View>
              ))}
              {goCar && best ? (
                <View style={[styles.alt, { backgroundColor: t.card }]}>
                  <Text style={[styles.altRoute, { color: routeStyle(best.routeType, best.routeNo).color }]}>{best.routeNo}</Text>
                  <Text style={{ color: t.text, fontSize: 12.5 }}>{hhmm(best.workArriveAt)} 도착</Text>
                </View>
              ) : null}
              {car && !goCar ? (
                <View style={[styles.alt, { backgroundColor: t.card }]}>
                  <Icon name="car-outline" size={14} color={t.sub} />
                  <Text style={{ color: t.text, fontSize: 12.5, marginLeft: 4 }}>차 {hhmm(car.workArriveAt)}</Text>
                </View>
              ) : null}
            </View>
          ) : null}

          <Text style={{ color: t.sub, fontSize: 11.5, marginTop: 8 }}>
            {hhmm(plan.at)} 기준 · {REFRESH_SEC}초마다 갱신 · 도착 시각은 추정
          </Text>
        </>
      ) : null}
    </Pressable>
  );
}

function Step({ icon, text, t }: { icon: 'walk' | 'bus-outline'; text: string; t: ReturnType<typeof useTheme> }) {
  return (
    <View style={styles.step}>
      <Icon name={icon} size={15} color={t.sub} />
      <Text style={{ color: t.text, fontSize: 13, marginLeft: 6, flex: 1 }} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

/** 출퇴근이 없을 때 */
export function CommuteSetupCard() {
  const t = useTheme();
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/commute/[id]', params: { id: 'new', label: '출근길' } })}
      style={({ pressed }) => [styles.card, { backgroundColor: t.primarySoft, opacity: pressed ? 0.85 : 1 }]}
      accessibilityRole="button"
    >
      <View style={styles.head}>
        <Icon name="walk" size={20} color={t.primary} />
        <Text style={[styles.label, { color: t.primary, marginLeft: 6 }]}>출근길 설정하기</Text>
      </View>
      <Text style={{ color: t.text, fontSize: 13.5, lineHeight: 20, marginTop: 6 }}>
        집 · 회사 · 타는 정류장을 정하면, 집을 나서는 순간 "지금 걸어가면 311번 탈 수 있고 8:42 도착" 처럼 버스와 차 중 무엇이 나은지 알려 드려요.
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 18, padding: 14, marginTop: 6 },
  head: { flexDirection: 'row', alignItems: 'center' },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  label: { fontSize: 15, fontWeight: '800' },
  route: { flex: 1, fontSize: 12.5, marginLeft: 8 },
  hero: { flexDirection: 'row', alignItems: 'center', marginTop: 12 },
  heroTitle: { fontSize: 17, fontWeight: '800' },
  arrive: { fontSize: 26, fontWeight: '800', fontVariant: ['tabular-nums'], letterSpacing: -0.5 },
  pill: { minWidth: 52, height: 32, paddingHorizontal: 8, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  pillText: { color: '#FFFFFF', fontSize: 17, fontWeight: '800', fontVariant: ['tabular-nums'] },
  steps: { marginTop: 12, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  step: { flexDirection: 'row', alignItems: 'center', paddingVertical: 2 },
  alts: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 10 },
  alt: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, height: 32, borderRadius: 16, marginRight: 6, marginBottom: 6 },
  altRoute: { fontSize: 13, fontWeight: '800', marginRight: 6 },
});
