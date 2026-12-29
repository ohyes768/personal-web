"""Choose one confirmed rental provider per community without mixing snapshots."""

# 唯一当前租金来源。房天下已退役，历史关联仍可读取，但不再参与当前采集与统计。
CURRENT_RENTAL_PROVIDER = 'xingfuli'


def rejected_rental_communities(db):
    """Keep unrelated source unlinks out of rental-source vetoes."""
    return {row[0] for row in db.execute(
        "SELECT DISTINCT r.cid FROM rejected r JOIN sources s ON s.id=r.rid "
        "WHERE s.source IN ('fang','xingfuli')")}


def rental_region_conflicts(community, source):
    """Apply the same district veto to current, proposed and historical bindings."""
    from src.core.boundary import xiaoshan_street
    from src.services.xingfuli_discovery import address_district

    district = (community.get('district') or '').strip().removesuffix('区')
    api_area = (source.get('district') or '').strip().removesuffix('区')
    address_area = address_district(source.get('platform_address') or source.get('address'))
    conflicts = []
    if address_area and district and address_area.removesuffix('区') != district:
        conflicts.append(f'平台地址位于{address_area}，与目录区域{district}不一致')
    if api_area and district and api_area != district:
        conflicts.append(f'平台区域为{api_area}，与目录区域{district}不一致')
    lng, lat = source.get('longitude'), source.get('latitude')
    positioned = source.get('coordinate_system') == 'gcj02' and lng is not None and lat is not None
    if district == '萧山':
        from src.core.coverage import XIAOSHAN_STREET_PATTERN
        target = community.get('coverage_street')
        if not target and community.get('coordinate_system') == 'gcj02':
            target = xiaoshan_street(community.get('longitude'), community.get('latitude'))
        street = xiaoshan_street(lng, lat) if positioned else None
        address = source.get('platform_address') or source.get('address') or ''
        if target and (street and target != street or any(s != target for s in XIAOSHAN_STREET_PATTERN.findall(address))):
            conflicts.append(f'平台位置与目录{target}街道不一致')
        if positioned and not street:
            conflicts.append('平台位置不在萧山接壤街道内')
        elif not positioned and not (api_area or address_area):
            conflicts.append('缺少可核实的萧山区域证据')
    return conflicts


def active_sources(registry, *, include_conflicts=False):
    """当前可采集的租金来源：只认幸福里且社区必须有效。

    历史房天下关联保留在台账里但不参与当前采集，因此不会与幸福里竞争同一个小区。
    """
    selected = {}
    communities = {c['community_id']: c for c in registry.communities()}
    sources = registry.sources()
    if not include_conflicts:
        xs = {r['community_id'] for r in sources
              if r['source'] == CURRENT_RENTAL_PROVIDER and r['status'] == 'matched'
              and (communities.get(r.get('community_id'), {}).get('district') or '').removesuffix('区') == '萧山'}
        if xs:
            from src.services.rental_reference.association import eligible_communities
            eligible = {c['community_id']: c for c in eligible_communities(registry)[0]}
            communities = {cid: eligible[cid] if cid in xs else c for cid, c in communities.items()
                           if cid not in xs or cid in eligible}
    for row in sources:
        if row['source'] != CURRENT_RENTAL_PROVIDER:
            continue
        if (row['status'] != 'matched'
                or row.get('community_id') not in communities):
            continue
        cid = row['community_id']
        if not include_conflicts and rental_region_conflicts(communities[cid], row):
            continue
        previous = selected.get(cid)
        if previous and previous['source'] == row['source']:
            raise ValueError('同一小区有多个有效租金来源，请先核对关联')
        selected[cid] = row
    return selected


def same_source(entry, source, sid):
    """来源身份必须显式匹配；缺 provider 的旧快照不得当作幸福里复用。"""
    if source != CURRENT_RENTAL_PROVIDER:
        return False
    return bool(entry and entry.get('source') == CURRENT_RENTAL_PROVIDER
                and entry.get('source_community_id') == sid)


def source_url(record):
    if record.get('source') == CURRENT_RENTAL_PROVIDER:
        from src.services.xingfuli_rentals import list_url
        return list_url(record.get('seed_listing_id'))
    raise ValueError(f"unsupported rental source: {record.get('source')!r}")
