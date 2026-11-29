/**
 * 홈 화면 경로 카드 (출근길 · 퇴근길 · 운동/학원에서 출발하는 경로)
 *  - 지금 출발하면 무엇을 타는지 (첫 차편 → 환승 차편) · 도착 시각 ± 오차
 *  - 단계별 시각 타임라인 (걷기 · 기다리기 · 버스/지하철), 추정 단계는 "추정" 표시
 *  - 다른 선택지 도착 시각 · 차로 가면 도착 시각
 */
import { router } from 'expo-router';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { hhmm, minText } from '../core/commute';
import { routeStyle } from '../core/routeStyle';
import { lineLabel, type PlannedOption, type TripStep } from '../core/trip';
import type { TransitSegment, Trip, TripKind } from '../core/trip.types';
import { useTripPlan } from '../services/useTripPlan';
import { Icon, useTheme, type IconName, type Theme } from './ui';

const REFRESH_SEC = 20;
/** 대전 1호선 노선색 */
const SUBWAY_COLOR = '#00A650';

export function openTripEditor(id: string, kind?: TripKind, label?: string): void {
  router.push({ pathname: '/trip/[id]', params: { id, ...(kind ? { kind } : {}), ...(label ? { label } : {}) } });
}

/** 구간 요약: "311번 → 1호선" */
export function segmentsSummary(segs: TransitSegment[]): string {
  if (!segs.length) return '구간 없음';
  return segs
    .map((s) => {
      if (s.mode === 'subway') return lineLabel(s, '');
      if (!s.routes.length) return '버스';
      return `${s.routes[0]}번${s.routes.length > 1 ? ` 외 ${s.routes.length - 1}` : ''}`;
    })
    .join(' → ');
}

function lineColor(seg: TransitSegment | undefined, line: string): string {
  if (!seg || seg.mode === 'subway') return SUBWAY_COLOR;
  return routeStyle(undefined, line).color;
}

function pillText(seg: TransitSegment | undefined, line: string): string {
  if (!seg) return line;
  return seg.mode === 'bus' ? line : lineLabel(seg, line);
}

function plusMinus(sec: number): string {
  return sec >= 60 ? `±${Math.round(sec / 60)}분` : '';
}

function stepIcon(s: TripStep): IconName {
  if (s.kind === 'walk') return 'walk';
  if (s.kind === 'wait') return 'time-outline';
  return s.mode === 'subway' ? 'subway-outline' : 'bus-outline';
}

function optionLabel(trip: Trip, o: PlannedOption): string {
  return o.lines.map((l, i) => pillText(trip.segments[i], l)).join(' → ');
}

export function TripCard({ trip }: { trip: Trip }) {
  const t = useTheme();
  const { plan, error, fromHere } = useTripPlan(trip, REFRESH_SEC);

  const best = plan?.best ?? null;
  const car = plan?.car ?? null;
  const goCar = plan?.recommend === 'car' && !!car;
  const tone = !plan ? t.sub : goCar ? t.warning : best?.state === 'hurry' ? t.danger : best ? t.success : t.danger;
  const others = (plan?.options ?? []).filter((o) => o !== best && o.state !== 'miss').slice(0, 3);

  const action = goCar
    ? '차로 가세요'
    : !best
      ? ''
      : best.state === 'hurry'
        ? '서두르면 탈 수 있어요'
        : best.slackSec < 120
          ? '지금 출발하세요'
          : `${minText(best.slackSec)} 안에 출발`;
  const arriveAt = goCar ? car!.arriveAt : best?.arriveAt;
  const unc = goCar ? '' : best ? plusMinus(best.uncertaintySec) : '';

  return (
    <Pressable
      onPress={() => openTripEditor(trip.id)}
      style={({ pressed }) => [styles.card, { backgroundColor: t.bg, opacity: pressed ? 0.9 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel={`${trip.label} 경로 설정`}
    >
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: tone }]} />
        <Text style={[styles.label, { color: t.text }]}>{trip.label}</Text>
        <Text style={[styles.route, { color: t.sub }]} numberOfLines={1}>
          {fromHere ? '여기' : trip.origin.name} → {trip.destination.name}
        </Text>
        <View style={styles.gear}>
          <Icon name="settings-outline" size={18} color={t.sub} />
        </View>
      </View>

      {!plan && !error ? <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 14 }} /> : null}
      {error && !plan ? <Text style={{ color: t.danger, marginTop: 8, fontSize: 13.5 }}>{error}</Text> : null}

      {plan ? (
        <>
          {best || goCar ? (
            <View style={styles.hero}>
              <View style={{ flex: 1 }}>
                <View style={styles.pills}>
                  {goCar ? (
                    <View style={[styles.pill, { backgroundColor: t.warning }]}>
                      <Icon name="car-outline" size={18} color="#FFFFFF" />
                    </View>
                  ) : (
                    best!.lines.map((l, i) => (
                      <View key={`${i}-${l}`} style={styles.pillWrap}>
                        {i > 0 ? <Icon name="chevron-forward" size={14} color={t.sub} style={{ marginHorizontal: 2 }} /> : null}
                        <View style={[styles.pill, { backgroundColor: lineColor(trip.segments[i], l) }]}>
                          <Text style={styles.pillText} numberOfLines={1}>
                            {pillText(trip.segments[i], l)}
                          </Text>
                        </View>
                      </View>
                    ))
                  )}
                </View>
                <Text style={[styles.heroTitle, { color: !goCar && best?.state === 'hurry' ? t.danger : t.text }]}>{action}</Text>
                {goCar ? <Text style={{ color: t.sub, fontSize: 13 }}>차로 약 {minText(car!.sec)}</Text> : null}
                {!goCar && best ? (
                  <Text style={{ color: t.sub, fontSize: 13 }}>
                    {best.state === 'hurry' ? '빠른 걸음으로' : `${hhmm(best.leaveBy)}까지 출발`}
                  </Text>
                ) : null}
              </View>
              {arriveAt ? (
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={[styles.arrive, { color: t.text }]}>{hhmm(arriveAt)}</Text>
                  <Text style={{ color: t.sub, fontSize: 12.5 }} numberOfLines={1}>
                    {unc ? `${unc} · ` : ''}
                    {trip.destination.name} 도착
                  </Text>
                </View>
              ) : null}
            </View>
          ) : (
            <View style={{ marginTop: 10 }}>
              <Text style={[styles.heroTitle, { color: t.danger }]}>{plan.headline}</Text>
              {plan.detail ? <Text style={{ color: t.sub, fontSize: 13, marginTop: 2 }}>{plan.detail}</Text> : null}
            </View>
          )}

          {best ? (
            <View style={[styles.timeline, { borderColor: t.border }]}>
              {goCar ? <Text style={[styles.tlCaption, { color: t.sub }]}>대중교통으로 가면</Text> : null}
              {best.steps.map((s, i) => (
                <TimelineRow key={`${i}-${s.startAt}`} t={t} time={hhmm(s.startAt)} icon={stepIcon(s)} title={s.title} estimated={s.estimated} color={s.kind === 'ride' ? lineColor(s.segmentIndex != null ? trip.segments[s.segmentIndex] : undefined, s.line ?? '') : undefined} />
              ))}
              <TimelineRow t={t} time={hhmm(best.arriveAt)} icon="flag-outline" title={`${trip.destination.name} 도착`} last bold />
            </View>
          ) : null}

          {others.length || car ? (
            <View style={styles.alts}>
              {others.map((o) => (
                <View key={`${o.lines.join('-')}-${o.arriveAt}`} style={[styles.alt, { backgroundColor: t.card }]}>
                  <Text style={[styles.altRoute, { color: lineColor(trip.segments[0], o.lines[0] ?? '') }]} numberOfLines={1}>
                    {optionLabel(trip, o)}
                  </Text>
                  <Text style={{ color: t.text, fontSize: 12.5 }}>{hhmm(o.arriveAt)} 도착</Text>
                </View>
              ))}
              {goCar && best ? (
                <View style={[styles.alt, { backgroundColor: t.card }]}>
                  <Text style={[styles.altRoute, { color: lineColor(trip.segments[0], best.lines[0] ?? '') }]} numberOfLines={1}>
                    {optionLabel(trip, best)}
                  </Text>
                  <Text style={{ color: t.text, fontSize: 12.5 }}>{hhmm(best.arriveAt)} 도착</Text>
                </View>
              ) : null}
              {car && !goCar ? (
                <View style={[styles.alt, { backgroundColor: t.card }]}>
                  <Icon name="car-outline" size={14} color={t.sub} />
                  <Text style={{ color: t.text, fontSize: 12.5, marginLeft: 4 }}>차 {hhmm(car.arriveAt)} 도착</Text>
                </View>
              ) : null}
            </View>
          ) : null}

          <Text style={{ color: t.sub, fontSize: 11.5, marginTop: 8 }}>
            {hhmm(plan.at)} 기준 · {REFRESH_SEC}초마다 갱신{best?.estimated ? ' · 일부 시각은 추정' : ''}
          </Text>
        </>
      ) : null}
    </Pressable>
  );
}

function TimelineRow({
  t,
  time,
  icon,
  title,
  estimated,
  color,
  last,
  bold,
}: {
  t: Theme;
  time: string;
  icon: IconName;
  title: string;
  estimated?: boolean;
  color?: string;
  last?: boolean;
  bold?: boolean;
}) {
  const c = color ?? t.sub;
  return (
    <View style={styles.tlRow}>
      <Text style={[styles.tlTime, { color: bold ? t.text : t.sub }]}>{time}</Text>
      <View style={styles.tlRail}>
        <View style={[styles.tlIcon, { backgroundColor: c + '1F' }]}>
          <Icon name={icon} size={14} color={c} />
        </View>
        {!last ? <View style={[styles.tlLine, { backgroundColor: t.border }]} /> : null}
      </View>
      <View style={styles.tlBody}>
        <Text style={{ color: t.text, fontSize: 13.5, fontWeight: bold ? '700' : '500', flexShrink: 1 }} numberOfLines={2}>
          {title.replace(/ \(추정\)$/, '')}
        </Text>
        {estimated ? (
          <View style={[styles.estBadge, { backgroundColor: t.warningSoft }]}>
            <Text style={{ color: t.warning, fontSize: 11, fontWeight: '700' }}>추정</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** 경로가 하나도 없을 때 */
export function TripSetupCard() {
  const t = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: t.primarySoft }]}>
      <Pressable onPress={() => openTripEditor('new', 'work', '출근길')} accessibilityRole="button" style={({ pressed }) => pressed && { opacity: 0.8 }}>
        <View style={styles.head}>
          <Icon name="navigate-outline" size={20} color={t.primary} />
          <Text style={[styles.label, { color: t.primary, marginLeft: 6 }]}>출근길 설정하기</Text>
        </View>
        <Text style={{ color: t.text, fontSize: 13.5, lineHeight: 20, marginTop: 6 }}>
          집 · 회사 · 타는 버스나 지하철을 정하면, 집을 나서는 순간 무엇을 타고 어디서 갈아타서 몇 시에 도착하는지 알려 드려요.
        </Text>
      </Pressable>
      <Pressable
        onPress={() => openTripEditor('new', 'home', '퇴근길')}
        accessibilityRole="button"
        hitSlop={8}
        style={({ pressed }) => [styles.smallLink, pressed && { opacity: 0.6 }]}
      >
        <Icon name="add" size={16} color={t.primary} />
        <Text style={{ color: t.primary, fontWeight: '700', fontSize: 13.5, marginLeft: 2 }}>퇴근길 추가</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 18, padding: 14, marginTop: 6, marginBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'center', minHeight: 28 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  label: { fontSize: 15, fontWeight: '800' },
  route: { flex: 1, fontSize: 12.5, marginLeft: 8 },
  gear: { width: 32, height: 28, alignItems: 'flex-end', justifyContent: 'center' },
  hero: { flexDirection: 'row', alignItems: 'flex-end', marginTop: 12 },
  pills: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 },
  pillWrap: { flexDirection: 'row', alignItems: 'center' },
  pill: { minWidth: 48, height: 30, paddingHorizontal: 9, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  pillText: { color: '#FFFFFF', fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  heroTitle: { fontSize: 18, fontWeight: '800' },
  arrive: { fontSize: 30, fontWeight: '800', fontVariant: ['tabular-nums'], letterSpacing: -0.5 },
  timeline: { marginTop: 12, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  tlCaption: { fontSize: 12, fontWeight: '700', marginBottom: 6 },
  tlRow: { flexDirection: 'row', alignItems: 'flex-start' },
  tlTime: { width: 44, fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'], paddingTop: 4 },
  tlRail: { width: 28, alignItems: 'center', alignSelf: 'stretch' },
  tlIcon: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  tlLine: { width: 2, flex: 1, minHeight: 10, marginVertical: 2 },
  tlBody: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingTop: 3, paddingBottom: 10, paddingLeft: 6 },
  estBadge: { marginLeft: 6, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6 },
  alts: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 },
  alt: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, height: 32, borderRadius: 16, marginRight: 6, marginBottom: 6 },
  altRoute: { fontSize: 13, fontWeight: '800', marginRight: 6, maxWidth: 140 },
  smallLink: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, marginTop: 2 },
});
