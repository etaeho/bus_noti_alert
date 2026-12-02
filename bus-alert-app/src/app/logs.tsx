/**
 * 오류 기록: 앱 오류 · 백그라운드 작업 실패 · API 실패와 활동 기록을 보고, 텍스트로 공유하거나 지운다.
 * (서비스 키 등 URL 쿼리와 key=값 형태의 값은 기록할 때 지워진다)
 */
import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Alert, FlatList, Platform, Pressable, RefreshControl, Share, StyleSheet, Text, View } from 'react-native';

import { Chip, EmptyState, Icon, useTheme } from '../components/ui';
import { entryLevel, formatLogForShare, type LogEntry } from '../core/errorLog';
import { clearLogs, getLogs } from '../services/storage';

type Filter = 'error' | 'all';

function stamp(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export default function LogsScreen() {
  const t = useTheme();
  const [items, setItems] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<Filter>('error');
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);

  const load = useCallback(async () => {
    setItems(await getLogs().catch(() => []));
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const shown = useMemo(() => (filter === 'all' ? items : items.filter((e) => entryLevel(e) === 'error')), [items, filter]);
  const errorCount = useMemo(() => items.filter((e) => entryLevel(e) === 'error').length, [items]);

  const share = async () => {
    const version = Constants.expoConfig?.version ?? '';
    const build = process.env.EXPO_PUBLIC_BUILD_INFO || '로컬 개발 빌드';
    const header = `버스 알리미 ${filter === 'all' ? '기록' : '오류 기록'} · ${version} (${build}) · ${Platform.OS} ${String(Platform.Version)}`;
    try {
      await Share.share({ message: formatLogForShare(shown, header) });
    } catch {
      // 사용자가 닫음 등
    }
  };

  const clear = () =>
    Alert.alert('기록 지우기', '모든 오류 · 활동 기록을 지울까요?', [
      { text: '취소', style: 'cancel' },
      {
        text: '지우기',
        style: 'destructive',
        onPress: async () => {
          await clearLogs();
          setItems([]);
        },
      },
    ]);

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.bar}>
        <Chip label={`오류 ${errorCount}`} selected={filter === 'error'} onPress={() => setFilter('error')} />
        <Chip label={`전체 ${items.length}`} selected={filter === 'all'} onPress={() => setFilter('all')} />
        <View style={{ flex: 1 }} />
        {shown.length > 0 ? (
          <Pressable onPress={share} hitSlop={10} style={styles.action} accessibilityRole="button">
            <Text style={{ color: t.primary, fontWeight: '700' }}>공유</Text>
          </Pressable>
        ) : null}
        {items.length > 0 ? (
          <Pressable onPress={clear} hitSlop={10} style={styles.action} accessibilityRole="button">
            <Text style={{ color: t.danger, fontWeight: '700' }}>지우기</Text>
          </Pressable>
        ) : null}
      </View>

      <FlatList
        data={shown}
        keyExtractor={(e, i) => `${e.at}-${i}`}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40, flexGrow: 1 }}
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
        renderItem={({ item, index }) => {
          const err = entryLevel(item) === 'error';
          const color = err ? t.danger : t.sub;
          const open = expanded === index;
          return (
            <Pressable
              onPress={() => setExpanded(open ? null : index)}
              style={({ pressed }) => [styles.item, { backgroundColor: t.card, opacity: pressed ? 0.7 : 1 }]}
            >
              <Icon name={err ? 'alert-circle' : 'information-circle-outline'} size={18} color={color} style={{ marginRight: 10, marginTop: 1 }} />
              <View style={{ flex: 1 }}>
                <View style={styles.itemTop}>
                  <Text style={[styles.ctx, { color }]} numberOfLines={1}>
                    {item.context ?? (err ? '오류' : '활동')}
                  </Text>
                  <Text style={{ color: t.sub, fontSize: 12 }}>{stamp(item.at)}</Text>
                </View>
                <Text style={{ color: t.text, fontSize: 14, lineHeight: 20 }} numberOfLines={open ? undefined : 3}>
                  {item.msg}
                </Text>
                {open && item.stack ? (
                  <Text style={[styles.stack, { color: t.sub }]} selectable>
                    {item.stack}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        }}
        ListEmptyComponent={
          <EmptyState
            icon="checkmark-circle-outline"
            title={filter === 'error' ? '기록된 오류가 없습니다' : '기록이 없습니다'}
            body="앱 오류 · 백그라운드 작업 실패 · 도착정보 조회 실패가 생기면 여기에 남습니다. 문제가 있을 때 '공유'로 보내 주세요."
          />
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8, gap: 8 },
  action: { marginLeft: 8 },
  item: { flexDirection: 'row', padding: 12, borderRadius: 12, marginBottom: 8 },
  itemTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 2, gap: 8 },
  ctx: { fontSize: 12, fontWeight: '700', flexShrink: 1 },
  stack: { fontSize: 11, lineHeight: 16, marginTop: 6, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
});
