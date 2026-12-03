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

    def query(*records):
        write_jsonl(tmp_path / 'price_snapshots.jsonl', list(records))
        app = FastAPI()
        app.include_router(router, prefix='/api')
        with TestClient(app) as client:
            response = client.get('/api/second-hand-overview')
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
        trend('d', [('2026-12', 90_000)]),
    )
    assert data['month'] == '2026-11'
    assert data['streets'] == [
        {'name': '西兴', 'avg_price': 30_000, 'community_count': 2},
        {'name': '长河', 'avg_price': None, 'community_count': 0},
        {'name': '浦沿', 'avg_price': None, 'community_count': 0},
        {'name': '滨盛', 'avg_price': 20_000, 'community_count': 1},
    ]
    rows = {r['community_id']: r for r in data['rows']}
    assert set(rows) == {'a', 'b', 'c', 'd', 'h'}
    assert rows['a']['deal_avg_price'] == 40_000
    assert rows['a']['mom_percent'] == pytest.approx(100 / 3)
    # b's directory address carries an explicit street, so it joins 西兴 not 滨盛.
    assert rows['b']['street'] == '西兴'
    # d has no street evidence in its address; the TMSF 滨盛 area label groups it.
    assert rows['d']['street'] == '滨盛' and rows['d']['deal_month'] == '2026-12'
    assert rows['h']['deal_avg_price'] is None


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
    assert rows['a'] == dict(community_id='a', community_name='住宅a', street='长河',
                             deal_avg_price=40_000, deal_month='2026-11', mom_percent=None,
                             deal_count=0, counts_captured_at='2026-11-29T16:00:00+00:00',
                             rent_to_sale_ratio=None, rent_sample_count=None, rent_captured_at=None)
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
    for cid, count, captured in [('b', 3, stale), ('c', 2, recent), ('d', 3, recent), ('e', None, None)]:
        assert rows[cid]['rent_to_sale_ratio'] is None
        assert rows[cid]['rent_sample_count'] == count
        assert rows[cid]['rent_captured_at'] == captured


def test_empty_directory_keeps_three_empty_cards(overview):
    _, query, _ = overview
    assert query() == {'month': None, 'rows': [], 'streets': [
        {'name': street, 'avg_price': None, 'community_count': 0} for street in ('西兴', '长河', '浦沿', '滨盛')
    ]}
