/**
 * 홈 화면 경로 카드 (출근길 · 퇴근길 · 운동/학원에서 출발하는 경로)
 *  - 지금 출발하면 무엇을 타는지 (첫 차편 → 환승 차편) · 도착 시각 ± 오차
 *  - 단계별 시각 타임라인 (걷기 · 기다리기 · 버스/지하철), 추정 단계는 "추정" 표시
 *  - 다른 선택지 도착 시각
 *  - 이동 방식 (대중교통 · 차 · 역까지 차): 오늘 정해진 방식과 근거, 눌러서 직접 고르기, 방식별 도착 비교
 */
import { router } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { biasText } from '../core/accuracy';
import { hhmm, minText } from '../core/commute';
import { routeStyle } from '../core/routeStyle';
import { targetArriveAt, type AllModePlans } from '../core/modes';
import { lineLabel, type PlannedOption, type PlannedTrip, type TripStep } from '../core/trip';
import type { ModeDecision, TransitSegment, TravelMode, Trip, TripKind } from '../core/trip.types';
import { useTripPlans } from '../services/useTripPlan';
import { Icon, useTheme, type IconName, type Theme } from './ui';

const REFRESH_SEC = 20;
/** 대전 1호선 노선색 */
const SUBWAY_COLOR = '#00A650';

/** 출퇴근 설정 (집·회사만 고르면 경로 추천) */
export function openSetup(): void {
  router.push('/setup');
}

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
  if (s.kind === 'drive') return 'car-outline';
  return s.mode === 'subway' ? 'subway-outline' : 'bus-outline';
}

function optionLabel(trip: Trip, o: PlannedOption): string {
  return o.lines
    .map((l, i) => (l ? pillText(trip.segments[i], l) : ''))
    .filter(Boolean)
    .join(' → ');
}

const MODES: { mode: TravelMode; label: string; icon: IconName }[] = [
  { mode: 'transit', label: '대중교통', icon: 'bus-outline' },
  { mode: 'car', label: '차', icon: 'car-outline' },
  { mode: 'park-ride', label: '역까지 차', icon: 'car-sport-outline' },
];

const REASON_ICON: Record<ModeDecision['reason'], IconName> = {
  default: 'navigate-outline',
  manual: 'hand-left-outline',
  'car-weekday': 'repeat-outline',
  'car-date': 'today-outline',
  calendar: 'calendar-outline',
  'detected-driving': 'speedometer-outline',
  late: 'alert-circle-outline',
};

function reasonText(d: ModeDecision): string {
  switch (d.reason) {
    case 'manual':
      return '직접 선택 · 다시 누르면 자동';
    case 'detected-driving':
      return '차로 이동 중으로 감지';
    case 'car-date':
      return '오늘 날짜를 차로 표시';
    case 'car-weekday':
      return d.note ?? '이 요일은 차로';
    case 'calendar':
      return d.note ?? '캘린더 일정';
    case 'late':
      return d.note ?? '대중교통으로는 늦음';
    default:
      return d.note ?? '';
  }
}

function plansFor(plans: AllModePlans, mode: TravelMode): PlannedTrip | null {
  return mode === 'car' ? plans.car : mode === 'park-ride' ? plans.parkRide : plans.transit;
}

/** 목표 도착 시각 대비 여유 / 늦음 */
function targetText(trip: Trip, at: number, arriveAt: number): { text: string; late: boolean } | null {
  const target = targetArriveAt(trip, at);
  if (target == null || !trip.targetArrive) return null;
  const diffMin = Math.round((target - arriveAt) / 60_000);
  const goal = `목표 ${String(trip.targetArrive.hour).padStart(2, '0')}:${String(trip.targetArrive.minute).padStart(2, '0')}`;
  if (diffMin > 0) return { text: `${goal} · ${diffMin}분 여유`, late: false };
  if (diffMin === 0) return { text: `${goal} · 딱 맞음`, late: false };
  return { text: `${goal} · ${-diffMin}분 늦음`, late: true };
}

export function TripCard({ trip }: { trip: Trip }) {
  const t = useTheme();
  const { decision, plans, error, fromHere, setManualMode } = useTripPlans(trip, REFRESH_SEC);
  /** 누른 직후 다시 계산될 때까지 먼저 보여 줄 방식 */
  const [pending, setPending] = useState<TravelMode | null>(null);

  const available = MODES.filter((m) => m.mode === 'transit' || (trip.hasCar && !!plans && !!plansFor(plans, m.mode)));
  const wanted = pending ?? decision?.mode ?? 'transit';
  const mode: TravelMode = plans && plansFor(plans, wanted) ? wanted : 'transit';
  const plan = plans ? plansFor(plans, mode) : null;

  const choose = (m: TravelMode) => {
    // 직접 고른 방식을 다시 누르면 자동으로
    const clear = decision?.reason === 'manual' && decision.mode === m;
    setPending(clear ? null : m);
    void setManualMode(clear ? null : m)
      .catch(() => undefined)
      .finally(() => setPending(null));
  };

  const best = plan?.best ?? null;
  const isCar = mode === 'car';
  const tone = !plan ? t.sub : isCar ? t.warning : best?.state === 'hurry' ? t.danger : best ? t.success : t.danger;
  const others = (plan?.options ?? []).filter((o) => o !== best && o.state !== 'miss').slice(0, 3);

  const action = !best
    ? ''
    : isCar
      ? '차로 가세요'
      : best.state === 'hurry'
        ? '서두르면 탈 수 있어요'
        : best.slackSec < 120
          ? '지금 출발하세요'
          : `${minText(best.slackSec)} 안에 출발`;
  const sub = !best
    ? ''
    : isCar
      ? plan?.car
        ? `차로 약 ${minText(plan.car.sec)}`
        : ''
      : best.state === 'hurry'
        ? '빠른 걸음으로'
        : `${hhmm(best.leaveBy)}까지 출발`;
  const unc = best ? plusMinus(best.uncertaintySec) + (plan?.arriveBiasSec ? ` · ${biasText(plan.arriveBiasSec)}` : '') : '';
  const target = plan && best ? targetText(trip, plan.at, best.arriveAt) : null;
  // 역까지 차는 앞 구간을 건너뛰어 lines 에 '' 가 들어 있음
  const visibleLines = best ? best.lines.map((l, i) => ({ l, i })).filter((x) => x.l) : [];
  const showCarPill = mode !== 'transit';

  const compare = plans
    ? available
        .filter((m) => m.mode !== mode)
        .map((m) => ({ ...m, at: plansFor(plans, m.mode)?.best?.arriveAt ?? null }))
        .filter((m): m is (typeof MODES)[number] & { at: number } => m.at != null)
    : [];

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

      {plans && available.length > 1 ? (
        <View style={[styles.segmented, { backgroundColor: t.chip }]} accessibilityRole="tablist">
          {available.map((m) => {
            const sel = m.mode === mode;
            return (
              <Pressable
                key={m.mode}
                onPress={() => choose(m.mode)}
                accessibilityRole="tab"
                accessibilityState={{ selected: sel }}
                accessibilityLabel={`${m.label}로 안내`}
                hitSlop={{ top: 4, bottom: 4 }}
                style={({ pressed }) => [
                  styles.segment,
                  sel && styles.segmentSel,
                  sel && { backgroundColor: t.card, shadowColor: t.shadow },
                  pressed && !sel && { opacity: 0.6 },
                ]}
              >
                <Icon name={m.icon} size={15} color={sel ? t.text : t.sub} />
                <Text style={[styles.segmentText, { color: sel ? t.text : t.sub, fontWeight: sel ? '700' : '600' }]} numberOfLines={1}>
                  {m.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {decision && decision.reason !== 'default' && !pending ? (
        <View style={styles.reason}>
          <Icon name={REASON_ICON[decision.reason]} size={13} color={decision.reason === 'late' ? t.danger : t.primary} />
          <Text
            style={{ color: decision.reason === 'late' ? t.danger : t.primary, fontSize: 12.5, fontWeight: '600', marginLeft: 4, flexShrink: 1 }}
            numberOfLines={1}
          >
            {reasonText(decision)}
          </Text>
        </View>
      ) : null}

      {!plans && !error ? <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 14 }} /> : null}
      {error && !plans ? <Text style={{ color: t.danger, marginTop: 8, fontSize: 13.5 }}>{error}</Text> : null}

      {plan ? (
        <>
          {best ? (
            <View style={styles.hero}>
              <View style={{ flex: 1 }}>
                <View style={styles.pills}>
                  {showCarPill ? (
                    <View style={[styles.pill, { backgroundColor: t.warning }]}>
                      <Icon name="car-outline" size={18} color="#FFFFFF" />
                    </View>
                  ) : null}
                  {visibleLines.map(({ l, i }, k) => (
                    <View key={`${i}-${l}`} style={styles.pillWrap}>
                      {k > 0 || showCarPill ? <Icon name="chevron-forward" size={14} color={t.sub} style={{ marginHorizontal: 2 }} /> : null}
                      <View style={[styles.pill, { backgroundColor: lineColor(trip.segments[i], l) }]}>
                        <Text style={styles.pillText} numberOfLines={1}>
                          {pillText(trip.segments[i], l)}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
                <Text style={[styles.heroTitle, { color: !isCar && best.state === 'hurry' ? t.danger : t.text }]}>{action}</Text>
                {sub ? <Text style={{ color: t.sub, fontSize: 13 }}>{sub}</Text> : null}
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={[styles.arrive, { color: target?.late ? t.danger : t.text }]}>{hhmm(best.arriveAt)}</Text>
                <Text style={{ color: t.sub, fontSize: 12.5 }} numberOfLines={1}>
                  {unc ? `${unc} · ` : ''}
                  {trip.destination.name} 도착
                </Text>
                {target ? (
                  <Text style={{ color: target.late ? t.danger : t.success, fontSize: 12.5, fontWeight: '700', marginTop: 1 }} numberOfLines={1}>
                    {target.text}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : (
            <View style={{ marginTop: 10 }}>
              <Text style={[styles.heroTitle, { color: t.danger }]}>{plan.headline || '지금 탈 수 있는 차편이 없습니다'}</Text>
              {plan.detail ? <Text style={{ color: t.sub, fontSize: 13, marginTop: 2 }}>{plan.detail}</Text> : null}
            </View>
          )}

          {best ? (
            <View style={[styles.timeline, { borderColor: t.border }]}>
              {best.steps.map((s, i) => (
                <TimelineRow
                  key={`${i}-${s.startAt}`}
                  t={t}
                  time={hhmm(s.startAt)}
                  icon={stepIcon(s)}
                  title={s.title}
                  estimated={s.estimated}
                  color={
                    s.kind === 'ride'
                      ? lineColor(s.segmentIndex != null ? trip.segments[s.segmentIndex] : undefined, s.line ?? '')
                      : s.kind === 'drive'
                        ? t.warning
                        : undefined
                  }
                />
              ))}
              <TimelineRow t={t} time={hhmm(best.arriveAt)} icon="flag-outline" title={`${trip.destination.name} 도착`} last bold />
            </View>
          ) : null}

          {others.length ? (
            <View style={styles.alts}>
              {others.map((o) => {
                const first = Math.max(0, o.lines.findIndex(Boolean));
                return (
                  <View key={`${o.lines.join('-')}-${o.arriveAt}`} style={[styles.alt, { backgroundColor: t.card }]}>
                    <Text style={[styles.altRoute, { color: lineColor(trip.segments[first], o.lines[first] ?? '') }]} numberOfLines={1}>
                      {optionLabel(trip, o)}
                    </Text>
                    <Text style={{ color: t.text, fontSize: 12.5 }}>{hhmm(o.arriveAt)} 도착</Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          {compare.length && best ? (
            <View style={[styles.compare, { borderColor: t.border }]}>
              {compare.map((m) => {
                const d = Math.round((m.at - best.arriveAt) / 60_000);
                const diff = d === 0 ? '같음' : d > 0 ? `${d}분 늦게` : `${-d}분 빨리`;
                return (
                  <Pressable
                    key={m.mode}
                    onPress={() => choose(m.mode)}
                    accessibilityRole="button"
                    accessibilityLabel={`${m.label}로 바꾸기, ${hhmm(m.at)} 도착`}
                    style={({ pressed }) => [styles.cmp, { backgroundColor: t.card, opacity: pressed ? 0.6 : 1 }]}
                  >
                    <Icon name={m.icon} size={15} color={t.sub} />
                    <Text style={{ color: t.text, fontSize: 13, fontWeight: '600', marginLeft: 5 }} numberOfLines={1}>
                      {m.label} {hhmm(m.at)}
                    </Text>
                    <Text style={{ color: d < 0 ? t.success : t.sub, fontSize: 12, marginLeft: 5 }} numberOfLines={1}>
                      {diff}
                    </Text>
                  </Pressable>
                );
              })}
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
      <Pressable onPress={openSetup} accessibilityRole="button" style={({ pressed }) => pressed && { opacity: 0.8 }}>
        <View style={styles.head}>
          <Icon name="navigate-outline" size={20} color={t.primary} />
          <Text style={[styles.label, { color: t.primary, marginLeft: 6 }]}>출근길 설정하기</Text>
        </View>
        <Text style={{ color: t.text, fontSize: 13.5, lineHeight: 20, marginTop: 6 }}>
          지도에서 집과 회사만 고르면 버스·지하철 경로를 찾아 드려요. 집을 나서는 순간 무엇을 타고 몇 시에 도착하는지 알려 드려요.
        </Text>
      </Pressable>
      <Pressable
        onPress={() => openTripEditor('new', 'work', '출근길')}
        accessibilityRole="button"
        hitSlop={8}
        style={({ pressed }) => [styles.smallLink, pressed && { opacity: 0.6 }]}
      >
        <Icon name="create-outline" size={16} color={t.primary} />
        <Text style={{ color: t.primary, fontWeight: '700', fontSize: 13.5, marginLeft: 4 }}>직접 편집</Text>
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
  segmented: { flexDirection: 'row', borderRadius: 10, padding: 3, marginTop: 10 },
  segment: { flex: 1, height: 38, borderRadius: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  segmentSel: { shadowOpacity: 0.08, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  segmentText: { fontSize: 13.5, marginLeft: 4 },
  reason: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  compare: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 6, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  cmp: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, minHeight: 44, borderRadius: 22, marginRight: 6, marginBottom: 6 },
  alts: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 },
  alt: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, height: 32, borderRadius: 16, marginRight: 6, marginBottom: 6 },
  altRoute: { fontSize: 13, fontWeight: '800', marginRight: 6, maxWidth: 140 },
  smallLink: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, marginTop: 2 },
});
