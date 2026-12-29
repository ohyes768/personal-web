"""租售比历史回放（只读）：历史租金 run + 当时点签约价重建曲线。

口径（12-14 任务 PRD，与当前页一致）:
- 租金样本取每个历史 run 自己的 samples（runs/<run_id>/batch.json 旧 run
  不清理 → 可回放），按 90–144㎡、全部房型合并口径重算（与
  CommunityRentalMetrics 相同的 select_valid + group_stats 管线）。
- 售价取 published_at 之前采集的最新签约快照的最新月度点（复用
  auction_discount 的快照索引与合并组借价规则）；无可用签约价的 run
  跳过不插值。
- 样本 <3 或售价超过 30 天时效的点保留但打 degraded 标记，不静默丢弃。

本模块不做任何写操作，也不触发采集。
"""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
from statistics import median

from src.services.auction_discount import SnapshotIndex, median_reference, signed_price_before
from src.services.rental_reference.statistics import (
    MIN_GROUP_SAMPLES, STALE_AFTER, area_band_for, parse_utc, select_valid,
)
from src.services.rental_reference.storage import POINTER_VERSION

RENTAL_BAND = '90to144'  # 与 CommunityRentalMetrics 的展示口径一致


def _round(value, digits=2):
    return round(value, digits) if value is not None else None


def _load_runs(rentals_dir: Path, community_id: str, *, mapping=None):
    """(published_at, samples) 升序列表；单个 run 文件损坏跳过，不拖垮整条曲线。"""
    runs_dir = Path(rentals_dir) / 'runs'
    if not runs_dir.exists():
        return []
    entries = []
    for run_dir in sorted(runs_dir.iterdir()):
        if not run_dir.is_dir():
            continue
        try:
            payload = json.loads((run_dir / 'batch.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if not isinstance(payload, dict) or payload.get('version') != POINTER_VERSION:
            continue
        published = parse_utc(payload.get('published_at'))
        if published is None:
            continue
        communities = payload.get('communities')
        entry = communities.get(community_id) if isinstance(communities, dict) else None
        if not isinstance(entry, dict) or not isinstance(entry.get('samples'), list):
            continue
        if mapping:
            from src.services.rental_reference.providers import same_source
            if not same_source(entry, mapping['source'], mapping['source_id']):
                continue
        entries.append((published, payload['published_at'], entry['samples']))
    entries.sort(key=lambda item: item[0])
    return entries


def load_yield_history(community_id: str, *, rentals_dir, price_path, today=None) -> dict:
    """小区租售比历史点序列；小区不存在抛 KeyError（路由转 404）。"""
    from src.services.community_registry import existing_registry
    from src.services.data_loader import load_communities

    registry = existing_registry(price_path.parent, read_only=True)
    mapping = None
    if registry is not None:
        community = next((c for c in registry.communities() if c['community_id'] == community_id), None)
        if not community:
            raise KeyError(community_id)
        if (community.get('district') or '').removesuffix('区') == '萧山':
            from src.services.rental_reference.providers import active_sources
            mapping = active_sources(registry).get(community_id)
            if not mapping:
                return {'community_id': community_id, 'available': False, 'points': []}
    elif community_id not in {str(c.get('community_id')) for c in load_communities()}:
        raise KeyError(community_id)

    index = SnapshotIndex(price_path)
    points = []
    for published, published_at, samples in _load_runs(rentals_dir, community_id, mapping=mapping):
        valid, _audit = select_valid(samples)
        rows = [row for row in valid if area_band_for(row.get('area_m2')) == RENTAL_BAND]
        if not rows:
            continue  # 该 run 没有 90–144㎡ 样本，不产出空点
        unit_rent = (median([row['monthly_rent_yuan'] / row['area_m2'] for row in rows])
                     if len(rows) >= MIN_GROUP_SAMPLES else median_reference(rows))
        sale = signed_price_before(index, community_id, published)
        if sale is None or not unit_rent or unit_rent <= 0:
            continue  # 无可用签约价或无租金参考的 run 跳过，不插值
        sale_price, sale_month, sale_captured = sale
        degraded = []
        if len(rows) < MIN_GROUP_SAMPLES:
            degraded.append('insufficient_samples')
        sale_captured_dt = parse_utc(sale_captured)
        if sale_captured_dt is not None and published - sale_captured_dt > STALE_AFTER:
            degraded.append('stale_sale_price')
        points.append({
            'date': published_at,
            'rent_to_sale_ratio': _round(sale_price / unit_rent, 1),
            'annualized_gross_yield_pct': _round(unit_rent * 12 / sale_price * 100, 3),
            'sample_count': len(rows),
            'sale_price_yuan': int(round(sale_price)),
            'sale_month': sale_month,
            'sale_captured_at': sale_captured,
            'degraded': degraded or None,
        })
    return {'community_id': community_id, 'available': bool(points), 'points': points}
