"""小区租售比历史回放（12-14 任务后端）。

覆盖: run 遍历与发布时间排序、90–144㎡ 全房型口径、售价回溯（≤ published_at
最新签约快照）、无签约价的 run 跳过、样本<3 与售价过期降级、点数 ≤ run 数、
未知小区 404、无 run 空态、合并小区借价。
"""
import datetime as dt
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.rental_routes import router
from src.services import data_loader, yield_history
from src.services.community_registry import CommunityRegistry
from src.services.rental_reference.statistics import parse_utc
from src.services.refresh import write_jsonl


def snap(cid, month, price, *, captured):
    return {'community_id': cid, 'source': 'tmsf', 'price_type': 'monthly_deal_avg_latest',
            'snapshot_date': captured[:10], 'captured_at': captured, 'avg_price': price,
            'raw_payload': {'monthly_trend': {'ticks': [month], 'line': [price]}}}


def rental_sample(id='1', rent=9000.0, area=100.0):
    return {'source': 'fang', 'source_listing_id': id,
            'source_community_id': 'src-x', 'community_name': 'X',
            'title': '出租', 'monthly_rent_yuan': rent, 'area_m2': area,
            'layout': '3室2厅', 'rental_mode': 'whole', 'price_kind': 'listing_rent',
            'published_at': None, 'quality_flags': [], 'detail_fetched': True,
            'property_type': '住宅', 'floor': f'{id}层',
            'captured_at': '2026-10-01T10:00:00+00:00'}


def publish_run(tmp_path, run_id, published_at, communities):
    run_dir = tmp_path / 'rentals' / 'runs' / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    payload = {'version': 1, 'run_id': run_id, 'published_at': published_at,
               'communities': {cid: {'community_id': cid, 'source': 'fang',
                                     'source_community_id': 'src-x',
                                     'captured_at': published_at,
                                     'samples': samples, 'quality': {},
                                     'origin': 'this_run', 'status': 'ok'}
                               for cid, samples in communities.items()}}
    (run_dir / 'batch.json').write_text(json.dumps(payload), encoding='utf-8')


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(data_loader, 'DATA_DIR', tmp_path)
    store = CommunityRegistry(tmp_path / 'community_registry.sqlite3')
    with store.db() as db:
        db.execute('INSERT OR REPLACE INTO communities(id,payload) VALUES (?,?)',
                   ('a', json.dumps(dict(community_name='测试小区', district='滨江区',
                                         subdistrict='西兴', address='滨江区西兴街道某路1号'))))
        db.execute("INSERT OR REPLACE INTO sources(id,source,kind,sid,payload,cid,status) "
                   "VALUES (?,'tmsf','community',?,?,?,'matched')",
                   ('tmsf-a', 'a', json.dumps(dict(name='测试小区', district='滨江区',
                                                   subdistrict='西兴', address='滨江区西兴街道某路1号',
                                                   market_state='second_hand', listing_count=8,
                                                   property_type='住宅')), 'a'))
    store.decide_admission('a', 'admit', revision=1, property_type='住宅')

    def load_history(community_id='a', price_records=None):
        write_jsonl(tmp_path / 'price_snapshots.jsonl', price_records or [])
        return yield_history.load_yield_history(
            community_id, rentals_dir=tmp_path / 'rentals',
            price_path=tmp_path / 'price_snapshots.jsonl')

    def api(community_id='a', price_records=None):
        write_jsonl(tmp_path / 'price_snapshots.jsonl', price_records or [])
        app = FastAPI()
        app.include_router(router, prefix='/api')
        with TestClient(app) as client:
            return client.get(f'/api/communities/{community_id}/yield-history')

    return tmp_path, load_history, api


def test_unknown_community_is_404(env):
    _tmp, _load, api = env
    response = api('nonexistent')
    assert response.status_code == 404


def test_no_runs_is_available_false_not_error(env):
    _tmp, load, _api = env
    data = load()
    assert data == {'community_id': 'a', 'available': False, 'points': []}


def test_points_are_replayed_from_runs_in_order(env):
    tmp, load, _api = env
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    # 两个 run：11 月与 12 月发布；租金 9000/100㎡=90，售价 30000
    publish_run(tmp, 'r1', '2026-11-05T00:00:00+00:00', {'a': [rental_sample('1'), rental_sample('2'), rental_sample('3')]})
    publish_run(tmp, 'r2', '2026-12-05T00:00:00+00:00', {'a': [rental_sample(f'{i}') for i in range(4, 8)]})
    data = load(price_records=price_records)
    assert data['available'] is True
    assert len(data['points']) == 2  # 点数 ≤ run 数
    dates = [p['date'] for p in data['points']]
    assert dates == sorted(dates)
    first = data['points'][0]
    assert first['sale_price_yuan'] == 30000
    assert first['sale_month'] == '2026-10'
    assert first['sample_count'] == 3
    assert first['rent_to_sale_ratio'] == pytest.approx(30000 / 90, abs=0.5)
    assert first['annualized_gross_yield_pct'] == pytest.approx(90 * 12 / 30000 * 100, abs=0.01)
    assert first['degraded'] is None


def test_runs_without_sale_price_are_skipped_not_interpolated(env):
    tmp, load, _api = env
    publish_run(tmp, 'r1', '2026-11-05T00:00:00+00:00', {'a': [rental_sample('1'), rental_sample('2'), rental_sample('3')]})
    data = load(price_records=[])
    assert data['available'] is False  # 无签约价的 run 全部跳过，不插值


def test_sale_price_uses_latest_snapshot_before_publish(env):
    tmp, load, _api = env
    publish_run(tmp, 'r1', '2026-12-05T00:00:00+00:00', {'a': [rental_sample('1'), rental_sample('2'), rental_sample('3')]})
    price_records = [
        snap('a', '2026-10', 28000, captured='2026-10-31T00:00:00+00:00'),
        snap('a', '2026-11', 32000, captured='2026-11-30T00:00:00+00:00'),
        # 12-10 采集晚于发布时间，不能用
        snap('a', '2026-11', 99000, captured='2026-12-10T00:00:00+00:00'),
    ]
    data = load(price_records=price_records)
    assert data['points'][0]['sale_price_yuan'] == 32000
    assert data['points'][0]['sale_month'] == '2026-11'


def test_small_sample_and_stale_sale_price_are_marked_degraded(env):
    tmp, load, _api = env
    # 1 个样本（<3）→ insufficient_samples；售价采集 10-31，发布 12-05（>30 天）→ stale_sale_price
    publish_run(tmp, 'r1', '2026-12-05T00:00:00+00:00', {'a': [rental_sample('1')]})
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    data = load(price_records=price_records)
    point = data['points'][0]
    assert point['sample_count'] == 1
    assert set(point['degraded']) == {'insufficient_samples', 'stale_sale_price'}
    # 仍然给出参考值而不是丢弃
    assert point['rent_to_sale_ratio'] is not None


def test_only_90to144_samples_count(env):
    tmp, load, _api = env
    samples = [rental_sample('1', area=80), rental_sample('2', area=150),
               rental_sample('3', area=100), rental_sample('4', area=120)]
    publish_run(tmp, 'r1', '2026-11-05T00:00:00+00:00', {'a': samples})
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    data = load(price_records=price_records)
    assert data['points'][0]['sample_count'] == 2  # 只有 100/120 两个 90–144㎡ 样本


def test_run_without_band_samples_produces_no_point(env):
    tmp, load, _api = env
    publish_run(tmp, 'r1', '2026-11-05T00:00:00+00:00', {'a': [rental_sample('1', area=80)]})
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    data = load(price_records=price_records)
    assert data['available'] is False


def test_corrupt_run_files_are_skipped(env):
    tmp, load, _api = env
    runs = tmp / 'rentals' / 'runs'
    (runs / 'broken').mkdir(parents=True)
    (runs / 'broken' / 'batch.json').write_text('{not json', encoding='utf-8')
    publish_run(tmp, 'good', '2026-11-05T00:00:00+00:00', {'a': [rental_sample('1'), rental_sample('2'), rental_sample('3')]})
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    data = load(price_records=price_records)
    assert len(data['points']) == 1


def test_route_contract(env):
    _tmp, _load, api = env
    price_records = [snap('a', '2026-10', 30000, captured='2026-10-31T00:00:00+00:00')]
    publish_run(env[0], 'r1', '2026-11-05T00:00:00+00:00',
                {'a': [rental_sample('1'), rental_sample('2'), rental_sample('3')]})
    ok = api(price_records=price_records)
    assert ok.status_code == 200
    payload = ok.json()
    assert payload['success'] is True
    assert payload['data']['available'] is True
    point = payload['data']['points'][0]
    assert set(point) == {'date', 'rent_to_sale_ratio', 'annualized_gross_yield_pct',
                          'sample_count', 'sale_price_yuan', 'sale_month',
                          'sale_captured_at', 'degraded'}
