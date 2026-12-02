#!/usr/bin/env bash
# 에뮬레이터에 APK 를 설치·실행해서 크래시 여부와 첫 화면을 확인한다.
# 결과: smoke/result (PASS|FAIL), smoke/logcat.txt, smoke/errors.txt, smoke/screen.png, smoke/ui.xml
set -u
APK="$1"
PKG=com.busnoti.alertapp
OUT=smoke
mkdir -p "$OUT"
echo FAIL > "$OUT/result"

adb wait-for-device
if ! adb install -r -g "$APK" > "$OUT/install.txt" 2>&1; then
  echo "=== 설치 실패 ==="; cat "$OUT/install.txt"; exit 0
fi

# 에뮬레이터 위치를 대전(명석고 부근)으로
adb emu geo fix 127.3633 36.3095 > /dev/null 2>&1 || true

adb logcat -c
adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null

# 실행 직후 PID 를 잡아 두고 40초간 살아 있는지 관찰
FIRST_PID=""
for i in $(seq 1 40); do
  P=$(adb shell pidof "$PKG" | tr -d '\r')
  if [ -n "$P" ] && [ -z "$FIRST_PID" ]; then FIRST_PID="$P"; fi
  sleep 1
done
adb exec-out screencap -p > "$OUT/screen.png" || true
cp "$OUT/screen.png" "$OUT/shot_1_home.png" 2>/dev/null || true
adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1 && adb pull /sdcard/ui.xml "$OUT/ui.xml" > /dev/null 2>&1 || true

# 정류장 선택 화면(지도 WebView)도 열어 본다
adb shell am start -a android.intent.action.VIEW -d "busalert://stop-picker" "$PKG" > /dev/null 2>&1 || true
sleep 15
adb exec-out screencap -p > "$OUT/screen_picker.png" || true
adb shell uiautomator dump /sdcard/ui2.xml > /dev/null 2>&1 && adb pull /sdcard/ui2.xml "$OUT/ui_picker.xml" > /dev/null 2>&1 || true

# 알림 기록 탭
adb shell am start -a android.intent.action.VIEW -d "busalert://history" "$PKG" > /dev/null 2>&1 || true
sleep 8
adb exec-out screencap -p > "$OUT/shot_2_history.png" || true
adb shell uiautomator dump /sdcard/ui3.xml > /dev/null 2>&1 && adb pull /sdcard/ui3.xml "$OUT/ui_history.xml" > /dev/null 2>&1 || true

# 알림 설정 · 설정 탭 · 하차 알림 화면 (스크린샷용)
for s in "alarms:3_alarms" "settings:4_settings" "ride:5_ride" "trip/new:7_trip" "setup:8_setup"; do
  adb shell am start -a android.intent.action.VIEW -d "busalert://${s%%:*}" "$PKG" > /dev/null 2>&1 || true
  sleep 7
  adb exec-out screencap -p > "$OUT/shot_${s##*:}.png" || true
done

# 정류장 상세 화면
adb shell am start -a android.intent.action.VIEW -d "busalert://stop/view?region=daejeon\&stopNo=11690\&stationId=DJB8001610\&stopName=TEST\&lat=36.31\&lng=127.36" "$PKG" > /dev/null 2>&1 || true
sleep 12
adb exec-out screencap -p > "$OUT/shot_6_stop.png" || true
adb shell uiautomator dump /sdcard/ui4.xml > /dev/null 2>&1 && adb pull /sdcard/ui4.xml "$OUT/ui_stop.xml" > /dev/null 2>&1 || true

PID=$(adb shell pidof "$PKG" | tr -d '\r')
adb logcat -d > "$OUT/logcat.txt"

{
  echo "--- 앱 프로세스(${FIRST_PID:-?}) 로그 (W/E/F) ---"
  if [ -n "$FIRST_PID" ]; then
    awk -v pid="$FIRST_PID" '$3 == pid && ($5 == "W" || $5 == "E" || $5 == "F")' "$OUT/logcat.txt" | tail -150
  fi
  echo "--- 크래시 블록 ---"
  grep -n -A 40 -E "FATAL EXCEPTION|Fatal signal|Abort message" "$OUT/logcat.txt" | head -200
  echo "--- JS 로그 ---"
  grep -E "ReactNativeJS|ReactNative:|unknown:React|BUSALERT_FATAL" "$OUT/logcat.txt" | tail -60
  echo "--- ActivityManager (앱 관련) ---"
  grep -E "ActivityManager.*$PKG|ActivityTaskManager.*$PKG" "$OUT/logcat.txt" | tail -20
} > "$OUT/errors.txt"

echo "=== 프로세스 PID: ${PID:-없음(종료됨)} ==="
echo "=== 화면 텍스트 ==="
grep -oE 'text="[^"]+"' "$OUT/ui.xml" 2>/dev/null | head -40 || true
echo "=== 정류장 선택 화면 텍스트 ==="
grep -oE 'text="[^"]+"' "$OUT/ui_picker.xml" 2>/dev/null | head -30 || true
echo "=== 알림 기록 화면 텍스트 ==="
grep -oE 'text="[^"]+"' "$OUT/ui_history.xml" 2>/dev/null | head -20 || true
echo "=== 정류장 상세 화면 텍스트 ==="
grep -oE 'text="[^"]+"' "$OUT/ui_stop.xml" 2>/dev/null | head -20 || true
echo "=== 오류 로그 ==="
cat "$OUT/errors.txt"

if [ -n "$PID" ] && ! grep -q "FATAL EXCEPTION" "$OUT/logcat.txt" && ! grep -q "Fatal signal" "$OUT/logcat.txt" && ! grep -q "BUSALERT_FATAL" "$OUT/logcat.txt"; then
  echo PASS > "$OUT/result"
fi
echo "=== 결과: $(cat "$OUT/result") ==="
