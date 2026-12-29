import datetime as dt
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.routes import router
from src.services import data_loader, price_policy
from src.services.community_registry import CommunityRegistry
from src.services.refresh import merge_snapshot_rows, write_jsonl
from src.services.rental_reference.storage import POINTER_VERSION


@pytest.fixture
def overview(tmp_path, monkeypatch):
    monkeypatch.setattr(data_loader, 'DATA_DIR', tmp_path)
    today = dt.date(2026, 12, 1)
    monkeypatch.setattr(price_policy, 'shanghai_today', lambda value=None: today)
    # Invalid coordinates data must not affect this directory-only endpoint.
    (tmp_path / 'binjiang_coordinates.json').write_text('broken', encoding='utf-8')
    store = CommunityRegistry(tmp_path / 'community_registry.sqlite3')

    def add(cid, street, *, address=None, district='滨江', state='second_hand', admitted=True,
            sids=None, rent=False):
        name = '住宅' + cid
        address = address or f'{district}区滨盛路100号'
        with store.db() as db:
            db.execute('INSERT INTO communities(id,payload) VALUES (?,?)', (cid, json.dumps(dict(
                community_name=name, district=district, subdistrict=street, address=address))))
            for sid in sids or [cid]:
                db.execute("INSERT INTO sources(id,source,kind,sid,payload,cid,status) VALUES (?,"
                           "'tmsf','community',?,?,?,'matched')", ('tmsf-' + sid, sid, json.dumps(dict(
                    name=name, district=district, subdistrict=street, address=address,
                    market_state=state, listing_count=8, property_type='住宅')), cid))
            if rent:
                db.execute("INSERT INTO sources(id,source,kind,sid,payload,cid,status) VALUES (?,"
                           "'xingfuli','neighborhood',?,'{}',?,'matched')", ('rent-' + cid, 'rent-' + cid, cid))
        if admitted:
            store.decide_admission(cid, 'admit', revision=1, property_type='住宅')

    def query(*records, district=None):
        write_jsonl(tmp_path / 'price_snapshots.jsonl', list(records))
        app = FastAPI()
        app.include_router(router, prefix='/api')
        with TestClient(app) as client:
            response = client.get('/api/second-hand-overview', params={'district': district} if district else {})
        assert response.status_code == 200
        assert response.json()['success'] is True
        return response.json()['data']

    return add, query, tmp_path


def trend(cid, points, *, captured='2026-11-29T16:00:00+00:00', **kwargs):
    return dict(community_id=cid, source='tmsf', price_type='monthly_deal_avg_latest',
                avg_price=points[-1][1], crawled_at=captured, raw_payload={
                    'tendency': {'latest_month': points[-1][0]},
                    'monthly_trend': {'ticks': [m for m, _ in points], 'line': [p for _, p in points]},
                }, **kwargs)


def test_overview_district_scopes_every_aggregate_by_verified_street(overview):
    add, query, directory = overview
    add('bj', '西兴')
    add('xs', '开发区', district='萧山')
    add('outside', '北干', district='萧山')
    add('missing', '盈丰', district='萧山')
    (directory / 'binjiang_coordinates.json').write_text(json.dumps({
        'xs': dict(longitude=120.265, latitude=30.168, formatted_address='杭州市萧山区市心路100号'),
        'outside': dict(longitude=120.28, latitude=30.245, formatted_address='杭州市萧山区宁围街道'),
    }), encoding='utf-8')
    records = [trend(cid, [('2026-11', price)], deal_count=count) for cid, price, count in
               [('bj', 60_000, 7), ('xs', 40_000, 3), ('outside', 80_000, 30), ('missing', 70_000, 20)]]
    assert query(*records) == query(*records, district='滨江')
    xs = query(*records, district='萧山')
    assert [(r['district'], r['street'], r['community_id']) for r in xs['rows']] == [('萧山', '北干', 'xs')]
    assert xs['latest_signings']['total'] == 3
    assert xs['region_trend'][0]['avg_price'] == 40_000
    assert {s['name'] for s in xs['streets']} == {'盈丰', '北干', '城厢', '闻堰'}
    assert [s['name'] for s in xs['street_trends'] if s['points']] == ['北干']
    both = query(*records, district='all')
    assert {r['community_id'] for r in both['rows']} == {'bj', 'xs'}
    assert len(both['streets']) == 8
    assert both['latest_signings']['total'] == 10
    assert both['region_trend'][0]['avg_price'] == 50_000


def test_overview_rejects_unsupported_district():
    app = FastAPI()
    app.include_router(router, prefix='/api')
    with TestClient(app) as client:
        assert client.get('/api/second-hand-overview', params={'district': '余杭'}).status_code == 422


def test_street_cards_use_one_month_and_count_each_master_once(overview):
    add, query, _ = overview
    add('a', '西兴', sids=['a-one', 'a-two'])
    add('b', '滨盛', address='杭州市滨江区西兴街道滨盛路100号')
    add('c', '长河')
    add('d', '滨盛')
    add('e', '浦沿', district='萧山')
    add('f', '浦沿', state='new_house')
    add('g', '浦沿', admitted=False)
    add('h', '浦沿')
    data = query(
        trend('a-one', [('2026-11', 60_000)], deal_count=100),
        trend('a-two', [('2026-10', 30_000), ('2026-11', 40_000)], captured='2026-11-30T16:30:00+00:00'),
        trend('b', [('2026-11', 20_000)], deal_count=2),
        trend('c', [('2026-10', 70_000)]),
        trend('d', [('2026-11', 90_000)]),
    )
    assert data['month'] == '2026-11'
    assert data['streets'] == [
        {'name': '西兴', 'month': '2026-11', 'previous_month': '2026-10',
         # 西兴签约 = a-one 100 套 + b 2 套 (b 地址含"西兴街道", 归西兴), captured 取最新 11-29。
         'current': {'avg_price': 30_000, 'community_count': 2, 'deal_count': 102, 'captured_date': '2026-11-29'},
         'previous': {'avg_price': 30_000, 'community_count': 1, 'deal_count': None, 'captured_date': None},
         'mom_percent': pytest.approx(100 / 3)},
        {'name': '长河', 'month': '2026-11', 'previous_month': '2026-10',
         'current': {'avg_price': None, 'community_count': 0, 'deal_count': None, 'captured_date': None},
         'previous': {'avg_price': 70_000, 'community_count': 1, 'deal_count': None, 'captured_date': None},
         'mom_percent': None},
        {'name': '浦沿', 'month': '2026-11', 'previous_month': '2026-10',
         'current': {'avg_price': None, 'community_count': 0, 'deal_count': None, 'captured_date': None},
         'previous': {'avg_price': None, 'community_count': 0, 'deal_count': None, 'captured_date': None},
         'mom_percent': None},
        {'name': '滨盛', 'month': '2026-11', 'previous_month': '2026-10',
         # b 的地址证据把它归入西兴, 所以滨盛无签约观测。
         'current': {'avg_price': 90_000, 'community_count': 1, 'deal_count': None, 'captured_date': None},
         'previous': {'avg_price': None, 'community_count': 0, 'deal_count': None, 'captured_date': None},
         'mom_percent': None},
    ]
    rows = {r['community_id']: r for r in data['rows']}
    assert set(rows) == {'a', 'b', 'c', 'd', 'h'}
    assert rows['a']['deal_avg_price'] == 40_000
    assert rows['a']['mom_percent'] == pytest.approx(100 / 3)
    # b's directory address carries an explicit street, so it joins 西兴 not 滨盛.
    assert rows['b']['street'] == '西兴'
    # d has no street evidence in its address; the TMSF 滨盛 area label groups it.
    assert rows['d']['street'] == '滨盛' and rows['d']['deal_month'] == '2026-11'
    assert rows['h']['deal_avg_price'] is None
    # 小区级历史走势: a 有 10 月/11 月两个点, h 无价格则无走势。
    assert rows['a']['price_trend'] == [{'month': '2026-10', 'avg_price': 30_000},
                                        {'month': '2026-11', 'avg_price': 40_000}]
    assert rows['h']['price_trend'] == []


def test_region_trend_aggregates_equal_weight_per_month(overview):
    add, query, _ = overview
    add('a', '西兴')
    add('b', '长河')
    data = query(
        trend('a', [('2026-10', 30_000), ('2026-11', 36_000)]),
        trend('b', [('2026-11', 60_000)]),
    )
    # 10 月只有 a: 均价 30000; 11 月 a+b 等权: (36000+60000)/2 = 48000
    assert data['region_trend'] == [
        {'month': '2026-10', 'avg_price': 30_000, 'community_count': 1},
        {'month': '2026-11', 'avg_price': 48_000, 'community_count': 2},
    ]
    # 四条街道线: 只含有该月数据的小区, 空街道为空序列。
    trends = {t['name']: t['points'] for t in data['street_trends']}
    assert trends['西兴'] == [{'month': '2026-10', 'avg_price': 30_000, 'community_count': 1},
                             {'month': '2026-11', 'avg_price': 36_000, 'community_count': 1}]
    assert trends['长河'] == [{'month': '2026-11', 'avg_price': 60_000, 'community_count': 1}]
    assert trends['浦沿'] == [] and trends['滨盛'] == []
    assert {t['name'] for t in data['street_trends']} == {'西兴', '长河', '浦沿', '滨盛'}


def test_street_mom_uses_only_communities_present_in_both_months(overview):
    add, query, _ = overview
    add('a', '西兴')
    add('b', '西兴')
    add('new', '西兴')
    add('c', '长河')
    data = query(
        # a 和 b 两个月都有：参与环比；new 只有本月：只参与均价，不参与环比。
        trend('a', [('2026-10', 30_000), ('2026-11', 36_000)]),
        trend('b', [('2026-10', 50_000), ('2026-11', 60_000)]),
        trend('new', [('2026-11', 90_000)]),
        # c 只有上月，环比无从谈起。
        trend('c', [('2026-10', 70_000)]),
    )
    streets = {s['name']: s for s in data['streets']}
    assert data['month'] == '2026-11'
    # 等权均价含所有本月小区：(36000+60000+90000)/3 = 62000
    assert streets['西兴']['current']['avg_price'] == 62_000
    assert streets['西兴']['current']['community_count'] == 3
    # 上月对照: a/b 两个月都有价, new 只在本月。
    assert streets['西兴']['previous']['avg_price'] == 40_000
    assert streets['西兴']['previous']['community_count'] == 2
    # 环比只用固定样本：(36000+60000)/(30000+50000)-1 = 20%
    assert streets['西兴']['mom_percent'] == pytest.approx(20.0)
    assert streets['长河']['current']['avg_price'] is None
    assert streets['长河']['previous']['avg_price'] == 70_000


def test_month_gaps_invalid_dates_and_independent_signed_counts(overview):
    add, query, _ = overview
    add('a', '长河')
    add('b', '浦沿')
    add('c', '西兴')
    data = query(
        trend('a', [('2026-09', 30_000), ('2026-10', 0), ('2026-11', 40_000),
                    ('2026-12-01', 50_000), ('2026-13', 60_000), ('2027-01', 99_000)], deal_count=0),
        dict(community_id='a', source='tmsf', price_type='counts_only', listing_count=12,
             crawled_at='2026-12-01T00:30:00+00:00'),
        trend('b', [('2026-05', 25_000), ('2026-6', 30_000)], listing_count=14),
        trend('c', [('2026-05', 25_000), ('2026-06', 30_000)]),
    )
    rows = {r['community_id']: r for r in data['rows']}
    assert rows['a'] == dict(community_id='a', community_name='住宅a', district='滨江', street='长河',
                             deal_avg_price=40_000, deal_month='2026-11', mom_percent=None,
                             deal_count=0, counts_captured_at='2026-11-29T16:00:00+00:00',
                             rent_to_sale_ratio=None, rent_sample_count=None, rent_captured_at=None,
                             rent_stale=False,
                             # 0 价与非法月份(2026-10 的 0, "2026-12-01", "2026-13")被剔除;
                             # 未来月 2027-01 因 month_gap<0 不入序列。
                             price_trend=[{'month': '2026-09', 'avg_price': 30_000},
                                          {'month': '2026-11', 'avg_price': 40_000}])
    assert rows['b']['deal_month'] is None and rows['b']['deal_count'] is None
    assert rows['c']['deal_month'] == '2026-06' and rows['c']['mom_percent'] == pytest.approx(20)


@pytest.mark.parametrize('known_count', [0, 7])
def test_partial_refresh_retains_signed_observation_without_refreshing_legacy_counts(overview, known_count):
    add, query, _ = overview
    add('a', '长河')
    first, changed, latest = '2026-09-20', '2026-11-28T10:00:00+00:00', '2026-11-29T10:00:00+00:00'
    old = trend('a', [('2026-09', 38_000)], captured=None, snapshot_date=first,
                listing_count=2, deal_count=known_count)
    partial = trend('a', [('2026-11', 45_000)], captured=changed)
    published = merge_snapshot_rows([partial], [old])
    row = query(*published)['rows'][0]
    assert row['deal_avg_price'] == 45_000
    assert row['deal_count'] == known_count
    assert row['counts_captured_at'] == first
    assert data_loader.load_price_snapshots(today=dt.date(2026, 12, 1))['a']['counts'] is None

    listing_only = trend('a', [('2026-11', 46_000)], captured=latest, listing_count=9)
    published = merge_snapshot_rows([listing_only], published)
    row = query(*published)['rows'][0]
    assert (row['deal_count'], row['counts_captured_at']) == (known_count, first)
    assert data_loader.load_price_snapshots(today=dt.date(2026, 12, 1))['a']['counts'] == {
        'listing_count': 9, 'deal_count': 0, 'captured_at': latest,
    }

    observed = trend('a', [('2026-11', 47_000)], deal_count=3)
    row = query(*merge_snapshot_rows([observed], published))['rows'][0]
    assert (row['deal_count'], row['counts_captured_at']) == (3, observed['crawled_at'])


def test_rental_ratio_reuses_only_matching_fresh_qualified_samples(overview):
    add, query, data_dir = overview
    for cid in ('a', 'b', 'c', 'd', 'e'):
        add(cid, '浦沿', rent=True)
    rent_dir = data_dir / 'rentals'
    batch_dir = rent_dir / 'runs' / 'test-run'
    batch_dir.mkdir(parents=True)
    (rent_dir / 'current.json').write_text(json.dumps(dict(version=POINTER_VERSION, run_id='test-run')))
    recent = dt.datetime.now(dt.UTC).isoformat()
    stale = (dt.datetime.now(dt.UTC) - dt.timedelta(days=31)).isoformat()

    def rent(cid, *, captured=recent, rents=(4_000, 5_000, 6_000), source='xingfuli'):
        samples = [dict(source_listing_id=str(i), rental_mode='whole', detail_fetched=True,
                        area_m2=100, monthly_rent_yuan=value, layout='2室', property_type='住宅')
                   for i, value in enumerate(rents)]
        samples += [samples[0], {**samples[0], 'source_listing_id': 'shared', 'rental_mode': 'shared'}]
        return dict(community_id=cid, source=source, source_community_id='rent-' + cid,
                    samples=samples, captured_at=captured)

    (batch_dir / 'batch.json').write_text(json.dumps({'communities': {
        'merged-old-a': rent('a'), 'b': rent('b', captured=stale), 'c': rent('c', rents=(4_000, 5_000)),
        'd': rent('d'), 'e': rent('e', source='fang'),
    }}), encoding='utf-8')
    data = query(
        *(trend(cid, [('2026-11', 40_000)]) for cid in ('a', 'b', 'c', 'e')),
        *(dict(community_id=cid, source='tmsf', price_type='listing_avg', avg_price=60_000,
               listing_count=15) for cid in ('a', 'd')),
    )
    rows = {r['community_id']: r for r in data['rows']}
    assert rows['a']['rent_to_sale_ratio'] == 800
    assert rows['a']['rent_sample_count'] == 3 and rows['a']['rent_captured_at'] == recent
    assert rows['a']['rent_stale'] is False
    # 过期样本仍计算租售比, 只标注 rent_stale=True 让前端明示旧数据。
    assert rows['b']['rent_to_sale_ratio'] == 800
    assert rows['b']['rent_stale'] is True
    for cid, count, captured, stale in [('c', 2, recent, False), ('d', 3, recent, False), ('e', None, None, False)]:
        assert rows[cid]['rent_to_sale_ratio'] is None
        assert rows[cid]['rent_sample_count'] == count
        assert rows[cid]['rent_captured_at'] == captured
        assert rows[cid]['rent_stale'] is stale
    # 区域汇总：只有有租售比的小区进中位数，过期样本计入但只体现在 stale_count
    assert data['rent_summary'] == {'median_ratio': 800, 'sample_count': 2, 'stale_count': 1}


def test_monthly_totals_group_by_capture_month_and_compute_mom(overview):
    add, query, _ = overview
    add('a', '西兴')
    add('b', '长河')
    # a: 10月采集到 5 套, 同月再次采集 8 套(取最新), 11月采集到 3 套
    # b: 只有 11 月采集到 0 套(真实的零)
    data = query(
        trend('a', [('2026-11', 40_000)], captured='2026-10-15T10:00:00+00:00', deal_count=5),
        trend('a', [('2026-11', 41_000)], captured='2026-10-20T10:00:00+00:00', deal_count=8),
        trend('a', [('2026-11', 42_000)], captured='2026-11-10T10:00:00+00:00', deal_count=3),
        trend('b', [('2026-11', 50_000)], captured='2026-11-11T10:00:00+00:00', deal_count=0),
    )
    # 只有最新观测月出现在 latest_signings; 10 月只作为环比基数, 不再单独展示
    assert data['latest_signings'] == {'month': '2026-11', 'total': 3,
                                       'mom_percent': pytest.approx((3 / 8 - 1) * 100),
                                       'captured_date': '2026-11-11'}
    # 签约趋势按采集月升序; 同月多次采集取最新窗口值, 0 套是真实观测保留
    assert data['signings_trend'] == [
        {'month': '2026-10', 'total': 8, 'captured_date': '2026-10-20'},
        {'month': '2026-11', 'total': 3, 'captured_date': '2026-11-11'},
    ]


def test_monthly_totals_retained_counts_and_gap_months(overview):
    add, query, _ = overview
    add('a', '西兴')
    add('b', '长河')
    first = '2026-09-20'
    old = trend('a', [('2026-09', 38_000)], captured=None, snapshot_date=first, deal_count=12)
    partial = trend('a', [('2026-11', 45_000)], captured='2026-11-28T10:00:00+00:00')
    # a 的 9 月观测被部分刷新保留(retained_deal_count), 仍应计入 9 月总量
    published = merge_snapshot_rows([partial], [old])
    data = query(
        *published,
        trend('b', [('2026-11', 50_000)], captured='2026-11-20T10:00:00+00:00', deal_count=4),
    )
    # 只有最新观测月出现在 latest_signings; 9 月只作为环比基数(此处无相邻观测, 环比为空)
    assert data['latest_signings'] == {'month': '2026-11', 'total': 4, 'mom_percent': None,
                                       'captured_date': '2026-11-20'}
    # 缺月(10 月无观测)不补零, 趋势里跳过
    assert data['signings_trend'] == [
        {'month': '2026-09', 'total': 12, 'captured_date': '2026-09-20'},
        {'month': '2026-11', 'total': 4, 'captured_date': '2026-11-20'},
    ]


def test_empty_directory_has_no_latest_signings(overview):
    _, query, _ = overview
    data = query()
    assert data['latest_signings'] is None
    assert data['rows'] == [] and data['month'] is None


def test_empty_directory_keeps_four_empty_cards(overview):
    _, query, _ = overview
    empty_month = {'avg_price': None, 'community_count': 0, 'deal_count': None, 'captured_date': None}
    assert query() == {'month': None, 'rows': [], 'streets': [
        {'name': street, 'month': None, 'previous_month': None,
         'current': dict(empty_month), 'previous': dict(empty_month), 'mom_percent': None}
        for street in ('西兴', '长河', '浦沿', '滨盛')
    ], 'latest_signings': None, 'signings_trend': [], 'rent_summary': None, 'region_trend': [], 'street_trends': [
        {'name': street, 'points': []} for street in ('西兴', '长河', '浦沿', '滨盛')
    ]}
