/**
 * 설정 › 캘린더 연동
 *  - 카카오 톡캘린더: 상태 · 연결 / 연결 해제 / 다시 불러오기 (서비스가 돌려준 안내 문구 표시)
 *  - 휴대폰 캘린더: 권한 상태 · 허용
 *  - 다음 차로 가는 날: 앞으로 14일 동안 경로들의 키워드가 든 일정
 */
import * as Linking from 'expo-linking';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';

import { DEFAULT_CAR_KEYWORDS } from '../core/modes';
import {
  connectKakao,
  deviceCalendarStatus,
  disconnectKakao,
  getCarDayEvent,
  isKakaoBuilt,
  kakaoStatus,
  refreshCalendarCache,
  requestDeviceCalendar,
} from '../services/calendar';
import { getTrips } from '../services/trips';
import { Button, Card, Icon, ListRow, Muted, Pill, SectionTitle, useTheme } from './ui';

const PREVIEW_DAYS = 14;
const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

type KakaoState = { connected: boolean; calendarAllowed: boolean | null; message?: string };
type Upcoming = { date: Date; title: string; source: 'kakao' | 'device' };

export function CalendarCard() {
  const t = useTheme();
  const built = isKakaoBuilt();
  const [kakao, setKakao] = useState<KakaoState | null>(null);
  const [kakaoMsg, setKakaoMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState<'' | 'connect' | 'disconnect' | 'refresh' | 'device'>('');
  const [device, setDevice] = useState<{ granted: boolean; canAskAgain: boolean } | null>(null);
  const [keywords, setKeywords] = useState<string[]>(DEFAULT_CAR_KEYWORDS);
  const [upcoming, setUpcoming] = useState<Upcoming[] | null>(null);
  const seq = useRef(0);

  const loadPreview = useCallback(async () => {
    const my = ++seq.current;
    setUpcoming(null);
    let kws: string[] = [];
    try {
      for (const tr of await getTrips()) {
        for (const k of tr.carKeywords?.length ? tr.carKeywords : DEFAULT_CAR_KEYWORDS) {
          const v = k.trim();
          if (v && !kws.includes(v)) kws.push(v);
        }
      }
    } catch {
      // 경로를 못 읽으면 기본 키워드
    }
    if (!kws.length) kws = [...DEFAULT_CAR_KEYWORDS];
    const now = new Date();
    const out: Upcoming[] = [];
    for (let i = 0; i < PREVIEW_DAYS; i++) {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, 12);
      const hit = await getCarDayEvent(date, kws);
      if (hit) out.push({ date, ...hit });
    }
    if (my !== seq.current) return;
    setKeywords(kws);
    setUpcoming(out);
  }, []);

  const loadStatus = useCallback(async () => {
    const [k, d] = await Promise.all([kakaoStatus(), deviceCalendarStatus()]);
    setKakao(k);
    setDevice(d);
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadStatus();
      void loadPreview();
    }, [loadStatus, loadPreview]),
  );

  const connect = async () => {
    setBusy('connect');
    try {
      const r = await connectKakao();
      setKakaoMsg({ text: r.message, bad: !r.ok });
    } catch (e) {
      setKakaoMsg({ text: (e as Error).message, bad: true });
    } finally {
      setBusy('');
      await loadStatus();
      void loadPreview();
    }
  };

  const disconnect = () =>
    Alert.alert('카카오 연결 해제', '톡캘린더 일정을 더 이상 읽지 않습니다. 다음에 연결하면 동의 화면이 다시 나와요.', [
      { text: '취소', style: 'cancel' },
      {
        text: '연결 해제',
        style: 'destructive',
        onPress: async () => {
          setBusy('disconnect');
          try {
            await disconnectKakao();
            setKakaoMsg(null);
          } finally {
            setBusy('');
            await loadStatus();
            void loadPreview();
          }
        },
      },
    ]);

  const reload = async () => {
    setBusy('refresh');
    try {
      await refreshCalendarCache(true);
      setKakaoMsg(null);
    } catch (e) {
      setKakaoMsg({ text: (e as Error).message, bad: true });
    } finally {
      setBusy('');
      await loadStatus();
      void loadPreview();
    }
  };

  const allowDevice = async () => {
    if (device && !device.granted && !device.canAskAgain) {
      Alert.alert('설정에서 허용해 주세요', '캘린더 권한을 휴대폰 설정에서 직접 허용해야 합니다.', [
        { text: '닫기', style: 'cancel' },
        { text: '설정 열기', onPress: () => void Linking.openSettings() },
      ]);
      return;
    }
    setBusy('device');
    try {
      setDevice(await requestDeviceCalendar());
    } finally {
      setBusy('');
      void loadPreview();
    }
  };

  const kakaoLine = !built
    ? '이 빌드에는 카카오 연동이 없습니다'
    : !kakao
      ? '확인 중…'
      : !kakao.connected
        ? '연결 안 됨'
        : kakao.calendarAllowed === true
          ? '연결됨 · 톡캘린더 일정을 읽고 있어요'
          : kakao.calendarAllowed === false
            ? '연결됨 · 톡캘린더 권한이 없어요'
            : '연결됨 · 톡캘린더 확인 전';
  const kakaoBadge = !built ? (
    <Pill text="없음" />
  ) : kakao?.connected && kakao.calendarAllowed !== false ? (
    <Pill text="연결됨" tone="success" icon="checkmark" />
  ) : kakao?.connected ? (
    <Pill text="권한 필요" tone="danger" />
  ) : (
    <Pill text="연결 안 됨" />
  );
  // 서비스가 저장해 둔 안내 (동의 누락 · 비즈 앱 필요 등) — 방금 받은 안내가 있으면 그것을 우선
  const notice = kakaoMsg ?? (built && kakao?.message ? { text: kakao.message, bad: true } : null);

  return (
    <>
      <SectionTitle>캘린더 연동</SectionTitle>
      <Card>
        <ListRow icon="chatbubble-ellipses-outline" iconColor="#C9A800" title="카카오 톡캘린더" subtitle={kakaoLine} right={kakaoBadge} last={!built} />
        {built ? (
          <>
            {notice ? (
              <Text style={[styles.notice, { color: notice.bad ? t.danger : t.sub }]}>{notice.text}</Text>
            ) : null}
            <View style={styles.btnRow}>
              {kakao?.connected ? (
                <>
                  <Button
                    title={busy === 'refresh' ? '불러오는 중…' : '다시 불러오기'}
                    icon="refresh"
                    small
                    variant="secondary"
                    onPress={() => void reload()}
                    disabled={!!busy}
                    style={styles.flex}
                  />
                  <Button title="연결 해제" small variant="ghost" onPress={disconnect} disabled={!!busy} style={[styles.flex, { marginLeft: 8 }]} />
                </>
              ) : (
                <Button
                  title={busy === 'connect' ? '연결 중…' : '카카오로 연결'}
                  icon="link-outline"
                  small
                  variant="secondary"
                  onPress={() => void connect()}
                  disabled={!!busy}
                  style={styles.flex}
                />
              )}
            </View>
            <View style={[styles.divider, { backgroundColor: t.border }]} />
          </>
        ) : null}

        <ListRow
          icon="calendar-outline"
          title="휴대폰 캘린더"
          subtitle={
            !device
              ? '확인 중…'
              : device.granted
                ? '허용됨 · 휴대폰에 있는 캘린더 일정을 읽어요'
                : '구글 · 삼성 캘린더 등 휴대폰에 동기화된 일정을 읽으려면 허용해 주세요'
          }
          right={
            device?.granted ? (
              <Pill text="허용됨" tone="success" icon="checkmark" />
            ) : (
              <Button title={busy === 'device' ? '…' : '허용'} small onPress={() => void allowDevice()} disabled={!!busy || !device} style={{ minHeight: 44, minWidth: 64 }} />
            )
          }
          last
        />
      </Card>

      <SectionTitle>다음 차로 가는 날</SectionTitle>
      <Card style={{ paddingVertical: 8 }}>
        <Muted style={{ marginTop: 4, marginBottom: 4 }}>
          앞으로 {PREVIEW_DAYS}일 동안 일정 제목에 {keywords.map((k) => `'${k}'`).join(', ')}이(가) 들어간 날
        </Muted>
        {upcoming === null ? (
          <ActivityIndicator style={{ alignSelf: 'flex-start', marginVertical: 10 }} />
        ) : upcoming.length === 0 ? (
          <Muted style={{ marginVertical: 6 }}>
            {(device?.granted || (kakao?.connected && kakao.calendarAllowed !== false))
              ? '찾은 일정이 없습니다.'
              : '연결된 캘린더가 없습니다. 위에서 카카오 톡캘린더나 휴대폰 캘린더를 연결해 주세요.'}
          </Muted>
        ) : (
          upcoming.map((u, i) => (
            <View key={`${u.date.getTime()}-${i}`} style={[styles.dayRow, i < upcoming.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: t.border }]}>
              <View style={[styles.dateBox, { backgroundColor: t.primarySoft }]}>
                <Text style={{ color: t.primary, fontSize: 11, fontWeight: '700' }}>{DAY_NAMES[u.date.getDay()]}</Text>
                <Text style={{ color: t.primary, fontSize: 15, fontWeight: '800', fontVariant: ['tabular-nums'] }}>
                  {u.date.getMonth() + 1}/{u.date.getDate()}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: t.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                  {u.title}
                </Text>
                <Text style={{ color: t.sub, fontSize: 12.5, marginTop: 1 }}>{u.source === 'kakao' ? '카카오 톡캘린더' : '휴대폰 캘린더'}</Text>
              </View>
              <Icon name="car-outline" size={18} color={t.sub} />
            </View>
          ))
        )}
      </Card>
    </>
  );
}

const styles = StyleSheet.create({
  notice: { fontSize: 13, lineHeight: 18, marginTop: 8 },
  btnRow: { flexDirection: 'row', marginTop: 10 },
  flex: { flex: 1, minHeight: 44 },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 12 },
  dayRow: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingVertical: 8 },
  dateBox: { width: 48, height: 44, borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
});
