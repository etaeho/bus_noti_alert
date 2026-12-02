/**
 * 공공데이터포털(data.go.kr) 서비스 키 고르기 (순수 함수, 테스트 대상)
 *  - 기기에 따로 저장한 키가 있으면 그것 (예전 버전에서 직접 입력한 키 · 덮어쓰기용)
 *  - 없으면 빌드할 때 넣은 기본 키 (app.config.js extra.dataGoKrKey ← GitHub Secrets DATA_GO_KR_API_KEY)
 * 키 값은 로그·화면에 절대 출력하지 않는다.
 */
export function resolveApiKey(saved: string | null | undefined, builtIn: unknown): string {
  const s = typeof saved === 'string' ? saved.trim() : '';
  if (s) return s;
  return typeof builtIn === 'string' ? builtIn.trim() : '';
}
