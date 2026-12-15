"""data_loader 文件版本缓存: 同版本复用解析结果, 落盘后自动失效

缓存键是路径, 版本是 (inode, size, mtime_ns, ctime_ns)。用 os.utime 显式推进 mtime,
不依赖文件系统时间戳精度与写入间隔。
"""

import json
import os

import pytest

import src.services.data_loader as data_loader


def _write(path, payload, *, mtime=None):
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    if mtime is not None:
        os.utime(path, (mtime, mtime))


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(data_loader, "DATA_DIR", tmp_path)
    return tmp_path


def test_same_version_returns_cached_object(data_dir):
    path = data_dir / "community_ages.json"
    _write(path, {"a": {"build_year": 2010}}, mtime=1_000_000_000)

    first = data_loader.load_community_ages()
    assert data_loader.load_community_ages() is first


def test_rewrite_invalidates_cache(data_dir):
    path = data_dir / "community_ages.json"
    _write(path, {"a": {"build_year": 2010}}, mtime=1_000_000_000)
    assert data_loader.load_community_ages()["a"]["build_year"] == 2010

    _write(path, {"a": {"build_year": 2015}}, mtime=1_100_000_000)
    assert data_loader.load_community_ages()["a"]["build_year"] == 2015


def test_missing_file_fallback_is_replaced_once_created(data_dir):
    path = data_dir / "property_types.json"
    assert data_loader.load_property_types() == {}

    _write(path, {"x": {"property_type": "住宅"}}, mtime=1_000_000_000)
    assert data_loader.load_property_types() == {"x": {"property_type": "住宅"}}


def test_pois_cache_keeps_processed_result(data_dir):
    path = data_dir / "binjiang_pois.json"
    _write(path, {"c1": {"pois": {"hospital": [
        {"name": "滨江医院", "type": "hospital", "distance": 300, "latitude": 30.199576, "longitude": 120.208265},
        {"name": "滨江医院", "type": "hospital", "distance": 300, "latitude": 30.199576, "longitude": 120.208265},
    ]}}}, mtime=1_000_000_000)

    first = data_loader.load_pois()
    assert len(first["c1"]["pois"]["hospital"]) == 1  # 去重在构建阶段完成, 结果原样缓存
    assert data_loader.load_pois() is first


def test_subway_data_tracks_both_transit_files(data_dir):
    routes = data_dir / "binjiang_transit_routes.geojson"
    stops = data_dir / "binjiang_transit_stops.geojson"
    _write(routes, {"type": "FeatureCollection", "features": []}, mtime=1_000_000_000)
    _write(stops, {"type": "FeatureCollection", "features": []}, mtime=1_000_000_000)

    first_routes, first_stops = data_loader.load_subway_data()
    assert data_loader.load_subway_data() == (first_routes, first_stops)
    assert data_loader.load_subway_data()[0] is first_routes

    # 只改站点文件, 线路文件不变, 也必须重建
    _write(stops, {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"kind": "subway", "name": "江陵路"},
        "geometry": {"type": "Point", "coordinates": [120.210, 30.208]},
    }]}, mtime=1_100_000_000)
    assert [s["name"] for s in data_loader.load_subway_data()[1]] == ["江陵路"]


def test_cache_capacity_is_bounded(data_dir):
    cache = data_loader._FileVersionCache(capacity=2)
    files = [data_dir / f"{i}.json" for i in range(3)]
    for i, path in enumerate(files):
        _write(path, {"i": i}, mtime=1_000_000_000 + i)

    for path in files:
        cache.get((path,), lambda: {"built": True})
    assert len(cache._entries) == 2
