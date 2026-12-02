/**
 * 치명적인 JS 오류가 나도 앱이 바로 꺼지지 않고 오류 내용을 보여 준다.
 * (폰에서 테스트하면서 캡처해 전달하기 쉽도록) 앱 진입점에서 가장 먼저 import 한다.
 * 모든 전역 JS 오류 · 처리되지 않은 Promise 거부는 오류 기록(설정 › 오류 기록)에도 남긴다.
 * storage 는 늦게 불러온다 (이 파일이 다른 모듈보다 먼저 설치돼야 그 모듈들의 초기화 오류도 잡힘).
 */
import { Alert } from 'react-native';

type Handler = (error: unknown, isFatal?: boolean) => void;
interface ErrorUtilsLike {
  getGlobalHandler(): Handler;
  setGlobalHandler(h: Handler): void;
}

const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;

function record(context: string, error: unknown): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logError } = require('./storage') as typeof import('./storage');
    void logError(context, error);
  } catch {
    // 기록 못 해도 무시
  }
}

if (errorUtils) {
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    const err = error as { message?: string; stack?: string } | undefined;
    // 에뮬레이터 실행 검사가 이 표식을 찾아 실패로 판정한다
    console.error('BUSALERT_FATAL', isFatal ? 'fatal' : 'non-fatal', err?.message, err?.stack);
    record(isFatal ? '치명적 오류' : '전역 오류', error);
    if (!isFatal) {
      previous(error, isFatal);
      return;
    }
    try {
      Alert.alert(
        '앱 오류가 발생했습니다',
        `${err?.message ?? String(error)}\n\n${(err?.stack ?? '').split('\n').slice(0, 6).join('\n')}\n\n이 화면을 캡처해서 알려 주세요.`,
      );
    } catch {
      previous(error, isFatal);
    }
  });
}

// 처리되지 않은 Promise 거부 (Hermes). 릴리스 빌드에서는 RN 이 추적을 켜지 않으므로 여기서 켠다.
// 개발 빌드에서는 RN 의 LogBox 경고 설정을 덮어쓰지 않도록 건드리지 않는다.
interface HermesLike {
  enablePromiseRejectionTracker?: (opts: {
    allRejections: boolean;
    onUnhandled: (id: number, rejection: unknown) => void;
    onHandled?: (id: number) => void;
  }) => void;
}
const hermes = (globalThis as { HermesInternal?: HermesLike }).HermesInternal;
if (!__DEV__ && hermes?.enablePromiseRejectionTracker) {
  try {
    hermes.enablePromiseRejectionTracker({
      allRejections: true,
      onUnhandled: (_id, rejection) => record('처리되지 않은 Promise', rejection),
      onHandled: () => {},
    });
  } catch {
    // 지원하지 않는 런타임
  }
}
