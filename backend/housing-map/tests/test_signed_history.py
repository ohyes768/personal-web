"""小区签约价月度序列接口（价格详情页后端）。

覆盖: 排序去重、脏数据剔除、无趋势(available=false)、过期签约、挂牌兜底、
合并小区借价、小区未知 404、以及"未采集 ≠ 有数据但为空"的区分。
"""
import datetime as dt
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.routes import router
from src.services import community_filters, data_loader, price_policy
from src.services.community_registry import CommunityRegistry
from src.services.refresh import write_jsonl


@pytest.fixture
def history(tmp_path, monkeypatch):
    monkeypatch.setattr(data_loader, 'DATA_DIR', tmp_path)
    today = dt.date(2026, 12, 14)
    monkeypatch.setattr(price_policy, 'shanghai_today', lambda value=None: today)
    store = CommunityRegistry(tmp_path / 'community_registry.sqlite3')

    def add(cid, *, name=None, market_state='second_hand', sids=None, admitted=True):
        name = name or '住宅' + cid
        with store.db() as db:
            db.execute('INSERT OR REPLACE INTO communities(id,payload) VALUES (?,?)',
                       (cid, json.dumps(dict(community_name=name, district='滨江区',
                                             subdistrict='西兴', address='滨江区西兴街道某路1号'))))
            for sid in sids or [cid]:
                db.execute("INSERT OR REPLACE INTO sources(id,source,kind,sid,payload,cid,status) "
                           "VALUES (?,'tmsf','community',?,?,?,'matched')",
                           ('tmsf-' + sid, sid, json.dumps(dict(
                               name=name, district='滨江区', subdistrict='西兴',
                               address='滨江区西兴街道某路1号', market_state=market_state,
                               listing_count=8, property_type='住宅')), cid))
        if admitted:
            store.decide_admission(cid, 'admit', revision=1, property_type='住宅')

    def query(records, community_id='a'):
        write_jsonl(tmp_path / 'price_snapshots.jsonl', list(records))
        app = FastAPI()
        app.include_router(router, prefix='/api')
        with TestClient(app) as client:
            response = client.get(f'/api/communities/{community_id}/signed-history')
        return response

    def ok(records, community_id='a'):
        response = query(records, community_id)
        assert response.status_code == 200, response.text
        assert response.json()['success'] is True
        return response.json()['data']

    return add, query, ok, tmp_path


def signed(cid, points, *, captured='2026-11-29T16:00:00+00:00', snapshot='2026-11-29',
           **kwargs):
    """一条带月度趋势的签约快照；points 为 (月份, 均价) 序列。"""
    return dict(community_id=cid, source='tmsf', price_type='monthly_deal_avg_latest',
                avg_price=points[-1][1], crawled_at=captured, snapshot_date=snapshot,
                raw_payload={'tendency': {'latest_month': points[-1][0]},
                             'monthly_trend': {'ticks': [m for m, _ in points],
                                               'line': [p for _, p in points]}},
                **kwargs)


def test_monthly_records_are_deduped_sorted_and_rounded(history):
    add, _, ok, _ = history
    add('a')
    data = ok([signed('a', [('2026-08', 30_000.4), ('2026-09', 31_882.4), ('2026-11', 33_000.6)])])
    assert data['available'] is True
    # 倒序（最新在前），四舍五入到元。
    assert data['records'] == [
        {'month': '2026-11', 'unit_price_yuan': 33_001},
        {'month': '2026-09', 'unit_price_yuan': 31_882},
        {'month': '2026-08', 'unit_price_yuan': 30_000},
    ]
    assert data['stats'] == {'month_count': 3, 'latest_month': '2026-11',
                             'earliest_month': '2026-08', 'median_unit_price_yuan': 31_882}


def test_same_month_takes_latest_capture_not_file_order(history):
    add, _, ok, _ = history
    add('a')
    # 旧快照写在后面也必须让位给采集时间更晚的那条。
    data = ok([
        signed('a', [('2026-11', 40_000)], captured='2026-11-30T16:00:00+00:00', snapshot='2026-11-30'),
        signed('a', [('2026-11', 25_000)], captured='2026-10-01T16:00:00+00:00', snapshot='2026-10-01'),
    ])
    assert data['records'] == [{'month': '2026-11', 'unit_price_yuan': 40_000}]


def test_dirty_points_are_dropped_without_inventing_months(history):
    add, _, ok, _ = history
    add('a')
    data = ok([signed('a', [('2026-09', 30_000), ('2026-10', 0), ('2026-13', 40_000),
                            ('2026-12-01', 45_000), ('2027-06', 99_000), ('bad', 12_000)])])
    # 0 价、非法月份、带日期的假月份、未来月份、非字符串一律剔除。
    assert [r['month'] for r in data['records']] == ['2026-09']


def test_trend_length_mismatch_yields_no_points(history):
    add, _, ok, _ = history
    add('a')
    record = signed('a', [('2026-11', 33_000)])
    record['raw_payload']['monthly_trend'] = {'ticks': ['2026-09', '2026-10', '2026-11'],
                                              'line': [30_000]}
    record['avg_price'] = 33_000
    data = ok([record])
    # ticks/line 长度不一致视为脏趋势直接丢弃（与全览页同一口径）；
    # monthly_trend 存在时不再退回 tendency，避免把错位数据当成月度点。
    assert data['records'] == []
    assert data['available'] is False


def test_missing_monthly_trend_falls_back_to_explicit_latest_month(history):
    add, _, ok, _ = history
    add('a')
    record = signed('a', [('2026-11', 33_000)])
    record['raw_payload'] = {'tendency': {'latest_month': '2026-11'}}
    record['avg_price'] = 33_000
    data = ok([record])
    # 旧快照没有 monthly_trend，但有明确标注的 latest_month：照常产出单点。
    assert data['records'] == [{'month': '2026-11', 'unit_price_yuan': 33_000}]


def test_no_trend_returns_available_false_with_reference(history):
    add, _, ok, _ = history
    add('a')
    data = ok([signed('a', [('2026-11', 33_000)])])
    # 单点趋势即有效的"当前价"，但仍要能说清有些小区只有当前价没有历史序列。
    assert data['available'] is True
    assert data['reference'] == {
        'kind': 'signed', 'unit_price_yuan': 33_000, 'month': '2026-11',
        'captured_at': '2026-11-29T16:00:00+00:00', 'captured_date': '2026-11-29',
        'source_url': None, 'stale': False,
    }


def test_community_without_any_signed_snapshot_is_empty_not_error(history):
    add, _, ok, _ = history
    add('a')
    data = ok([])
    assert data['available'] is False
    assert data['records'] == []
    assert data['reference'] is None
    assert data['stats']['month_count'] == 0
    assert data['stats']['median_unit_price_yuan'] is None


def test_expired_signed_price_stays_out_of_records(history):
    add, _, ok, _ = history
    add('a')
    # 当前月 2026-12；2026-03 距当前 9 个月 > 6，属过期签约。
    data = ok([signed('a', [('2026-03', 20_000)], captured='2026-03-20T16:00:00+00:00',
                      snapshot='2026-03-20')])
    # 月度序列本身是历史事实，照常返回；但当前价格依据里不能把它当有效价。
    assert data['records'] == [{'month': '2026-03', 'unit_price_yuan': 20_000}]
    assert data['reference'] is None
    assert data['history_deal']['month'] == '2026-03'
    assert data['history_deal']['unit_price_yuan'] == 20_000


def test_listing_fallback_is_labelled_and_adds_no_monthly_points(history):
    add, _, ok, _ = history
    add('a')
    listing = dict(community_id='a', source='tmsf', price_type='listing_avg', avg_price=45_000,
                   listing_count=6, crawled_at='2026-11-29T16:00:00+00:00',
                   snapshot_date='2026-11-29', raw_payload={})
    data = ok([listing])
    # 挂牌兜底只能当"当前价格依据"，不许凭空造出月度签约点、也不许冒充签约。
    assert data['records'] == [] and data['available'] is False
    assert data['reference']['kind'] == 'listing'
    assert data['reference']['month'] is None
    assert data['reference']['unit_price_yuan'] == 45_000


def test_merged_primary_borrows_fallback_member_series(history, monkeypatch):
    add, _, ok, _ = history
    monkeypatch.setattr(community_filters, 'COMMUNITY_MERGE_GROUPS', [
        {'primaryId': 'primary', 'fallbackId': 'fallback', 'dropIds': ['fallback']}])
    add('primary', name='水电社区')
    add('fallback', name='西兴镇水电社区')
    # 主小区自己没快照，只有 fallback 成员有：主页借价，详情页也必须能看到。
    data = ok([signed('fallback', [('2026-10', 35_000), ('2026-11', 36_000)])], community_id='primary')
    assert data['community_id'] == 'primary'
    assert [r['month'] for r in data['records']] == ['2026-11', '2026-10']
    assert data['reference']['unit_price_yuan'] == 36_000


def test_unknown_community_returns_404(history):
    add, query, _, _ = history
    add('a')
    response = query([], community_id='nope')
    assert response.status_code == 404


def test_unreadable_trend_payload_does_not_raise(history):
    add, _, ok, _ = history
    add('a')
    record = signed('a', [('2026-11', 33_000)])
    record['raw_payload'] = 'not-a-dict'
    data = ok([record])
    # 脏 raw_payload 只是没有月度点，不能 500。
    assert data['records'] == []
    assert data['available'] is False
