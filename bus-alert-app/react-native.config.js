// KAKAO_NATIVE_APP_KEY 없이 빌드할 때는 카카오 로그인 네이티브 모듈을 링크하지 않는다.
// (링크되면 모듈 초기화 때 kakao_app_key 문자열 리소스가 없어 오류가 난다 — app.config.js 와 같은 조건)
const kakaoKey = (process.env.KAKAO_NATIVE_APP_KEY || '').trim();

module.exports = {
  dependencies: kakaoKey
    ? {}
    : { '@react-native-seoul/kakao-login': { platforms: { android: null, ios: null } } },
};
