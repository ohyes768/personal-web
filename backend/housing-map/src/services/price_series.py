"""签约价月度序列的唯一解析实现。

`second_hand_overview`（全览页）与 `signed_history`（小区价格详情页）都必须
按同一口径从价格快照里取月度签约均价，否则两处会算出不同的成交走势。这里
抽出两块共用逻辑:

- `record_points`: 单条快照记录 → (月份, 均价) 点序列。优先 monthly_trend
  (ticks/line 等长才算有效)，旧快照退回 tendency.latest_month + avg_price。
- `community_signed_series`: 按 (小区, 月份) 聚合并保留每次采集的排序键，
  同一月份多次采集取最新那次；未来月份与非法价格一律丢弃，不插值不编造。
"""

from __future__ import annotations

import math
import re
from collections import defaultdict

from src.services import price_policy
from src.services.data_loader import read_second_hand_price_records

MONTH_KEY = re.compile(r'[0-9]{4}-[0-9]{2}')


def positive(value) -> bool:
    return (not isinstance(value, bool) and isinstance(value, (int, float))
            and value > 0 and math.isfinite(value))


def record_points(record):
    """单条记录的月度点序列；形状非法时什么都不产出。"""
    raw = record.get('raw_payload')
    if not isinstance(raw, dict):
        return
    trend = raw.get('monthly_trend')
    if isinstance(trend, dict):
        ticks, prices = trend.get('ticks'), trend.get('line')
        if isinstance(ticks, list) and isinstance(prices, list) and len(ticks) == len(prices):
            yield from zip(ticks, prices)
        return
    # 更早的快照只留了最后一个明确标出月份的月度点，照样可用。
    tendency = raw.get('tendency')
    if isinstance(tendency, dict):
        yield tendency.get('latest_month'), record.get('avg_price')


def signed_source_owners(registry, community_ids=None) -> dict[str, str]:
    """TMSF 来源 id → 内部小区 id；无台账时返回空表（调用方按 identity 处理）。"""
    owners: dict[str, str] = {}
    if registry is None:
        return owners
    for record in registry.sources():
        if record.get('source') != 'tmsf' or record.get('status') != 'matched':
            continue
        if record.get('source_kind') != 'community':
            continue
        cid = record.get('community_id')
        if not cid or (community_ids is not None and cid not in community_ids):
            continue
        owners[str(record['source_id'])] = cid
    return owners


def community_signed_series(path, *, today=None, owners=None, allowed=None):
    """小区 → {月份: (排序键, 单价)}，按采集时间取最新，未来月份不进序列。

    `owners` 为 None 表示没有台账，快照里的 community_id 直接就是内部小区 id。
    `allowed` 给出时只保留这些小区，早退省内存。
    """
    today = price_policy.shanghai_today(today)
    result: dict[str, dict[str, tuple[tuple, float]]] = defaultdict(dict)
    for record in read_second_hand_price_records(path):
        if record.get('source') not in ('tmsf', None):
            continue
        if record.get('price_type') != price_policy.PRICE_KIND_DEAL:
            continue
        source_id = str(record['community_id'])
        cid = owners.get(source_id, source_id) if owners else source_id
        if cid is None or (allowed is not None and cid not in allowed):
            continue
        rank, _ = price_policy.snapshot_capture(record)
        series = result[cid]
        for month, price in record_points(record):
            if not isinstance(month, str) or not MONTH_KEY.fullmatch(month):
                continue
            if not positive(price):
                continue
            gap = price_policy.month_gap_from_today(month, today=today)
            if gap is None or gap < 0:
                continue  # 未来月份不可信，不当作历史
            existing = series.get(month)
            if existing is None or rank > existing[0]:
                series[month] = (rank, price)
    return dict(result)
