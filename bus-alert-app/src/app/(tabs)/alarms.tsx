/**
 * 알림 탭: 처음 설정 안내 · 받은 알림 · 하차 알림 · 출퇴근 경로 (출발 알림 · 출발지 이탈 안내)
 */
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActionSheetIOS, Alert, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

import { HeroHeader, HeroPill } from '../../components/HeroHeader';
import { openSetup, openTripEditor, segmentsSummary } from '../../components/TripCard';
import { Card, Icon, ListRow, Muted, Pill, SectionTitle, useTheme } from '../../components/ui';
import { departAlertOn, departLeadMin } from '../../core/depart';
import type { Trip, TripKind } from '../../core/trip.types';
import { describeDays, formatTime } from '../../core/schedule';
import { isTripWindowActive } from '../../core/tripData';
import type { RideAlert, RideRuntimeState } from '../../core/types';
import { requestLocationPermissions } from '../../services/background';
import { ensureNotificationPermission } from '../../services/notify';
import { applyMonitoringChanges, useMonitoringStatus } from '../../services/runtime';
import { getTrips } from '../../services/trips';
import { useUnseenCount } from '../../services/useUnseenCount';
import { getRide, getRideState } from '../../services/storage';

interface Setup {
  notifications: boolean;
  background: boolean;
}

export default function AlarmsScreen() {
  const t = useTheme();
  const status = useMonitoringStatus();
  const unseen = useUnseenCount();
  const [trips, setTrips] = useState<Trip[]>([]);
  const [ride, setRide] = useState<RideAlert | null>(null);
  const [rideState, setRideState] = useState<RideRuntimeState | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [now, setNow] = useState(new Date());
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const [rd, rds] = await Promise.all([getRide(), getRideState()]);
    setTrips(await getTrips().catch(() => [] as Trip[]));
    setRide(rd);
    setRideState(rds);
    const [np, bp] = await Promise.all([
      Notifications.getPermissionsAsync().catch(() => null),
      Location.getBackgroundPermissionsAsync().catch(() => null),
    ]);
    setSetup({ notifications: !!np?.granted, background: !!bp?.granted });
    setNow(new Date());
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );
  useEffect(() => {
    const id = setInterval(() => void load(), 10_000);
    return () => clearInterval(id);
  }, [load]);

  const addTrip = () => {
    // 출퇴근: 집·회사만 고르는 설정 화면 / 추가 퇴근길(운동·학원)·기타: 직접 편집
    const kinds: { kind: TripKind | 'setup'; label: string }[] = [
      { kind: 'setup', label: '출퇴근 (집·회사)' },
      { kind: 'home', label: '추가 퇴근길' },
      { kind: 'other', label: '기타' },
    ];
    const go = (i: number) => {
      const k = kinds[i];
      if (!k) return;
      if (k.kind === 'setup') openSetup();
      else openTripEditor('new', k.kind, k.kind === 'other' ? '이동' : '퇴근길');
    };
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        { title: '어떤 경로를 추가할까요?', options: [...kinds.map((k) => k.label), '취소'], cancelButtonIndex: kinds.length },
        go,
      );
    } else {
      Alert.alert('경로 추가', '퇴근 후 운동·학원에서 출발하는 경로도 따로 만들 수 있어요.', kinds.map((k, i) => ({ text: k.label, onPress: () => go(i) })), {
        cancelable: true,
      });
    }
  };

  const nowMs = now.getTime();
  const activeTrips = trips.filter((c) => c.enabled && isTripWindowActive(c, nowMs));
  const setupDone = setup ? setup.notifications && setup.background && trips.length > 0 : true;
  const today = `${now.getMonth() + 1}월 ${now.getDate()}일 ${'일월화수목금토'[now.getDay()]}요일`;

  const statusLive = !!ride?.active || activeTrips.length > 0;
  const statusText = ride?.active
    ? '하차 알림 중'
    : activeTrips.length
      ? `${activeTrips[0].label} 안내 중`
      : trips.some((c) => c.enabled)
        ? status.running
          ? '대기 중 · 백그라운드 ON'
          : '대기 중'
        : '켜진 경로 없음';

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={styles.container}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
      >
        <HeroHeader title="알림" subtitle={today} right={<HeroPill text={statusText} tone={statusLive ? 'live' : 'neutral'} />} />
        <View style={styles.body}>
        <Card style={{ paddingVertical: 4 }}>
          <ListRow
            icon="notifications-outline"
            title="받은 알림"
            subtitle={unseen > 0 ? `새 알림 ${unseen}건` : '지금까지 받은 출발·하차 알림'}
            onPress={() => router.push('/history')}
            right={
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                {unseen > 0 ? (
                  <View style={[styles.badge, { backgroundColor: t.danger }]}>
                    <Text style={styles.badgeText}>{unseen > 99 ? '99+' : unseen}</Text>
                  </View>
                ) : null}
                <Icon name="chevron-forward" size={18} color={t.sub} />
              </View>
            }
          />
          <ListRow
            icon="stopwatch-outline"
            title="도착 정확도"
            subtitle="출발할 때 알려 준 도착 시각과 실제 도착 비교"
            onPress={() => router.push('/accuracy')}
            last
          />
        </Card>
        {setup && !setupDone ? (
          <Card>
            <Text style={[styles.cardTitle, { color: t.text }]}>처음 설정하기</Text>
            <Muted style={{ marginBottom: 4 }}>아래 단계를 마치면 앱을 닫아도 알림을 받을 수 있습니다.</Muted>
            <ListRow
              icon={setup.notifications ? 'checkmark-circle' : 'notifications'}
              iconColor={setup.notifications ? t.success : t.warning}
              title="1. 알림 허용"
              subtitle={setup.notifications ? '완료' : '눌러서 허용'}
              onPress={async () => {
                await ensureNotificationPermission();
                await load();
              }}
            />
            <ListRow
              icon={setup.background ? 'checkmark-circle' : 'location'}
              iconColor={setup.background ? t.success : t.warning}
              title='2. 위치 "항상 허용"'
              subtitle={setup.background ? '완료' : '앱을 닫아도 출발·하차 알림을 받으려면 필요합니다'}
              onPress={async () => {
                await requestLocationPermissions();
                await applyMonitoringChanges();
                await load();
              }}
            />
            <ListRow
              icon={trips.length ? 'checkmark-circle' : 'add-circle'}
              iconColor={trips.length ? t.success : t.warning}
              title="3. 첫 출근길 만들기"
              subtitle={trips.length ? '완료' : '집과 회사만 고르면 경로를 찾아 출발할 때를 알려 드려요'}
              onPress={() => (trips.length ? undefined : openSetup())}
              last
            />
          </Card>
        ) : null}

        {ride?.active ? (
          <Card onPress={() => router.push('/ride')}>
            <View style={styles.rowBetween}>
              <Pill text="하차 알림" tone="success" icon="flag" />
              <Icon name="chevron-forward" color={t.sub} size={18} />
            </View>
            <Text style={[styles.cardTitle, { color: t.text, marginTop: 8 }]}>
              {ride.routeNo}번 → {ride.stopName || ride.stopNo}
            </Text>
            <Text style={[styles.big, { color: t.success }]}>
              {rideState?.lastCnt != null ? (rideState.lastCnt <= 0 ? '곧 도착' : `${rideState.lastCnt}정거장 전`) : '버스 확인 중…'}
            </Text>
          </Card>
        ) : null}

        <SectionTitle
          right={
            <Pressable onPress={addTrip} hitSlop={10} accessibilityRole="button" accessibilityLabel="경로 추가">
              <Text style={{ color: t.primary, fontWeight: '700' }}>추가</Text>
            </Pressable>
          }
        >
          출퇴근 경로
        </SectionTitle>
        <Card style={{ paddingVertical: 4 }}>
          {trips.length === 0 ? (
            <>
              <ListRow
                icon="navigate-outline"
                title="출근길 설정하기"
                subtitle="지도에서 집과 회사만 고르면 버스·지하철 경로를 찾아 드려요"
                onPress={openSetup}
              />
              <ListRow
                icon="home-outline"
                title="퇴근길 추가"
                subtitle="회사뿐 아니라 운동·학원에서 출발하는 경로도 따로 만들 수 있어요"
                onPress={() => openTripEditor('new', 'home', '퇴근길')}
                last
              />
            </>
          ) : (
            trips.map((c, i) => (
              <ListRow
                key={c.id}
                icon={c.kind === 'work' ? 'briefcase-outline' : c.kind === 'home' ? 'home-outline' : 'navigate-outline'}
                iconColor={c.enabled ? t.primary : t.sub}
                title={c.label}
                subtitle={`${c.origin.name} → ${c.destination.name} · ${segmentsSummary(c.segments)}\n${formatTime(c.windowStart)}~${formatTime(c.windowEnd)} · ${describeDays(c.days)}${
                  !c.enabled ? ' · 꺼짐' : departAlertOn(c) ? ` · 출발 ${departLeadMin(c)}분 전 알림` : ''
                }`}
                right={activeTrips.includes(c) ? <Pill text="안내 중" tone="success" icon="radio" /> : undefined}
                onPress={() => openTripEditor(c.id)}
                last={i === trips.length - 1}
              />
            ))
          )}
        </Card>

        {!ride?.active ? (
          <Card style={{ paddingVertical: 4 }}>
            <ListRow
              icon="flag-outline"
              title="하차 알림"
              subtitle="버스에 탄 뒤 내릴 정류장 몇 정거장 전에 알려 드려요"
              onPress={() => router.push('/ride')}
              last
            />
          </Card>
        ) : null}

        <View style={{ height: 80 }} />
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { paddingBottom: 24 },
  body: { paddingHorizontal: 16, paddingTop: 8 },
  header: { flexDirection: 'row', alignItems: 'flex-end', marginBottom: 14 },
  date: { fontSize: 13, fontWeight: '700' },
  h1: { fontSize: 28, fontWeight: '800', marginTop: 2 },
  cardTitle: { fontSize: 17, fontWeight: '700', marginBottom: 2 },
  big: { fontSize: 30, fontWeight: '800', marginTop: 4, fontVariant: ['tabular-nums'] },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center', marginRight: 6 },
  badgeText: { color: '#FFFFFF', fontSize: 11.5, fontWeight: '700' },
});
