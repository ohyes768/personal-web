"""Residential admission is independent of source identity and collection eligibility."""
import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path

from src.services.community_address import effective_address
from src.services.community_market import position_evidence_view, project_view
from src.services.tmsf_property_type import effective_market_state
from src.services.community_listing import listing_gate
from src.services.community_enrichment import source_position, qualified_address

from src.core.boundary import is_in_scope, is_in_xiaoshan_border, xiaoshan_street
from src.services.community_filters import is_real_community
from src.services.community_registry import dump, now
from src.services.residential_classifier import RESIDENTIAL_TYPES, classify_sources


def property_facts(data_dir):
    path = Path(data_dir) / 'property_types.json'
    if not path.exists():
        return {}
    report = json.loads(path.read_text(encoding='utf-8-sig'))
    return {str(k): v for k, v in report.items() if isinstance(v, dict)} if isinstance(report, dict) else {}


def effective_type(records, facts):
    for record in records:
        if record['source'] == 'tmsf':
            prop = record.get('property_type')
            if not record.get('property_type_checked_at') and not prop and record.get('source_kind') != 'project':
                prop = facts.get(record['source_id'], {}).get('property_type')
            if prop in RESIDENTIAL_TYPES:
                return prop
    return '住宅'  # A consistent residential classification uses the common label.


def migrate_admission(store, data_dir):
    """One-time, backed-up initialization of existing masters; no new auto admissions."""
    with store.db() as db:
        if db.execute("SELECT 1 FROM meta WHERE key='admission_schema_version'").fetchone():
            return
    backup = Path(data_dir) / 'directory-backup' / 'community_registry-before-admission.sqlite3'
    backup.parent.mkdir(exist_ok=True)
    if not backup.exists():
        with sqlite3.connect(store.path) as source, sqlite3.connect(backup) as target:
            source.backup(target)
    facts = property_facts(data_dir)
    with store.db() as db:
        if db.execute("SELECT 1 FROM meta WHERE key='admission_schema_version'").fetchone():
            return
        for row in db.execute('SELECT * FROM communities'):
            if db.execute('SELECT 1 FROM community_admission WHERE cid=?', (row['id'],)).fetchone():
                continue
            records = [store._source(r) for r in db.execute("SELECT * FROM sources WHERE cid=? AND status='matched'", (row['id'],))]
            classification = classify_sources(records, facts)
            state = 'admitted' if classification == 'residential' else 'excluded' if classification == 'non_residential' else 'pending'
            if row['deleted'] or row['merged_to']:
                state = 'excluded'
            value = dict(state=state, decision_kind='migration', property_type=effective_type(records, facts) if state == 'admitted' else None,
                         revision=1, auto_review_locked=bool(row['deleted']), reason='旧主档用途证据初始化',
                         evidence=records, decided_at=now(), rule_version='admission-migration-v1')
            db.execute('INSERT INTO community_admission VALUES (?,?)', (row['id'], dump(value)))
            store._event(db, row['id'], 'admission_migration', {'admission': value})
        db.execute("INSERT INTO meta VALUES ('admission_schema_version','1')")


def map_status(community, admission, coordinate=None, *, drop_ids=()):
    if community.get('deleted') or community.get('merged_to'):
        return 'inactive'
    if admission['state'] != 'admitted':
        return 'not_admitted'
    if community['community_id'] in drop_ids:
        return 'merged_duplicate'
    if not is_real_community(community):
        return 'check_name'
    coordinate = coordinate or community
    if coordinate.get('coordinate_conflict'):
        return 'check_coordinates'
    lng, lat = coordinate.get('longitude'), coordinate.get('latitude')
    if lng is None or lat is None:
        return 'missing_coordinates'
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in (lng, lat)):
        return 'check_coordinates'
    if not (-180 <= lng <= 180 and -90 <= lat <= 90):
        return 'check_coordinates'
    address = coordinate.get('formatted_address', community.get('address')) or ''
    district = (community.get('district') or '').removesuffix('区')
    if district == '滨江' and '滨江区' not in address:
        return 'check_coordinates'
    if district == '萧山' and ('萧山区' not in address or not is_in_xiaoshan_border(lng, lat)):
        return 'check_coordinates'
    if '滨江区' not in address and '萧山区' not in address:
        return 'check_coordinates'
    if coordinate.get('coordinate_system', community.get('coordinate_system', 'gcj02')) != 'gcj02':
        return 'check_coordinates'
    return 'displayed' if is_in_scope(lng, lat) else 'outside_scope'


def read_coordinates(data_dir):
    # A damaged legacy geocoder export must not hide registry-backed positions.
    try:
        data = json.loads((Path(data_dir) / 'binjiang_coordinates.json').read_text(encoding='utf-8-sig'))
    except (FileNotFoundError, UnicodeError, json.JSONDecodeError):
        return {}
    return {key: value for key, value in data.items() if isinstance(value, dict)} if isinstance(data, dict) else {}


def _coverage_street(coordinate):
    if not coordinate or coordinate.get('coordinate_conflict') or coordinate.get('coordinate_system', 'gcj02') != 'gcj02':
        return None
    lng, lat = coordinate.get('longitude'), coordinate.get('latitude')
    if not all(type(v) in (int, float) and math.isfinite(v) for v in (lng, lat)):
        return None
    return xiaoshan_street(lng, lat)


def community_views(store, data_dir, *, deleted=False, coordinates=None, drop_ids=()):
    if coordinates is None:
        coordinates = read_coordinates(data_dir)
    facts = property_facts(data_dir)
    # One consistent read transaction; opening one connection per master slows inventory queries.
    with store.db() as db:
        sources = [store._source(r) for r in db.execute('SELECT * FROM sources ORDER BY source,sid')]
        communities = [store._community(r) for r in db.execute('SELECT * FROM communities WHERE deleted=? AND merged_to IS NULL ORDER BY id', (int(deleted),))]
        from src.services.directory_policy import enabled
        directory_mode = enabled(db)
        admissions = {r['cid']: json.loads(r['payload']) for r in db.execute('SELECT * FROM community_admission')}
    return _project_views(store, communities, sources, admissions, directory_mode, facts, coordinates, drop_ids)


def _project_views(store, communities, sources, admissions, directory_mode, facts, coordinates, drop_ids):
    matched = defaultdict(list)
    for record in sources:
        if record['status'] == 'matched':
            matched[record['community_id']].append(record)
    result = []
    for community in communities:
        cid = community['community_id']
        coordinate = coordinates.get(cid)
        if community.get('longitude') is not None and community.get('latitude') is not None:
            coordinate = {**community, 'formatted_address': community.get('geographic_address') or community.get('address', '')}
        records = matched[cid]
        district = (community.get('district') or '').removesuffix('区')
        if community.get('longitude') is None and community.get('latitude') is None:
            # A rental or auction may have its own point. It cannot establish
            # the administrative street of the master community.
            location_records = records
            if district == '萧山':
                location_records = [r for r in records if r.get('source') in {'tmsf', 'amap'}
                                    and (r.get('district') or '').removesuffix('区') == district]
            point = source_position(community, location_records)
            if point:
                community = {**community, **point}
                coordinate = {**point, 'formatted_address': qualified_address(effective_address(community.get('address'), records), (community.get('district') or '').removesuffix('区'))}
                community['position_formatted_address'] = coordinate['formatted_address']
        # Detail pages often give street text without repeating the district. A
        # separately parsed district from that same page can qualify the position.
        actual_address = effective_address(community.get('address'), records)
        if coordinate and any(r.get('address_district') == district and
                              r.get('address') == actual_address for r in records):
            coordinate = {**coordinate, 'formatted_address': qualified_address(actual_address, district)}
            community['position_formatted_address'] = coordinate['formatted_address']
        markets = {effective_market_state(r) for r in records if effective_market_state(r) in {'new_house', 'second_hand'}}
        # Newhouse evidence dominates the single-value projection; sold-out projects
        # re-enter second_hand through effective_market_state. Conflict stays visible.
        if 'new_house' in markets:
            market = 'new_house'
        elif 'second_hand' in markets:
            market = 'second_hand'
        else:
            market = 'unknown'
        admission = admissions.get(cid, store.pending_admission())
        classification = classify_sources([r for r in records if r['source'] == 'tmsf'] if directory_mode else records, facts)
        # Existing migrated/automatic admissions lose display eligibility on new conflicting evidence.
        conflict = admission['state'] == 'admitted' and classification != 'residential'
        effective_admission = admission
        if conflict and admission['decision_kind'] != 'manual':
            effective_admission = {**admission, 'state': 'pending'}
        address = effective_address(community.get('address'), records)
        from src.services.community_address import admission_address
        address_info = admission_address(community, records) if directory_mode else None
        if address_info and address_info['valid']:
            address = address_info['value']
            if coordinate:
                coordinate = {**coordinate, 'formatted_address': qualified_address(address, district)}
        listing_state, listing_reason = listing_gate(records, community)
        if listing_state and admission['state'] != 'excluded':
            effective_admission = {**effective_admission, 'state': listing_state}
        if not address:
            effective_admission = {**effective_admission, 'state': 'excluded'}
        prop = None
        if effective_admission['state'] == 'admitted':
            prop = admission.get('property_type') if admission['decision_kind'] == 'manual' else effective_type(records, facts)
        policy = {}
        if directory_mode:
            from src.services.directory_policy import eligibility
            policy = eligibility(community, records, facts, admission)
            effective_admission = {**effective_admission, 'state': policy['admission_state']}
            prop = policy['effective_property_type']
        street = _coverage_street(coordinate) if district == '萧山' else None
        if district == '萧山' and not street and effective_admission['state'] == 'admitted':
            # V1 admits before location. Keep the stored decision and allow POI
            # lookup, but never expose an unverified or out-of-scope residence.
            effective_admission = {**effective_admission, 'state': 'excluded'}
            prop = None
            policy.update(admission_state='excluded', qualification='coverage_pending', facts_state='incomplete',
                          exclusion_reason='请核实小区位置是否位于萧山接壤街道', effective_property_type=None)
            if 'workflow_state' in policy:
                policy['workflow_state'] = 'pending'
        result.append({**community, 'coverage_street': street, 'address': address, 'address_missing': not bool(address), 'exclusion_reason': '缺少有效地址' if not address else listing_reason, 'admission': admission, 'admission_state': effective_admission['state'],
                       'source_address': community.get('address'), 'address_evidence': address_info,
                       'admission_conflict': conflict, 'residential_state': classification,
                       'effective_property_type': prop,
                       'position_formatted_address': (coordinate or {}).get('formatted_address'),
                       'market_state': market, 'market_state_conflict': len(markets) > 1,
                       'project': project_view(records), 'position_evidence': position_evidence_view(community, records, coordinate),
                       'map_status': map_status(community, effective_admission, coordinate, drop_ids=drop_ids), **policy})
    return result
