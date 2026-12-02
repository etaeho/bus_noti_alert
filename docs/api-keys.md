# 버스 알리미 연동 키 한 번에 정리

키 값은 **채팅에 붙여 넣지 말고** 아래 "넣는 곳"에만 넣어 주세요.
GitHub Secrets: https://github.com/etaeho/bus_noti_alert/settings/secrets/actions → **New repository secret**

| # | 서비스 | 용도 | 상태 | 넣는 곳 |
|---|---|---|---|---|
| 1 | 공공데이터포털 (data.go.kr) | 버스 도착·정류장·노선 | 키 있음, 활용신청 2개 추가 | 앱 설정 + Secret `DATA_GO_KR_API_KEY` (이미 있음) |
| 2 | 카카오 디벨로퍼스 | 톡캘린더에서 당직일 읽기 | 새로 | Secret `KAKAO_NATIVE_APP_KEY` |
| 3 | TMAP (SK open API) | 차 이동 시간 (실시간 교통) | 새로 | Secret `TMAP_APP_KEY` |
| 4 | Google 지도 | 지도 | 등록됨 | Secret `GOOGLE_MAPS_API_KEY` (이미 있음) |
| 5 | 서울 열린데이터광장 (선택) | 서울 지하철 실시간 | 서울 출퇴근 시만 | Secret `SEOUL_OPEN_API_KEY` |

---

## 1. 공공데이터포털 — 활용신청 추가 (같은 키 그대로 사용)

로그인: https://www.data.go.kr → 아래 데이터 검색 → **활용신청** (개발계정, 보통 즉시~1시간 승인)

| 데이터 | 왜 필요 | 검색 링크 |
|---|---|---|
| 국토교통부_(TAGO)_버스노선정보 | 노선 경유 정류장 → 탈 정거장 수·도로 거리로 **도착 시각 정확도↑** (지금 403) | https://www.data.go.kr/tcs/dss/selectDataSetList.do?keyword=TAGO%20버스노선정보 |
| 국토교통부_(TAGO)_버스위치정보 | 내 버스 실제 위치 → 탑승·하차 자동 감지 (지금 403) | https://www.data.go.kr/tcs/dss/selectDataSetList.do?keyword=TAGO%20버스위치정보 |
| (이미 신청됨) TAGO 버스도착정보 · 버스정류소정보 | 실시간 도착 | — |
| (선택) 대전교통공사 역간 소요시간 | 지하철 역 사이 실제 소요시간 | https://www.data.go.kr/tcs/dss/selectDataSetList.do?keyword=대전교통공사%20소요시간 |

승인 확인: 마이페이지 → 데이터활용 → Open API → 활용신청 현황
https://www.data.go.kr/iim/api/selectAPIAcountView.do

## 2. 카카오 디벨로퍼스 — 톡캘린더 (당직일)

1. 앱 만들기: https://developers.kakao.com/console/app → **애플리케이션 추가하기** (앱 이름: 버스 알리미)
2. **앱 키** 메뉴 → **네이티브 앱 키** 복사 → Secret `KAKAO_NATIVE_APP_KEY`
3. **플랫폼 → Android 플랫폼 등록**
   - 패키지명: `com.busnoti.alertapp`
   - 키 해시: `Xo8WBi6jzSxKDVR4drqm84yr9iU=` (지금 APK 서명 키 SHA-1 `5E:8F:16:06:…:F6:25` 로 계산한 값)
4. **카카오 로그인** → 활성화 ON
5. **동의항목** → "톡캘린더" (일정 조회) 설정
   - 톡캘린더는 **비즈 앱 전환·권한 신청이 필요할 수 있습니다**. 동의항목 화면에서 "권한 없음/비즈 앱 필요"로 나오면 알려 주세요 → 그때는 휴대폰 캘린더 방식(키 불필요)으로 진행합니다.
   - 비즈 앱 전환: 앱 설정 → 비즈니스 → **개인 개발자 비즈 앱** 전환 (사업자 없이 가능한 경우가 있음)
6. 문서: https://developers.kakao.com/docs/latest/ko/talkcalendar/common

## 3. TMAP — 차 이동 시간

1. 가입/로그인: https://openapi.sk.com
2. **My Project → 프로젝트 생성** → 상품 **TMAP → 자동차 경로안내(Routes)** 사용 신청 (무료 사용량 있음)
3. 프로젝트의 **App Key** 복사 → Secret `TMAP_APP_KEY`
   - 또는 앱 **설정 › 연동 도우미 › TMAP** 에서 붙여넣기 · 확인 (시험 경로로 확인되면 기기에만 저장, 빌드 키보다 우선)
4. 문서: https://skopenapi.readme.io/reference/자동차-경로안내

## 4. Google 지도 (등록 완료)

- 콘솔: https://console.cloud.google.com/google/maps-apis/credentials
- 제한: Android 앱 `com.busnoti.alertapp` + SHA-1 `5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25`

## 5. 서울 열린데이터광장 (선택, 서울 지하철)

- 인증키 신청: https://data.seoul.go.kr/together/mypage/actKeyMain.do → **실시간 지하철 인증키** 신청
- 데이터: https://data.seoul.go.kr/dataList/OA-12764/F/1/datasetView.do

---

### 다 넣었으면
채팅에 "키 넣었어" 라고만 알려 주세요. 빌드에 반영하고, 각 키가 동작하는지 CI 에서 확인한 결과(키 값은 출력 안 함)를 알려 드립니다.
