/**
 * 설정 탭: 연동 도우미 · 권한 · 캘린더 연동 · 앱 정보 (사용자가 직접 쓰는 것만)
 */
import Constants from 'expo-constants';
import * as Linking from 'expo-linking';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Platform, ScrollView, StyleSheet, View } from 'react-native';

import { CalendarCard } from '../../components/CalendarCard';
import { HeroHeader } from '../../components/HeroHeader';
import { IntegrationHelper } from '../../components/IntegrationHelper';
import { Card, ListRow, Muted, Pill, SectionTitle, ToggleRow, useTheme } from '../../components/ui';
import { requestLocationPermissions } from '../../services/background';
import { ensureNotificationPermission } from '../../services/notify';
import { applyMonitoringChanges, useMonitoringStatus } from '../../services/runtime';
import { syncServiceArms } from '../../services/serviceArm';
import { getServiceStyle, setServiceStyle, type ServiceStyle } from '../../services/storage';

const APK_URL = 'https://github.com/etaeho/bus_noti_alert/releases/download/app-dev/bus-alert.apk';

export default function SettingsScreen() {
  const t = useTheme();
  const status = useMonitoringStatus();
  const [perm, setPerm] = useState({ notifications: false, foreground: false, background: false });
  const [style, setStyle] = useState<ServiceStyle>('always');

  const load = useCallback(async () => {
    const [np, fp, bp] = await Promise.all([
      Notifications.getPermissionsAsync().catch(() => null),
      Location.getForegroundPermissionsAsync().catch(() => null),
      Location.getBackgroundPermissionsAsync().catch(() => null),
    ]);
    setPerm({ notifications: !!np?.granted, foreground: !!fp?.granted, background: !!bp?.granted });
    setStyle(await getServiceStyle());
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const askNotifications = async () => {
    const ok = await ensureNotificationPermission();
    if (!ok) openSettingsPrompt('알림');
    await load();
  };

  const askLocation = async () => {
    const r = await requestLocationPermissions();
    await applyMonitoringChanges();
    if (!r.background) openSettingsPrompt('위치 "항상 허용"');
    await load();
  };

  const openSettingsPrompt = (what: string) =>
    Alert.alert('설정에서 허용해 주세요', `${what} 권한을 휴대폰 설정에서 직접 허용해야 합니다.`, [
      { text: '닫기', style: 'cancel' },
      { text: '설정 열기', onPress: () => void Linking.openSettings() },
    ]);

  const permBadge = (ok: boolean) => (ok ? <Pill text="허용됨" tone="success" icon="checkmark" /> : <Pill text="필요" tone="warning" />);
  const version = Constants.expoConfig?.version ?? '';
  const build = process.env.EXPO_PUBLIC_BUILD_INFO || '로컬 개발 빌드';

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <HeroHeader title="설정" />
      <View style={{ padding: 16 }}>
        <IntegrationHelper />

        <SectionTitle>권한</SectionTitle>
        <Card>
          <ListRow
            icon="notifications"
            title="알림"
            subtitle="출발 알림 · 하차 알림 표시"
            right={permBadge(perm.notifications)}
            onPress={perm.notifications ? undefined : askNotifications}
          />
          <ListRow
            icon="location"
            title='위치 "항상 허용"'
            subtitle="앱을 닫아도 출발할 때 · 내릴 때를 알려 드리려면 필요해요 (위치는 저장하지 않아요)"
            right={permBadge(perm.background)}
            onPress={perm.background ? undefined : askLocation}
            last={Platform.OS !== 'android'}
          />
          {Platform.OS === 'android' ? (
            <ListRow
              icon="battery-charging"
              iconColor={t.warning}
              title="배터리 최적화 제외 (권장)"
              subtitle="삼성·샤오미 등은 휴대폰 설정 › 앱 › 버스 알리미 › 배터리 › 제한 없음"
              onPress={() => void Linking.openSettings()}
              last
            />
          ) : null}
          {status.notice ? <Muted style={{ marginTop: 6 }}>{status.notice}</Muted> : null}
        </Card>

        <SectionTitle>출발 알림 방식</SectionTitle>
        <Card>
          <ToggleRow
            label="출발 알림 확실히 받기"
            hint={
              style === 'always'
                ? '켜짐: "출퇴근 안내 중" 알림이 계속 떠 있지만, 출발 알림이 제때 옵니다 (권장)'
                : '꺼짐: 출퇴근 시간 15분 전에 "안내를 켤까요?" 알림을 눌러야 출발 알림이 정확합니다'
            }
            value={style === 'always'}
            onChange={async (v) => {
              const next = v ? 'always' : 'window';
              setStyle(next);
              await setServiceStyle(next);
              await applyMonitoringChanges().catch(() => {});
              await syncServiceArms().catch(() => 0);
            }}
          />
        </Card>

        <CalendarCard />

        <SectionTitle>앱 정보</SectionTitle>
        <Card>
          <ListRow icon="information-circle" title="설치된 버전" subtitle={version ? `${version} · ${build}` : build} />
          <ListRow icon="bug-outline" title="오류 기록" subtitle="앱 오류 · 백그라운드 실패 기록 보기 · 공유" onPress={() => router.push('/logs')} />
          <ListRow
            icon="download"
            title="최신 버전 받기"
            subtitle="새 APK를 받아 덮어 설치하면 설정이 유지됩니다"
            onPress={() => void Linking.openURL(APK_URL)}
            last
          />
        </Card>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { paddingBottom: 60 },
});
