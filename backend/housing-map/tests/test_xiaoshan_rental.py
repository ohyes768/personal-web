"""Offline tests for Xiaoshan source matching and rental projection."""
import json

import pytest

from src.services.community_registry import CommunityRegistry
from src.services.directory_policy import KEY, VERSION
from src.services.rental_reference.association import eligible_communities
from src.services.rental_reference.matching import source_reviews
from src.services.rental_reference.providers import active_sources
from src.services.rental_reference.refresh import RentalRefreshService, load_verified_mappings
from src.services.rental_reference.xingfuli_sources import evaluate
from src.services.xingfuli_pilots import preview
from tests.test_rental_probe import FakeDiscovery, TOTAL_ID, SEED, homepage, run, service


def catalog(path, directory=True):
    reg = CommunityRegistry(path / 'community_registry.sqlite3')
    reg.create('测试花园', community_id='c1', address='杭州市萧山区金城路1号', district='萧山')
    item = reg.ingest(dict(source='tmsf', source_id='t', name='测试花园', district='萧山',
                           address='杭州市萧山区金城路1号', property_type='住宅',
                           listing_count=3, market_state='second_hand'))
    reg.associate(item['id'], 'c1')
    if directory:
        with reg.db() as db:
            db.execute('INSERT INTO meta VALUES (?,?)', (KEY, VERSION))
    return reg


def locate(path, x=120.265, y=30.168):
    (path / 'binjiang_coordinates.json').write_text(json.dumps({
        'c1': dict(longitude=x, latitude=y, formatted_address='杭州市萧山区金城路1号')
    }), encoding='utf8')


@pytest.mark.parametrize('directory', [True, False])
def test_discovery_binding_and_refresh_require_current_location(tmp_path, directory):
    reg = catalog(tmp_path, directory)
    assert not eligible_communities(reg)[0]
    locate(tmp_path)
    task, = source_reviews(reg)
    assert (task['district'], task['coverage_street']) == ('萧山', '北干')
    facts = dict(homepage(address='杭州市萧山区金城路1号'), district='萧山区', longitude=120.265, latitude=30.168)
    fake = FakeDiscovery(search={'测试花园': {TOTAL_ID: '测试花园'}}, homepages={TOTAL_ID: facts},
                         owners={SEED: TOTAL_ID}, lists={SEED: TOTAL_ID})
    run(service(reg, fake, tmp_path))
    assert active_sources(reg)['c1']['district'] == '萧山'
    mappings = tmp_path / 'rental_community_mappings.json'
    assert load_verified_mappings(mappings) == [(TOTAL_ID, 'c1')]
    refresh = RentalRefreshService(tmp_path / 'rentals', mappings, delay=0)
    assert refresh.continuation_count() == 1
    locate(tmp_path, 120.28, 30.245)
    assert refresh.continuation_count() == 0
    assert load_verified_mappings(mappings) == []
    assert not active_sources(reg)
    assert active_sources(reg, include_conflicts=True)['c1']['source_id'] == TOTAL_ID


@pytest.mark.parametrize('changes', [
    dict(longitude=120.246, latitude=30.238), dict(address='萧山区宁围街道金城路1号'),
    dict(district='滨江区'), dict(address='浙江省杭州市滨江区金城路1号'),
    dict(longitude=120.28, latitude=30.245), dict(longitude=None, latitude=None, address='', district=''),
])
def test_same_name_cannot_override_regional_conflict(tmp_path, changes):
    reg = catalog(tmp_path)
    locate(tmp_path)
    community, = eligible_communities(reg)[0]
    facts = dict(homepage(address='杭州市萧山区金城路1号'), district='萧山区', longitude=120.265, latitude=30.168)
    facts.update(changes)
    result = evaluate(community, facts, allow_name_only=True, allow_partial_name=True)
    assert result['conflicts'] and not result['selectable'] and not result['strong']
    row = reg.ingest(dict(source='xingfuli', source_id='7', auto_association_disabled=True, **facts))
    with pytest.raises(ValueError):
        reg.associate(row['id'], 'c1')


def test_pilot_must_match_known_district(tmp_path):
    reg = catalog(tmp_path, False)
    locate(tmp_path)
    reg.update('c1', name='风雅钱塘', aliases=[], address='月明路1076号')
    assert preview(reg)[0]['status'] == 'unverified'


def test_yingfeng_point_allows_legacy_ningwei_rental_address(tmp_path):
    reg = catalog(tmp_path)
    locate(tmp_path, 120.246, 30.238)
    community, = eligible_communities(reg)[0]
    assert community['coverage_street'] == '盈丰'
    facts = dict(homepage(address='杭州市萧山区宁围街道市心北路1号'), district='萧山区',
                 longitude=120.246, latitude=30.238)
    allowed = evaluate(community, facts, allow_name_only=True, allow_partial_name=True)
    assert not allowed['conflicts'] and allowed['selectable'] and allowed['strong']
    # Without a verified 盈丰 point, a 宁围 address still conflicts.
    unlocated = evaluate(community, {**facts, 'longitude': None, 'latitude': None},
                         allow_name_only=True, allow_partial_name=True)
    assert unlocated['conflicts'] and not unlocated['selectable']
    # Unrelated streets still conflict even with an 盈丰 point.
    other_street = evaluate(community, {**facts, 'address': '杭州市萧山区蜀山街道市心北路1号'},
                            allow_name_only=True, allow_partial_name=True)
    assert other_street['conflicts'] and not other_street['selectable']
