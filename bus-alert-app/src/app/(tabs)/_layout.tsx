import { StyleSheet } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { useEffect } from 'react';

import { useTheme, type IconName } from '../../components/ui';
import { getHistory, getHistorySeenAt } from '../../services/storage';
import { useUnseenCount } from '../../services/useUnseenCount';

/** 앱 실행 시 안 읽은 알림이 있으면 받은 알림 화면부터 보여 준다 (실행당 1회) */
let launchRouted = false;
function useOpenHistoryOnLaunch(): void {
  useEffect(() => {
    if (!launchRouted) {
      launchRouted = true;
      void (async () => {
        const [list, seen] = await Promise.all([getHistory(), getHistorySeenAt()]);
        if (list.some((e) => e.at > seen)) router.navigate('/history');
      })();
    }
    // 알림을 눌러 앱을 열면 기록 탭으로
    // (출퇴근 안내 켜기 예약 알림은 앱만 열면 됨 → 그대로 홈)
    const sub = Notifications.addNotificationResponseReceivedListener((r) => {
      if ((r.notification.request.content.data as { svcArm?: unknown } | undefined)?.svcArm) return;
      router.navigate('/history');
    });
    return () => sub.remove();
  }, []);
}

const icon =
  (on: IconName, off: IconName) =>
  ({ color, size, focused }: { color: unknown; size: number; focused: boolean }) => (
    <Ionicons name={focused ? on : off} color={String(color)} size={size} />
  );

export default function TabsLayout() {
  const t = useTheme();
  const unseen = useUnseenCount();
  useOpenHistoryOnLaunch();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: t.primary,
        tabBarInactiveTintColor: t.sub,
        tabBarStyle: { backgroundColor: t.card, borderTopColor: t.border, borderTopWidth: StyleSheet.hairlineWidth, elevation: 0, height: 62, paddingTop: 6, paddingBottom: 8 },
        tabBarLabelStyle: { fontSize: 10.5, fontWeight: '600' },
        sceneStyle: { backgroundColor: t.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: '홈', tabBarIcon: icon('home', 'home-outline') }} />
      <Tabs.Screen
        name="alarms"
        options={{
          title: '알림',
          tabBarBadge: unseen > 0 ? (unseen > 99 ? '99+' : unseen) : undefined,
          tabBarIcon: icon('notifications', 'notifications-outline'),
        }}
      />
      <Tabs.Screen name="settings" options={{ title: '설정', tabBarIcon: icon('settings', 'settings-outline') }} />
    </Tabs>
  );
}
