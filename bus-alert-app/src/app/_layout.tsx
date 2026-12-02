import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { useTheme } from '../components/ui';
import { useMonitorRuntime } from '../services/runtime';

export default function RootLayout() {
  useMonitorRuntime();
  const t = useTheme();
  return (
    <>
      <StatusBar style="auto" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: t.bg },
          headerTintColor: t.text,
          headerTitleStyle: { fontWeight: '700', fontSize: 17 },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: t.bg },
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="stop-picker" options={{ title: '정류장 선택' }} />
        <Stack.Screen name="stop/view" options={{ title: '정류장' }} />
        <Stack.Screen name="ride" options={{ title: '하차 알림' }} />
        <Stack.Screen name="history" options={{ title: '받은 알림' }} />
        <Stack.Screen name="logs" options={{ title: '오류 기록' }} />
        <Stack.Screen name="accuracy" options={{ title: '정확도' }} />
        <Stack.Screen name="setup" options={{ title: '출퇴근 설정' }} />
        <Stack.Screen name="trip/[id]" options={{ title: '경로 설정' }} />
        <Stack.Screen name="commute/[id]" options={{ title: '경로 설정' }} />
      </Stack>
    </>
  );
}
