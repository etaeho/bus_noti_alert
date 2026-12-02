// app.json 을 기본으로, 빌드 시 환경변수로 받은 키를 주입한다. (키 값은 로그에 찍지 않는다)
//   GitHub Actions: 저장소 Secrets 의 GOOGLE_MAPS_API_KEY, KAKAO_NATIVE_APP_KEY, DATA_GO_KR_API_KEY, TMAP_APP_KEY
// - TMAP_APP_KEY: TMAP(SK open API) 앱 키 → extra.tmapKey (차 이동 시간 실시간 교통). 앱 설정 › 연동 도우미에서 넣은 키가 우선
// - DATA_GO_KR_API_KEY: 공공데이터포털 서비스 키 → extra.dataGoKrKey (앱이 기본 키로 사용, 사용자는 입력하지 않음)
// - GOOGLE_MAPS_API_KEY 가 없으면 키가 필요 없는 기본 지도(OpenStreetMap/CARTO)를 사용한다.
// - KAKAO_NATIVE_APP_KEY 가 없으면 카카오 로그인(톡캘린더)을 빼고 빌드한다 (휴대폰 캘린더만).
//   네이티브 모듈 링크 여부는 react-native.config.js 가 같은 환경변수로 정한다.
const KAKAO_MAVEN = 'https://devrepo.kakao.com/nexus/content/groups/public/';

module.exports = ({ config }) => {
  const mapsKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  const kakaoKey = (process.env.KAKAO_NATIVE_APP_KEY || '').trim();
  const dataGoKrKey = (process.env.DATA_GO_KR_API_KEY || '').trim();
  const tmapKey = (process.env.TMAP_APP_KEY || '').trim();
  let plugins = [...(config.plugins || [])];
  if (mapsKey) plugins.push(['react-native-maps', { androidGoogleMapsApiKey: mapsKey }]);
  if (kakaoKey) {
    plugins.push(['@react-native-seoul/kakao-login', { kakaoAppKey: kakaoKey }]);
    // 카카오 SDK 는 Maven Central 에 없어 저장소를 추가해야 한다
    plugins = plugins.map((p) => {
      if (!Array.isArray(p) || p[0] !== 'expo-build-properties') return p;
      const opts = p[1] || {};
      const android = opts.android || {};
      const repos = [...(android.extraMavenRepos || [])];
      if (!repos.includes(KAKAO_MAVEN)) repos.push(KAKAO_MAVEN);
      return [p[0], { ...opts, android: { ...android, extraMavenRepos: repos } }];
    });
  }
  return {
    ...config,
    plugins,
    extra: {
      ...(config.extra || {}),
      googleMapsEnabled: Boolean(mapsKey),
      kakaoEnabled: Boolean(kakaoKey),
      dataGoKrKey,
      tmapKey,
    },
  };
};
