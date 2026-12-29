#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""拉取萧山接壤街道边界 (Nominatim, WGS-84) 转 GCJ-02, 输出可粘贴进 boundary.py 的字面量。

用法:
    python scripts/fetch_street_boundaries.py           # 拉取并打印抽稀后的 Python 字面量
    python scripts/fetch_street_boundaries.py --write     # 校验接壤后同步更新前后端
    python scripts/fetch_street_boundaries.py --raw     # 附带打印原始点数

坐标系: Nominatim/OSM 为 WGS-84, 项目围栏为 GCJ-02 (高德), 转换复用
        convert_osm_transit.wgs84_to_gcj02。
抽稀: Douglas-Peucker (epsilon 度)。裁剪用途 1e-4 度 (~10m) 精度足够。
"""

from __future__ import annotations

import argparse
import io
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT / "scripts"))
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from convert_osm_transit import wgs84_to_gcj02  # noqa: E402

if __name__ == "__main__" and sys.platform == "win32":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

# 仅列入与滨江共享边界线段的行政街道。房产板块名由采集模块处理。
STREETS = ["盈丰街道", "北干街道", "城厢街道", "闻堰街道"]
UA = "housingmap-research/1.0"
EPSILON = 1e-4  # DP 抽稀容差 (度)


def fetch_boundary(name: str) -> list[list[float]]:
    """Nominatim 搜索单个街道, 返回 WGS-84 外环 [[lng, lat], ...]"""
    query = urllib.parse.quote(f"{name},杭州")
    url = (
        f"https://nominatim.openstreetmap.org/search?q={query}"
        f"&format=json&polygon_geojson=1&limit=1&countrycodes=cn"
    )
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    results = json.loads(urllib.request.urlopen(req, timeout=30).read().decode())
    if not results:
        raise RuntimeError(f"Nominatim 无结果: {name}")
    geo = results[0].get("geojson") or {}
    if geo.get("type") != "Polygon":
        raise RuntimeError(f"{name} 非 Polygon: {geo.get('type')}")
    return geo["coordinates"][0]  # 外环


def to_gcj02(ring: list[list[float]]) -> list[list[float]]:
    return [[*wgs84_to_gcj02(lon, lat)] for lon, lat in ring]


def douglas_peucker(points: list[list[float]], eps: float) -> list[list[float]]:
    """递归 DP 抽稀; 首尾必留。输入输出同形 [[lng, lat], ...]"""
    if len(points) < 3:
        return points

    def perpendicular_distance(pt, start, end) -> float:
        (x, y), (x1, y1), (x2, y2) = pt, start, end
        dx, dy = x2 - x1, y2 - y1
        if dx == 0 and dy == 0:
            return ((x - x1) ** 2 + (y - y1) ** 2) ** 0.5
        t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)
        px, py = x1 + t * dx, y1 + t * dy
        return ((x - px) ** 2 + (y - py) ** 2) ** 0.5

    dmax, index = 0.0, 0
    for i in range(1, len(points) - 1):
        d = perpendicular_distance(points[i], points[0], points[-1])
        if d > dmax:
            index, dmax = i, d
    if dmax > eps:
        left = douglas_peucker(points[: index + 1], eps)
        right = douglas_peucker(points[index:], eps)
        return left[:-1] + right
    return [points[0], points[-1]]


def ensure_closed(ring: list[list[float]]) -> list[list[float]]:
    if ring[0] != ring[-1]:
        ring = [*ring, ring[0]]
    return ring


def edges(ring):
    return {frozenset((tuple(a), tuple(b))) for a, b in zip(ring, ring[1:]) if a != b}


def write_boundaries(body: str) -> None:
    """Python 和 TypeScript 共用同一份坐标字面量。"""
    for path, marker in (
        (PROJECT_ROOT / "src/core/boundary.py", "XIAOSHAN_BORDER_BOUNDARIES:"),
        (PROJECT_ROOT.parents[1] / "apps/housing-map/src/lib/binjiang-boundary.ts",
         "export const XIAOSHAN_BORDER_BOUNDARIES:"),
    ):
        source = path.read_text(encoding="utf-8")
        start = source.index("= {", source.index(marker)) + 3
        end = source.index("\n}", start)
        path.write_text(source[:start] + "\n" + body + source[end:], encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", action="store_true", help="附带打印原始点数")
    parser.add_argument("--write", action="store_true", help="同步更新后端和前端围栏")
    args = parser.parse_args()
    binjiang = edges(fetch_boundary("滨江区"))
    time.sleep(1.5)

    lines = []
    for name in STREETS:
        ring_wgs = fetch_boundary(name)
        if not binjiang.intersection(edges(ring_wgs)):
            raise ValueError(f"{name} 与滨江区没有共享边界线段，请复核数据")
        ring_gcj = to_gcj02(ring_wgs)
        simplified = douglas_peucker(ensure_closed(ring_gcj), EPSILON)
        key = name.replace("街道", "")
        lines.append(f'    "{key}": [')
        for i in range(0, len(simplified), 4):
            chunk = simplified[i : i + 4]
            lines.append("        " + " ".join(f"[{p[0]:.6f}, {p[1]:.6f}]," for p in chunk))
        lines.append("    ],")
        raw_note = f", 原始 {len(ring_wgs)} 点" if args.raw else ""
        print(f"# {name}: 抽稀后 {len(simplified)} 点{raw_note}", file=sys.stderr)
        time.sleep(1.5)  # Nominatim 用法约定: 串行 >= 1s

    if args.write:
        write_boundaries("\n".join(lines))
        return
    print("XIAOSHAN_BORDER_BOUNDARIES: dict[str, list[list[float]]] = {")
    print("\n".join(lines))
    print("}")


if __name__ == "__main__":
    main()
