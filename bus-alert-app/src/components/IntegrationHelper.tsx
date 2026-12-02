/**
 * 설정 › 연동 도우미 — 사용자가 직접 해야 하는 연동(로그인·약관 동의·키 발급)을 체크리스트로.
 * 각 항목: 상태(✓ 완료 / 할 일 / 확인 중) + 한 번에 누르는 버튼 (로그인 페이지 열기 · 붙여넣기 · 자동 확인).
 * 확인에 성공하면 기능은 저절로 켜진다 (TMAP 키 → 차 시간, 특일정보 → 공휴일, 카카오 → 당직일).
 * 키 값은 화면·로그에 출력하지 않는다.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';

import { connectKakao, disconnectKakao, isKakaoBuilt, kakaoStatus, refreshCalendarCache } from '../services/calendar';
import { checkHolidayApi, getHolidayApiStatus, upcomingHolidays } from '../services/holidays';
import { checkBusRouteApi, getBusRouteApiStatus } from '../services/integrations';
import { deleteTmapKey, testCurrentTmapKey, tmapKeySource, verifyAndSaveTmapKey } from '../services/tmap';
import { Button, Card, Field, Icon, Pill, SectionTitle, useTheme, type IconName } from './ui';

const search = (kw: string) => `https://www.data.go.kr/tcs/dss/selectDataSetList.do?keyword=${encodeURIComponent(kw)}`;
const URLS = {
  kakaoConsole: 'https://developers.kakao.com/console/app',
  tmap: 'https://openapi.sk.com/',
  holiday: search('한국천문연구원 특일 정보'),
  subway: search('대전교통공사 소요시간'),
  busRoute: search('TAGO 버스노선정보'),
  busLocation: search('TAGO 버스위치정보'),
  dataGoKrMine: 'https://www.data.go.kr/iim/api/selectAPIAcountView.do',
};
const SUBWAY_REQUESTED_KEY = 'busalert:subwayApiRequested:v1';

type Status = 'done' | 'todo' | 'checking';
type Kakao = { connected: boolean; calendarAllowed: boolean | null; message?: string };
type Check = { ok: boolean; message: string };

/** 빌드 키 시험은 앱 실행마다 한 번만 */
let buildKeyTested: Check | null = null;

function open(url: string) {
  void Linking.openURL(url).catch(() => Alert.alert('열 수 없어요', url));
}

export function IntegrationHelper() {
  const t = useTheme();
  const kakaoBuilt = isKakaoBuilt();
  const [kakao, setKakao] = useState<Kakao | null>(null);
  const [kakaoMsg, setKakaoMsg] = useState<string>('');
  const [tmapSource, setTmapSource] = useState<'user' | 'build' | 'none' | null>(null);
  const [tmapCheck, setTmapCheck] = useState<Check | null>(null);
  const [tmapInput, setTmapInput] = useState('');
  const [holiday, setHoliday] = useState<Check | null>(null);
  const [holidayNext, setHolidayNext] = useState<string[]>([]);
  const [bus, setBus] = useState<Check | null>(null);
  const [subwayRequested, setSubwayRequested] = useState(false);
  const [busy, setBusy] = useState<'' | 'kakao' | 'tmap' | 'holiday' | 'bus'>('');
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    const [k, src, hs, bs, sr] = await Promise.all([
      kakaoStatus().catch(() => null),
      tmapKeySource().catch(() => 'none' as const),
      getHolidayApiStatus(),
      getBusRouteApiStatus(),
      AsyncStorage.getItem(SUBWAY_REQUESTED_KEY).catch(() => null),
    ]);
    if (my !== seq.current) return;
    setKakao(k);
    setTmapSource(src);
    setHoliday(hs ? { ok: hs.ok, message: hs.message } : null);
    setBus(bs ? { ok: bs.ok, message: bs.message } : null);
    setSubwayRequested(sr === '1');

    // 자동 확인 (각각 하루 1번 캐시) — 기다리지 않고 결과가 오면 갱신
    void checkHolidayApi(false).then(async (s) => {
      if (my !== seq.current) return;
      setHoliday({ ok: s.ok, message: s.message });
      if (s.ok) setHolidayNext(await upcomingHolidays(2).catch(() => []));
    });
    void checkBusRouteApi(false).then((s) => my === seq.current && setBus({ ok: s.ok, message: s.message }));
    if (src === 'build') {
      if (!buildKeyTested) buildKeyTested = await testCurrentTmapKey();
      if (my === seq.current) setTmapCheck(buildKeyTested);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // ── 카카오 ──
  const kakaoLogin = async () => {
    setBusy('kakao');
    try {
      const r = await connectKakao();
      setKakaoMsg(r.message);
    } finally {
      setBusy('');
      setKakao(await kakaoStatus());
    }
  };
  /** 다시 확인: 일정을 다시 읽어 보고, 그래도 권한이 없으면 연결을 끊고 다시 로그인 (새 동의항목이 동의 화면에 나오도록) */
  const kakaoRecheck = async () => {
    setBusy('kakao');
    try {
      await refreshCalendarCache(true);
      let s = await kakaoStatus();
      if (s.connected && s.calendarAllowed === true) {
        setKakaoMsg('톡캘린더를 읽을 수 있어요');
      } else {
        await disconnectKakao();
        const r = await connectKakao();
        setKakaoMsg(r.message);
        s = await kakaoStatus();
      }
      setKakao(s);
    } finally {
      setBusy('');
    }
  };
  const kakaoState: Status = !kakaoBuilt ? 'todo' : !kakao ? 'checking' : kakao.connected && kakao.calendarAllowed === true ? 'done' : 'todo';
  const kakaoNeedsConsole = kakaoBuilt && !!kakao?.connected && kakao.calendarAllowed !== true;

  // ── TMAP ──
  const paste = async () => {
    try {
      const v = (await Clipboard.getStringAsync()).trim();
      if (!v) Alert.alert('클립보드가 비어 있어요', 'TMAP 페이지에서 App Key 를 복사한 뒤 다시 눌러 주세요.');
      else setTmapInput(v);
    } catch {
      Alert.alert('붙여넣기 실패', '입력란을 길게 눌러 붙여 넣어 주세요.');
    }
  };
  const tmapVerify = async () => {
    setBusy('tmap');
    try {
      const r = await verifyAndSaveTmapKey(tmapInput);
      setTmapCheck(r);
      if (r.ok) {
        setTmapInput('');
        setTmapSource('user');
      }
    } finally {
      setBusy('');
    }
  };
  const tmapDelete = () =>
    Alert.alert('TMAP 키 삭제', '이 기기에 저장한 키를 지웁니다. 차 이동 시간은 다시 추정으로 계산해요.', [
      { text: '취소', style: 'cancel' },
      {
        text: '삭제',
        style: 'destructive',
        onPress: async () => {
          await deleteTmapKey();
          setTmapCheck(null);
          buildKeyTested = null;
          void load();
        },
      },
    ]);
  const tmapState: Status =
    tmapSource === null ? 'checking' : tmapSource === 'user' ? 'done' : tmapSource === 'build' ? (tmapCheck ? (tmapCheck.ok ? 'done' : 'todo') : 'checking') : 'todo';

  // ── 공휴일 ──
  const holidayRecheck = async () => {
    setBusy('holiday');
    try {
      const s = await checkHolidayApi(true);
      setHoliday({ ok: s.ok, message: s.message });
      if (s.ok) setHolidayNext(await upcomingHolidays(2).catch(() => []));
    } finally {
      setBusy('');
    }
  };
  const holidayState: Status = !holiday ? 'checking' : holiday.ok ? 'done' : 'todo';

  // ── 버스 ──
  const busRecheck = async () => {
    setBusy('bus');
    try {
      const s = await checkBusRouteApi(true);
      setBus({ ok: s.ok, message: s.message });
    } finally {
      setBusy('');
    }
  };
  const busState: Status = !bus ? 'checking' : bus.ok ? 'done' : 'todo';

  const toggleSubway = async () => {
    const next = !subwayRequested;
    setSubwayRequested(next);
    await AsyncStorage.setItem(SUBWAY_REQUESTED_KEY, next ? '1' : '0').catch(() => {});
  };

  const doneCount = [kakaoState, tmapState, holidayState, busState].filter((s) => s === 'done').length;

  return (
    <>
      <SectionTitle right={<Pill text={`${doneCount}/4 완료`} tone={doneCount === 4 ? 'success' : 'primary'} />}>연동 도우미</SectionTitle>
      <Card>
        {/* 카카오 톡캘린더 */}
        <Item icon="chatbubble-ellipses-outline" iconColor="#C9A800" title="카카오 톡캘린더 (당직일)" status={kakaoState}>
          {!kakaoBuilt ? (
            <Note>이 빌드에는 카카오 연동이 없어요. GitHub Secret KAKAO_NATIVE_APP_KEY 를 넣고 새로 빌드하면 켜집니다. 그동안은 아래 휴대폰 캘린더를 쓰세요.</Note>
          ) : kakaoState === 'done' ? (
            <Note>연결됨 · 톡캘린더에서 당직일을 읽고 있어요</Note>
          ) : (
            <>
              {kakaoMsg || kakao?.message ? <Note bad>{kakaoMsg || kakao?.message}</Note> : null}
              {kakaoNeedsConsole ? (
                <>
                  <Step n={1}>카카오 디벨로퍼스 › 내 앱 › 동의항목 › "톡캘린더" 설정</Step>
                  <Step n={2}>권한이 없다고 나오면 앱 설정 › 비즈니스 › 개인 개발자 비즈 앱 전환</Step>
                </>
              ) : null}
              <Row>
                {!kakao?.connected ? (
                  <Button title={busy === 'kakao' ? '로그인 중…' : '카카오로 로그인'} icon="log-in-outline" small onPress={() => void kakaoLogin()} disabled={!!busy} style={styles.flex} />
                ) : (
                  <Button title="카카오 디벨로퍼스 열기" icon="open-outline" small variant="secondary" onPress={() => open(URLS.kakaoConsole)} style={styles.flex} />
                )}
                {kakao?.connected ? (
                  <Button title={busy === 'kakao' ? '확인 중…' : '다시 확인'} icon="refresh" small onPress={() => void kakaoRecheck()} disabled={!!busy} style={[styles.flex, styles.gap]} />
                ) : null}
              </Row>
            </>
          )}
        </Item>

        {/* TMAP */}
        <Item icon="car-outline" title="TMAP (차 실시간 교통)" status={tmapState}>
          {tmapState === 'done' ? (
            <>
              <Note>
                {tmapSource === 'user' ? '연결됨 · 직접 넣은 키' : '연결됨 · 앱에 들어 있는 키'}
                {tmapCheck?.ok ? ` · ${tmapCheck.message.replace(/^연결됨 · /, '')}` : ''}
              </Note>
              {tmapSource === 'user' ? (
                <Row>
                  <Button title="삭제" icon="trash-outline" small variant="ghost" onPress={tmapDelete} style={styles.flex} />
                </Row>
              ) : null}
            </>
          ) : tmapState === 'checking' ? (
            <Note>키를 확인하고 있어요…</Note>
          ) : (
            <>
              {tmapSource === 'build' && tmapCheck && !tmapCheck.ok ? <Note bad>앱에 들어 있는 키가 동작하지 않아요: {tmapCheck.message}</Note> : null}
              <Step n={1}>아래 버튼으로 열고 가입·로그인</Step>
              <Step n={2}>My Project › 프로젝트 생성 › TMAP "자동차 경로안내" 사용</Step>
              <Step n={3}>프로젝트의 App Key 복사 → 여기로 돌아와 붙여넣기 · 확인</Step>
              <Row>
                <Button title="TMAP 키 발급 페이지 열기" icon="open-outline" small variant="secondary" onPress={() => open(URLS.tmap)} style={styles.flex} />
              </Row>
              <Row>
                <Field
                  value={tmapInput}
                  onChangeText={setTmapInput}
                  placeholder="App Key"
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  style={styles.input}
                />
                <Button title="붙여넣기" icon="clipboard-outline" small variant="secondary" onPress={() => void paste()} style={styles.gap} />
              </Row>
              {tmapCheck && !tmapCheck.ok && tmapSource !== 'build' ? <Note bad>{tmapCheck.message}</Note> : null}
              <Row>
                <Button
                  title={busy === 'tmap' ? '경로 시험 중…' : '확인'}
                  icon="checkmark"
                  small
                  onPress={() => void tmapVerify()}
                  disabled={!!busy || !tmapInput.trim()}
                  style={styles.flex}
                />
              </Row>
            </>
          )}
        </Item>

        {/* 공휴일 */}
        <Item icon="flag-outline" iconColor={t.danger} title="공휴일 (특일정보)" status={holidayState}>
          {holidayState === 'done' ? (
            <Note>
              승인됨 · 공휴일엔 평일 경로 알림을 쉬고 지하철은 휴일 시간표로 계산해요
              {holidayNext.length ? `\n다음 공휴일: ${holidayNext.map((d) => d.slice(5).replace('-', '/')).join(', ')}` : ''}
            </Note>
          ) : (
            <>
              {holiday?.message ? <Note bad={holidayState === 'todo'}>{holiday.message}</Note> : <Note>확인 중…</Note>}
              <Step n={1}>data.go.kr 로그인 › "한국천문연구원_특일 정보" › 활용신청 (보통 1시간 안에 승인)</Step>
              <Step n={2}>승인되면 "승인 확인" — 앱이 하루 한 번 자동으로도 확인해요</Step>
              <Row>
                <Button title="활용신청 페이지 열기" icon="open-outline" small variant="secondary" onPress={() => open(URLS.holiday)} style={styles.flex} />
                <Button
                  title={busy === 'holiday' ? '확인 중…' : '승인 확인'}
                  icon="refresh"
                  small
                  onPress={() => void holidayRecheck()}
                  disabled={!!busy}
                  style={[styles.flex, styles.gap]}
                />
              </Row>
            </>
          )}
        </Item>

        {/* 버스 노선·위치 */}
        <Item icon="bus-outline" title="버스 노선·위치 정보" status={busState}>
          {busState === 'done' ? (
            <Note>{bus?.message}</Note>
          ) : (
            <>
              {bus?.message ? <Note bad={busState === 'todo'}>{bus.message}</Note> : <Note>확인 중…</Note>}
              {busState === 'todo' ? (
                <>
                  <Step n={1}>data.go.kr 로그인 › "TAGO 버스노선정보" · "TAGO 버스위치정보" 활용신청</Step>
                  <Row>
                    <Button title="노선정보 신청" icon="open-outline" small variant="secondary" onPress={() => open(URLS.busRoute)} style={styles.flex} />
                    <Button title="위치정보 신청" icon="open-outline" small variant="secondary" onPress={() => open(URLS.busLocation)} style={[styles.flex, styles.gap]} />
                  </Row>
                  <Row>
                    <Button title={busy === 'bus' ? '확인 중…' : '다시 확인'} icon="refresh" small onPress={() => void busRecheck()} disabled={!!busy} style={styles.flex} />
                  </Row>
                </>
              ) : null}
            </>
          )}
        </Item>

        {/* 지하철 소요시간 — 자동 확인 없음 */}
        <Item icon="subway-outline" title="지하철 소요시간 (대전교통공사)" status={subwayRequested ? 'requested' : 'manual'} last>
          <Note>선택 · 지하철 역 사이 실제 소요시간. 승인되면 알려 주세요 (앱 업데이트로 연결해요).</Note>
          <Row>
            <Button title="활용신청 페이지 열기" icon="open-outline" small variant="secondary" onPress={() => open(URLS.subway)} style={styles.flex} />
            <Button
              title={subwayRequested ? '신청함 ✓' : '신청했어요'}
              small
              variant={subwayRequested ? 'ghost' : 'secondary'}
              onPress={() => void toggleSubway()}
              style={[styles.flex, styles.gap]}
            />
          </Row>
          <Row>
            <Button title="data.go.kr 신청 현황 보기" icon="list-outline" small variant="ghost" onPress={() => open(URLS.dataGoKrMine)} style={styles.flex} />
          </Row>
        </Item>

        <Text style={[styles.footer, { color: t.sub, borderColor: t.border }]}>
          로그인·약관 동의는 직접 해 주셔야 해요. 나머지는 앱이 자동으로 확인하고 켭니다.
        </Text>
      </Card>
    </>
  );
}

// ── 작은 구성 요소 ──

function Item({
  icon,
  iconColor,
  title,
  status,
  children,
  last,
}: {
  icon: IconName;
  iconColor?: string;
  title: string;
  status: Status | 'manual' | 'requested';
  children: ReactNode;
  last?: boolean;
}) {
  const t = useTheme();
  const color = iconColor ?? t.primary;
  const badge =
    status === 'done' ? (
      <Pill text="완료" tone="success" icon="checkmark" />
    ) : status === 'checking' ? (
      <View style={styles.checking}>
        <ActivityIndicator size="small" />
        <Text style={{ color: t.sub, fontSize: 12, marginLeft: 4 }}>확인 중</Text>
      </View>
    ) : status === 'requested' ? (
      <Pill text="승인 대기" tone="primary" />
    ) : status === 'manual' ? (
      <Pill text="선택" />
    ) : (
      <Pill text="할 일" tone="warning" />
    );
  return (
    <View style={[styles.item, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: t.border }]}>
      <View style={styles.itemHead}>
        <View style={[styles.iconCircle, { backgroundColor: color + '1F' }]}>
          <Icon name={icon} size={18} color={color} />
        </View>
        <Text style={[styles.itemTitle, { color: t.text }]}>{title}</Text>
        {badge}
      </View>
      <View style={styles.itemBody}>{children}</View>
    </View>
  );
}

function Note({ children, bad }: { children: ReactNode; bad?: boolean }) {
  const t = useTheme();
  return <Text style={[styles.note, { color: bad ? t.danger : t.sub }]}>{children}</Text>;
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  const t = useTheme();
  return (
    <View style={styles.step}>
      <View style={[styles.stepNo, { backgroundColor: t.primarySoft }]}>
        <Text style={{ color: t.primary, fontSize: 11, fontWeight: '800' }}>{n}</Text>
      </View>
      <Text style={[styles.stepText, { color: t.text }]}>{children}</Text>
    </View>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <View style={styles.row}>{children}</View>;
}

const styles = StyleSheet.create({
  item: { paddingVertical: 12 },
  itemHead: { flexDirection: 'row', alignItems: 'center' },
  iconCircle: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', marginRight: 10 },
  itemTitle: { flex: 1, fontSize: 15.5, fontWeight: '700' },
  itemBody: { marginLeft: 42 },
  checking: { flexDirection: 'row', alignItems: 'center' },
  note: { fontSize: 13, lineHeight: 18, marginTop: 6 },
  step: { flexDirection: 'row', alignItems: 'flex-start', marginTop: 6 },
  stepNo: { width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', marginRight: 8, marginTop: 1 },
  stepText: { flex: 1, fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  flex: { flex: 1, minHeight: 44 },
  gap: { marginLeft: 8, minHeight: 44 },
  input: { flex: 1, minHeight: 44 },
  footer: { fontSize: 12.5, lineHeight: 18, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
});
