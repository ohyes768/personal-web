"""小区签约价详情（只读）。

前端价格详情页的数据来源。与 `/second-hand-overview` 共用 `price_series` 的
解析口径，保证卡片、弹窗和详情页展示的是同一套月度签约均价。

契约要点:
- `available=false` 但 HTTP 200：该小区在台账里存在、只是没有任何有效签约
  月度点，不是错误。前端据此显示"暂无历史月度数据"，同时仍用 `reference`
  展示当前价格依据。
- 无有效当前签约价时不借挂牌价冒充；挂牌只作为 `reference.kind='listing'`
  如实标注来源，`records` 不会因此凭空多出月度点。
- 合并来源小区按主小区 id 查询时，把 fallback 成员的月度序列并进来（与
  `/communities` 的价格借用规则一致），否则主卡片有价、详情页却空白。
- `reference.month` 缺失时保持 null，绝不用采集日期顶替所属月份。
"""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP
from statistics import median

from src.services import community_filters, price_policy
from src.services.community_registry import existing_registry
from src.services.data_loader import get_data_paths, load_communities, load_price_snapshots
from src.services.price_series import community_signed_series


def _rounded(value):
    return int(Decimal(str(value)).quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def _captured(entry: dict) -> tuple[str | None, str | None]:
    captured = entry.get('captured_at') or None
    return captured, ((captured or '')[:10] or None)


def _reference(price_block):
    """当前价格依据：签约优先；挂牌兜底时 kind='listing'，前端必须分开标注。"""
    if not isinstance(price_block, dict):
        return None
    deal, listing = price_block.get('deal'), price_block.get('listing')
    if isinstance(deal, dict) and deal.get('price'):
        chosen, kind = deal, 'signed'
    elif isinstance(listing, dict) and listing.get('price'):
        chosen, kind = listing, 'listing'
    else:
        return None
    captured, captured_date = _captured(chosen)
    return {
        'kind': kind,
        'unit_price_yuan': chosen.get('price'),
        'month': chosen.get('month') if kind == 'signed' else None,
        'captured_at': captured,
        'captured_date': captured_date,
        'source_url': chosen.get('source_url') or None,
        'stale': chosen.get('stale') is True,
    }


def _history_deal(price_block):
    """过期签约（成交月份超 6 个月）单独返回，供详情页标"历史参考"。"""
    if not isinstance(price_block, dict):
        return None
    entry = price_block.get('history_deal')
    if not isinstance(entry, dict) or not entry.get('price'):
        return None
    captured, captured_date = _captured(entry)
    return {
        'unit_price_yuan': entry.get('price'),
        'month': entry.get('month'),
        'captured_at': captured,
        'captured_date': captured_date,
        'source_url': entry.get('source_url') or None,
        'stale': entry.get('stale') is True,
    }


def _lookup_ids(community_id: str) -> list[str]:
    """查询 id 序列：主小区 + 合并组里它借用的 fallback 成员。"""
    for group in community_filters.COMMUNITY_MERGE_GROUPS:
        if group['primaryId'] == community_id:
            return [community_id, group['fallbackId']]
    return [community_id]


def load_signed_history(community_id: str, *, price_path=None, today=None) -> dict:
    """月度签约均价序列 + 价格依据；小区不存在时抛 KeyError（路由转 404）。"""
    price_path = price_path or get_data_paths()['price_snapshots']
    registry = existing_registry(price_path.parent, read_only=True)
    # 台账存在时先校验小区身份；纯 JSON 历史部署不做存在性校验。
    community_name = None
    if registry is not None:
        by_id = {c['community_id']: c for c in registry.communities()}
        if community_id not in by_id:
            raise KeyError(community_id)
        community_name = by_id[community_id].get('community_name')
    else:
        community_name = next((c.get('community_name') for c in load_communities()
                               if str(c.get('community_id')) == community_id), None)

    today_date = price_policy.shanghai_today(today)
    snapshots = load_price_snapshots(price_path, today=today)
    lookup_ids = _lookup_ids(community_id)

    # 台账存在时快照 id 须归一到内部 id；无台账时快照 id 即内部 id。
    owners = _owners(registry, lookup_ids)
    series = community_signed_series(price_path, today=today_date, owners=owners,
                                     allowed=set(lookup_ids))
    merged: dict[str, float] = {}
    for cid in lookup_ids:
        for month, (_, price) in series.get(cid, {}).items():
            merged.setdefault(month, price)

    records = [{'month': month, 'unit_price_yuan': _rounded(merged[month])}
               for month in sorted(merged, reverse=True)]
    prices = [entry['unit_price_yuan'] for entry in records]
    # 价格依据与月度序列同源借用：主小区没快照时用 fallback 成员的那一条，
    # 否则卡片有价、详情页却显示"暂无当前价格"，同一小区两处口径打架。
    # 主小区只有挂牌、成员有签约时，签约优先（与 _reference 的选价口径一致）。
    blocks = [snapshots[cid] for cid in lookup_ids if isinstance(snapshots.get(cid), dict)]
    block = next((b for b in blocks if isinstance(b.get('deal'), dict) and b['deal'].get('price')),
                 blocks[0] if blocks else None)
    return {
        'community_id': community_id,
        'community_name': community_name,
        'available': bool(records),
        'as_of': today_date.isoformat(),
        'reference': _reference(block),
        'history_deal': _history_deal(block),
        'records': records,
        'stats': {
            'month_count': len(records),
            'latest_month': records[0]['month'] if records else None,
            'earliest_month': records[-1]['month'] if records else None,
            'median_unit_price_yuan': _rounded(median(prices)) if prices else None,
        },
    }


def _owners(registry, lookup_ids) -> dict[str, str]:
    """TMSF 来源 id → 内部小区 id，只映射本次要查的小区。

    无台账时返回空表，`community_signed_series` 按快照 id 直通。
    """
    if registry is None:
        return {}
    wanted = set(lookup_ids)
    owners = {}
    for record in registry.sources():
        if (record.get('source') == 'tmsf' and record.get('status') == 'matched'
                and record.get('source_kind') == 'community'
                and record.get('community_id') in wanted):
            owners[str(record['source_id'])] = record['community_id']
    return owners
