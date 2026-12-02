/**
 * 도착 정확도 (B1): 출발할 때 알려 준 예상 도착 시각과 실제 도착(도착지 반경 진입) 비교
 *  - 최근 14일 요약: 중앙 오차 · ±2분 안 비율 · 이동 방식별
 *  - 최근 기록 목록 (날짜 · 경로 · 예상 → 실제 · ±오차 색상 · 감지한 버스 탑승)
 */
import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Card, EmptyState, Muted, SectionTitle, useTheme, type Theme } from '../components/ui';
import { WITHIN_SEC, accuracySummary, biasText, errorText, type AccuracyStats, type Journey } from '../core/accuracy';
import { hhmm } from '../core/commute';
import type { TravelMode } from '../core/trip.types';
import { clearJourneys, getJourneys } from '../services/journeys';

const MODE_LABEL: Record<TravelMode, string> = { transit: '대중교통', car: '차', 'park-ride': '역까지 차' };

function dayLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} (${'일월화수목금토'[d.getDay()]})`;
}

function minLabel(sec: number | null): string {
  if (sec == null) return '-';
  const m = sec / 60;
  return m < 1 ? `${Math.round(sec)}초` : `${m.toFixed(m < 10 ? 1 : 0)}분`;
}

function errColor(t: Theme, errorSec: number): string {
  const a = Math.abs(errorSec);
  return a <= WITHIN_SEC ? t.success : a <= 5 * 60 ? t.warning : t.danger;
}

function StatBox({ t, label, value }: { t: Theme; label: string; value: string }) {
  return (
    <View style={styles.stat}>
      <Text style={[styles.statValue, { color: t.text }]}>{value}</Text>
      <Text style={{ color: t.sub, fontSize: 12 }}>{label}</Text>
    </View>
  );
}

function statLine(s: AccuracyStats): string {
  return `${s.n}회 · 중앙 오차 ${minLabel(s.medianAbsSec)} · ±2분 안 ${s.withinPct ?? 0}%${s.medianSec ? ` · 보통 ${errorText(s.medianSec)}` : ''}`;
}

export default function AccuracyScreen() {
  const t = useTheme();
  const [items, setItems] = useState<Journey[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    setItems(await getJourneys());
    setNow(Date.now());
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const summary = useMemo(() => accuracySummary(items, now, 14), [items, now]);

  const clear = () =>
    Alert.alert('정확도 기록 삭제', '모든 도착 기록을 지울까요? 도착 시각 보정도 처음부터 다시 배웁니다.', [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: async () => {
          await clearJourneys();
          setItems([]);
        },
      },
    ]);

  return (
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
      <SectionTitle>최근 14일</SectionTitle>
      <Card>
        {summary.n ? (
          <>
            <View style={styles.stats}>
              <StatBox t={t} label="중앙 오차" value={minLabel(summary.medianAbsSec)} />
              <StatBox t={t} label="±2분 안" value={`${summary.withinPct ?? 0}%`} />
              <StatBox t={t} label="도착 기록" value={`${summary.n}회`} />
            </View>
            {(Object.keys(summary.byMode) as TravelMode[]).map((m) => (
              <Muted key={m} style={{ marginTop: 6 }}>
                {MODE_LABEL[m]}: {statLine(summary.byMode[m]!)}
              </Muted>
            ))}
            {summary.expired ? <Muted style={{ marginTop: 6 }}>도착을 못 잰 출발 {summary.expired}회</Muted> : null}
          </>
        ) : (
          <Muted>
            아직 도착 기록이 없어요. 출발 알림이나 출발지 이탈 안내를 받은 뒤 도착지에 도착하면 예상과 실제 도착 시각이 자동으로 기록됩니다.
          </Muted>
        )}
        <Muted style={{ marginTop: 8, fontSize: 12 }}>
          같은 경로·시간대 기록이 5번 넘게 모이고 보통 1분 넘게 틀리면, 다음 안내부터 도착 시각을 그만큼 보정해요.
        </Muted>
      </Card>

      <SectionTitle
        right={
          items.length ? (
            <Pressable onPress={clear} hitSlop={10}>
              <Text style={{ color: t.danger, fontWeight: '700' }}>지우기</Text>
            </Pressable>
          ) : undefined
        }
      >
        최근 기록
      </SectionTitle>
      {items.length === 0 ? (
        <EmptyState icon="stopwatch-outline" title="기록이 없습니다" body="출퇴근 안내를 받고 이동하면 여기에 쌓여요." />
      ) : (
        items.slice(0, 100).map((j) => {
          const arrived = j.status === 'arrived' && j.actualArriveAt != null && j.errorSec != null;
          const color = arrived ? errColor(t, j.errorSec!) : t.sub;
          const bias = biasText(j.biasSec ?? 0);
          return (
            <View key={j.id} style={[styles.item, { backgroundColor: t.card }]}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: t.sub, fontSize: 12 }}>
                  {dayLabel(j.departedAt)} · {hhmm(j.departedAt)} 출발 · {MODE_LABEL[j.mode] ?? j.mode}
                </Text>
                <Text style={[styles.title, { color: t.text }]} numberOfLines={1}>
                  {j.label}
                  {j.lines.filter(Boolean).length ? ` · ${j.lines.filter(Boolean).join(' → ')}` : ''}
                </Text>
                <Text style={{ color: t.sub, fontSize: 13 }}>
                  예상 {hhmm(j.predictedArriveAt)}
                  {bias ? ` (${bias})` : ''} → {arrived ? `실제 ${hhmm(j.actualArriveAt!)}` : j.status === 'expired' ? '도착 못 잼' : '이동 중'}
                </Text>
                {j.bus ? (
                  <Text style={{ color: t.sub, fontSize: 12, marginTop: 2 }}>
                    {j.bus.routeNo}번 {hhmm(j.bus.boardedAt)} 탑승 감지
                    {j.bus.rideSec ? ` · ${Math.round(j.bus.rideSec / 60)}분 탑승${j.bus.stops ? ` · ${j.bus.stops}정거장` : ''}` : ''}
                  </Text>
                ) : null}
              </View>
              <Text style={[styles.err, { color }]}>
                {arrived ? (Math.round(j.errorSec! / 60) === 0 ? '정시' : `${j.errorSec! > 0 ? '+' : '−'}${Math.abs(Math.round(j.errorSec! / 60))}분`) : '—'}
              </Text>
            </View>
          );
        })
      )}
      <View style={{ height: 40 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 24 },
  stats: { flexDirection: 'row', justifyContent: 'space-between' },
  stat: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: 22, fontWeight: '800', fontVariant: ['tabular-nums'] },
  item: { flexDirection: 'row', alignItems: 'center', padding: 14, borderRadius: 14, marginBottom: 8 },
  title: { fontSize: 15, fontWeight: '600', marginVertical: 2 },
  err: { fontSize: 18, fontWeight: '800', marginLeft: 10, fontVariant: ['tabular-nums'] },
});
