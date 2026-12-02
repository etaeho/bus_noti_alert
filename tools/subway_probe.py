#!/usr/bin/env python3
"""
대전 1호선 데이터 검증 (CI 에서 실행, 키는 출력하지 않음)
 1) 앱에 넣은 역 좌표(subway.ts DJ1_RAW)를 OpenStreetMap(Overpass) 역 좌표와 비교
 2) 국토교통부 TAGO 지하철정보 API 가 대전을 지원하는지, 지금 키로 쓸 수 있는지
"""
import json
import math
import os
import re
import urllib.parse

import requests

RAW = os.environ.get("DATA_GO_KR_API_KEY", "").strip()
KEY = urllib.parse.unquote(RAW) if RAW else ""
SECRETS = {s for s in [RAW, KEY, urllib.parse.quote(KEY, safe=""), urllib.parse.quote_plus(KEY)] if s}


def clean(t: str) -> str:
    for s in SECRETS:
        t = t.replace(s, "***")
    return t


def dist(a, b):
    R = 6371000
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def app_stations():
    src = open("bus-alert-app/src/core/subway.ts", encoding="utf-8").read()
    return [(int(c), n, float(la), float(lo)) for c, n, la, lo in re.findall(r"\[(\d+), '([^']+)', ([\d.]+), ([\d.]+)\]", src)]


def osm():
    q = """[out:json][timeout:60];
    (node["railway"="station"]["station"="subway"](36.25,127.25,36.45,127.50);
     node["railway"="station"]["subway"="yes"](36.25,127.25,36.45,127.50);
     node["public_transport"="station"]["subway"="yes"](36.25,127.25,36.45,127.50););
    out body;"""
    hdr = {"User-Agent": "bus-alert-ci-probe/1.0", "Accept": "application/json"}
    for url in ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
                "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]:
        try:
            r = requests.get(url, params={"data": q}, headers=hdr, timeout=90)
            if r.ok:
                return r.json().get("elements", [])
            print(f"   overpass {url} HTTP {r.status_code}")
        except Exception as e:  # noqa: BLE001
            print(f"   overpass {url} 오류: {e}")
    return []


def main():
    print("▶ 1) 역 좌표 검증 (앱 vs OpenStreetMap)")
    els = osm()
    print(f"   OSM 역 {len(els)}개")
    osm_by = {}
    for e in els:
        name = (e.get("tags", {}).get("name") or "").replace("역", "").strip()
        if name:
            osm_by.setdefault(name, []).append((e["lat"], e["lon"]))
    corrected = []
    for code, n, la, lo in app_stations():
        key = n.replace("역", "")
        cands = osm_by.get(key) or osm_by.get(n) or []
        if not cands:
            print(f"   {code} {n}: OSM 에서 못 찾음")
            corrected.append((code, n, la, lo))
            continue
        best = min(cands, key=lambda c: dist((la, lo), c))
        d = dist((la, lo), best)
        flag = "  ← 수정 필요" if d > 80 else ""
        print(f"   {code} {n}: 앱({la},{lo}) OSM({best[0]:.5f},{best[1]:.5f}) 차이 {d:.0f}m{flag}")
        corrected.append((code, n, round(best[0], 5), round(best[1], 5)))
    print("   ▼ OSM 기준 좌표 (subway.ts DJ1_RAW 교체용)")
    for code, n, la, lo in corrected:
        print(f"  [{code}, '{n}', {la}, {lo}],")

    print("\n▶ 1-2) 버스정류장 '○○역' 좌표와 비교 (출구 앞 정류장, 보통 50~200m)")
    if KEY:
        import time
        for code, n, la, lo in app_stations():
            q = n if n.endswith("역") else n + "역"
            try:
                time.sleep(0.5)
                r = requests.get("http://apis.data.go.kr/1613000/BusSttnInfoInqireService/getSttnNoList",
                                 params={"serviceKey": KEY, "_type": "json", "cityCode": "25", "nodeNm": q, "numOfRows": 20}, timeout=20)
                items = ((r.json().get("response", {}).get("body") or {}).get("items") or {})
                it = items.get("item", []) if isinstance(items, dict) else []
                it = [it] if isinstance(it, dict) else it
                pts = [(float(x["gpslati"]), float(x["gpslong"]), x.get("nodenm")) for x in it if x.get("gpslati")]
                if not pts:
                    print(f"   {n}: 정류장 없음")
                    continue
                d = sorted(dist((la, lo), (p[0], p[1])) for p in pts)
                cla = sum(p[0] for p in pts) / len(pts)
                clo = sum(p[1] for p in pts) / len(pts)
                print(f"   {n}: 정류장 {len(pts)}곳, 가장 가까운 {d[0]:.0f}m, 정류장 중심({cla:.5f},{clo:.5f}) 차이 {dist((la, lo), (cla, clo)):.0f}m")
            except Exception as e:  # noqa: BLE001
                print(f"   {n}: 오류 {clean(str(e))[:120]}")

    print("\n▶ 2) TAGO 지하철정보 API (대전 지원 여부)")
    if not KEY:
        print("   키 없음")
        return
    T = "http://apis.data.go.kr/1613000/SubwayInfoService"
    for nm in ["시청", "대전역", "판암"]:
        try:
            r = requests.get(f"{T}/getKwrdFndSubwaySttnList",
                             params={"serviceKey": KEY, "_type": "json", "subwayStationName": nm, "numOfRows": 30}, timeout=20)
            body = r.text.strip()
            print(f"   [{nm}] HTTP {r.status_code}: {clean(body[:600])}")
        except Exception as e:  # noqa: BLE001
            print(f"   [{nm}] 오류: {clean(str(e))[:200]}")


if __name__ == "__main__":
    main()
