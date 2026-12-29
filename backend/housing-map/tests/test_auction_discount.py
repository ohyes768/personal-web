"""法拍折价率（12-14 任务后端）。

覆盖: 时点配对（快照采集日不晚于成交月月底）、同月多次采集取最新、
脏数据、分母缺失不编造（显示 —）、评估价折价独立、小区/市场两层汇总、
合并小区借价，以及 auction-history 响应扩展契约。
"""
import datetime as dt
import json

import pytest

from src.services import auction_history, data_loader
from src.services.auction_discount import SnapshotIndex, end_month, record_discounts, signed_price_as_of
from src.services.community_registry import CommunityRegistry
from src.services.refresh import write_jsonl


def snap(cid, month, price, *, captured):
    """一条带 monthly_trend 的签约快照；month 为该序列里的月份。"""
    return {'community_id': cid, 'source': 'tmsf', 'price_type': 'monthly_deal_avg_latest',
            'snapshot_date': captured[:10], 'captured_at': captured,
            'avg_price': price,
            'raw_payload': {'monthly_trend': {'ticks': [month], 'line': [price]}}}


@pytest.fixture
def index(tmp_path, monkeypatch):
    monkeypatch.setattr(data_loader, 'DATA_DIR', tmp_path)
    records = [
        snap('a', '2026-10', 30000, captured='2026-11-01T00:00:00+00:00'),
        # 同月第二次采集，价格更新 → 取最新
        snap('a', '2026-10', 31000, captured='2026-11-20T00:00:00+00:00'),
        # 12 月快照：晚于 10 月月底，不能当 10 月分母
        snap('a', '2026-10', 50000, captured='2026-12-05T00:00:00+00:00'),
        snap('a', '2026-11', 33000, captured='2026-12-05T00:00:00+00:00'),
        # 12 月点在 12 月月底前采集 → 可作 12 月成交的分母
        snap('a', '2026-12', 33000, captured='2026-12-31T00:00:00+00:00'),
        snap('b', '2026-10', 20000, captured='2026-11-01T00:00:00+00:00'),
        snap('b', '2026-11', 20000, captured='2026-11-30T00:00:00+00:00'),
    ]
    write_jsonl(tmp_path / 'price_snapshots.jsonl', records)
    return SnapshotIndex(tmp_path / 'price_snapshots.jsonl')


def deal(community_id, end_at, unit, appraisal=None):
    return {'community_id': community_id, 'status': 'done', 'end_at': end_at,
            'source': 'laipai', 'auction_id': f'{community_id}-{end_at[:10]}',
            'deal_price_yuan': unit * 100, 'deal_unit_price': unit, 'area_m2': 100,
            'appraisal_price_yuan': appraisal}


def test_end_month_parsing():
    assert end_month('2026-10-15T10:00:00+00:00') == '2026-10'
    assert end_month(None) is None and end_month('垃圾') is None


def test_signed_price_as_of_takes_earliest_observation_of_the_month(index):
    # 修正后的口径（与真实数据核查一致）：月度均价点大多次月才被采集到，
    # 分母取该月点**首次被采集到**的值——不是更晚的修订值倒推。
    assert signed_price_as_of(index, 'a', '2026-10') == (30000, '2026-11-01')
    assert signed_price_as_of(index, 'a', '2026-11') == (33000, '2026-12-05')


def test_signed_price_as_of_same_month_earliest_capture_wins(tmp_path):
    records = [
        snap('d', '2026-01', 30000, captured='2026-01-05T00:00:00+00:00'),
        snap('d', '2026-01', 31000, captured='2026-01-20T00:00:00+00:00'),
    ]
    write_jsonl(tmp_path / 'p.jsonl', records)
    result = signed_price_as_of(SnapshotIndex(tmp_path / 'p.jsonl'), 'd', '2026-01')
    assert result == (30000, '2026-01-05')


def test_record_discounts_missing_denominator_is_none_not_fabricated(index):
    # a 没有 2026-04 的月度点 → 分母缺失，不编造
    signed, appraisal = record_discounts(deal('a', '2026-04-15T00:00:00+00:00', 24000), index)
    assert signed is None and appraisal is None


def test_record_discounts_signed_and_appraisal_independent(index, tmp_path):
    # 11 月成交，分母 = 12-05 采集的 11 月点？不行（晚于 11 月月底）。
    # 构造当月月底前采集的快照：
    records = [snap('e', '2026-03', 40000, captured='2026-03-31T10:00:00+00:00')]
    write_jsonl(tmp_path / 'q.jsonl', records)
    local = SnapshotIndex(tmp_path / 'q.jsonl')
    record = deal('e', '2026-03-20T00:00:00+00:00', 32000, appraisal=4_000_000)
    signed, appraisal = record_discounts(record, local)
    assert signed == {'ratio': pytest.approx(1 - 32000 / 40000, abs=1e-4),
                      'signed_month': '2026-03', 'signed_captured_at': '2026-03-31',
                      'signed_unit_price_yuan': 40000}
    # 评估价折价：评估总价 400 万 / 100㎡ = 4 万/㎡，成交 3.2 万 → 20%
    assert appraisal['ratio'] == pytest.approx(0.2, abs=1e-4)
    assert appraisal['appraisal_unit_price_yuan'] == 40000
    # 无评估价 → 评估折价为 None，与签约折价互不影响
    signed2, appraisal2 = record_discounts(deal('e', '2026-03-20T00:00:00+00:00', 32000), local)
    assert signed2 is not None and appraisal2 is None


def test_merged_community_borrows_fallback_snapshots(tmp_path, monkeypatch):
    from src.services.community_filters import COMMUNITY_MERGE_GROUPS
    group = COMMUNITY_MERGE_GROUPS[0]
    records = [snap(group['fallbackId'], '2026-05', 25000, captured='2026-05-31T00:00:00+00:00')]
    write_jsonl(tmp_path / 'p.jsonl', records)
    result = signed_price_as_of(SnapshotIndex(tmp_path / 'p.jsonl'), group['primaryId'], '2026-05')
    assert result is not None and result[0] == 25000


def test_build_history_attaches_discount_and_summary(tmp_path, monkeypatch):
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
    write_jsonl(tmp_path / 'price_snapshots.jsonl', [
        snap('a', '2026-03', 40000, captured='2026-03-31T00:00:00+00:00'),
    ])
    # 法拍成交: 3.2 万/㎡（400 万/100㎡ 评估价）
    rows = [deal('a', '2026-03-20T00:00:00+00:00', 32000, appraisal=4_000_000),
            deal('a', '2026-04-20T00:00:00+00:00', 39000)]  # 4 月无分母
    # auction store 走 read_store，直接用 build_history 传 rows 更聚焦；
    # mappings 按 auction_id 显式给出，避免依赖真实数据目录里的映射文件。
    communities = [{'community_id': 'a', 'community_name': '测试小区'}]
    mappings = {('laipai', 'auction_id', row['auction_id']): 'a' for row in rows}
    monkeypatch.setattr(auction_history, 'MAPPING_PATH', tmp_path / 'no-mappings.json')
    price_path = tmp_path / 'price_snapshots.jsonl'
    data = auction_history.build_history(rows, communities, mappings, 'a', now=dt.datetime(2026, 12, 14, tzinfo=dt.UTC),
                                         price_path=price_path)
    assert len(data['records']) == 2
    by_end = {r['end_at'][:10]: r for r in data['records']}
    march = by_end['2026-03-20']
    assert march['discount']['ratio'] == pytest.approx(0.2, abs=1e-4)
    assert march['discount']['signed_month'] == '2026-03'
    assert march['appraisal_discount']['ratio'] == pytest.approx(0.2, abs=1e-4)
    assert by_end['2026-04-20']['discount'] is None  # 分母缺失显示 —
    assert data['discount_summary']['sample_count'] == 1
    assert data['discount_summary']['avg_ratio'] == pytest.approx(0.2, abs=1e-4)
    assert data['discount_summary']['market_sample_count'] == 1
    assert data['discount_summary']['market_avg_ratio'] == pytest.approx(0.2, abs=1e-4)


def test_market_summary_spans_communities(index):
    from src.services.auction_discount import discount_summary, market_summary
    records = [deal('a', '2026-12-15T00:00:00+00:00', 30000),
               deal('b', '2026-11-20T00:00:00+00:00', 18000)]
    summary = market_summary(records, index)
    assert summary['sample_count'] == 2
    # a: 成交月 12 月，分母 = 12-05 采集的 11 月点 33000；b: 成交月 11 月，分母 20000
    expected = (1 - 30000 / 33000 + 1 - 18000 / 20000) / 2
    assert summary['avg_ratio'] == pytest.approx(expected, abs=1e-4)
    # 小区级只算自己
    assert discount_summary([records[0]], index)['sample_count'] == 1


def test_dirty_records_never_crash_summary(index):
    from src.services.auction_discount import market_summary
    junk = [{'community_id': 'a', 'status': 'done', 'end_at': 'garbage', 'deal_unit_price': None},
            {'community_id': None, 'status': 'done', 'end_at': '2026-11-01', 'deal_unit_price': -5}]
    assert market_summary(junk, index) == {'sample_count': 0, 'avg_ratio': None}


def test_discount_market_samples_are_local_to_the_selected_district(tmp_path, monkeypatch, index):
    monkeypatch.setattr(auction_history, 'MAPPING_PATH', tmp_path / 'mappings.json')
    communities = [dict(community_id='a', community_name='同名花园', district='滨江'),
                   dict(community_id='b', community_name='同名花园', district='萧山区',
                        coordinate_system='gcj02', longitude=120.265, latitude=30.168)]
    rows = [dict(deal('a', '2026-10-15', 24000), district='滨江区'),
            dict(deal('b', '2026-10-15', 22000), district='萧山区',
                 coordinate_system='gcj02', longitude=120.265, latitude=30.168)]
    mappings = {('laipai', 'auction_id', row['auction_id']): row['community_id'] for row in rows}
    for cid, district, ratio in [('a', '滨江', 0.2), ('b', '萧山', -0.1)]:
        data = auction_history.build_history(rows, communities, mappings, cid, index=index,
                                             now=dt.datetime(2026, 12, 14, tzinfo=dt.UTC))
        summary = data['discount_summary']
        assert summary['market_district'] == district
        assert summary['market_sample_count'] == 1
        assert summary['market_avg_ratio'] == pytest.approx(ratio)
