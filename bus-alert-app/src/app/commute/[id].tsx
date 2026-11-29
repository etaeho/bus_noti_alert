/**
 * v1 출퇴근 설정 링크 → v2 경로 설정으로 (v1 출퇴근 설정은 같은 id 의 Trip 으로 옮겨진다)
 */
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function CommuteRedirect() {
  const { id, label } = useLocalSearchParams<{ id: string; label?: string }>();
  const kind = label?.includes('퇴근') ? 'home' : 'work';
  return (
    <Redirect
      href={{ pathname: '/trip/[id]', params: { id: id || 'new', ...(id === 'new' || !id ? { kind, ...(label ? { label } : {}) } : {}) } }}
    />
  );
}
