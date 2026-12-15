"""法拍折价率（只读纯计算）：法拍成交单价 vs 当时点签约均价。

口径（12-14 任务 PRD）:
- 签约折价率 = 1 − 法拍成交单价 ÷ 同小区同月签约均价
- 分母必须是成交月份对应的 monthly_trend 点，且快照采集时刻不晚于该月月底
  （用当时点价格，不用未来的均价倒推）；分母缺失返回 None，不编造。
- 评估价折价率 = 1 − 成交单价 ÷ 评估单价，与签约折价独立计算、不混算。
- 汇总只统计"成交单价可比样本"（status=done 且有单价），不含流拍。

本模块不做任何写操作，也不触发采集。
"""

from __future__ import annotations

import calendar
import datetime as dt
from statistics import mean, median
from zoneinfo import ZoneInfo

from src.services import price_policy
from src.services.community_registry import existing_registry
from src.services.data_loader import read_second_hand_price_records
from src.services.price_series import MONTH_KEY, positive, record_points

SHANGHAI = ZoneInfo('Asia/Shanghai')


def month_end(year_month: str) -> dt.datetime:
    """该月最后一刻（上海时区）；作为"快照采集日不晚于成交月月底"的边界。"""
    year, month = (int(part) for part in year_month.split('-'))
    day = calendar.monthrange(year, month)[1]
    return dt.datetime(year, month, day, 23, 59, 59, tzinfo=SHANGHAI)


def end_month(value: str | None) -> str | None:
    """拍卖结束时间 → 所属月份 YYYY-MM；解析失败返回 None。"""
    try:
        parsed = value and dt.datetime.fromisoformat(str(value))
    except (ValueError, TypeError):
        return None
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=SHANGHAI)
    return parsed.astimezone(SHANGHAI).strftime('%Y-%m')


class SnapshotIndex:
    """小区 → 按采集时刻升序的签约快照（仅成交均价口径）。

    台账存在时把 TMSF 来源 id 归一到内部小区 id，并把合并组 fallback 成员的
    快照并入主小区（与 signed_history 的借价规则一致）。
    """

    def __init__(self, price_path, data_dir=None):
        self._by_cid: dict[str, list[tuple[dt.datetime, str | None, dict]]] = {}
        owners: dict[str, str] = {}
        registry = existing_registry(data_dir if data_dir is not None else price_path.parent, read_only=True)
        if registry is not None:
            for source in registry.sources():
                if (source.get('source') == 'tmsf' and source.get('status') == 'matched'
                        and source.get('source_kind') == 'community' and source.get('community_id')):
                    owners[str(source['source_id'])] = source['community_id']
        for record in read_second_hand_price_records(price_path):
            if record.get('source') not in ('tmsf', None):
                continue
            if record.get('price_type') != price_policy.PRICE_KIND_DEAL:
                continue
            rank, captured_at = price_policy.snapshot_capture(record)
            if not any(positive(price) for _, price in record_points(record)):
                continue
            source_id = str(record['community_id'])
            cid = owners.get(source_id, source_id) if owners else source_id
            self._by_cid.setdefault(cid, []).append((rank[0], captured_at, record))
        for records in self._by_cid.values():
            records.sort(key=lambda entry: entry[0])
        # 合并组：主小区借用 fallback 成员的快照（快照按采集时刻归并后仍有序）。
        from src.services.community_filters import COMMUNITY_MERGE_GROUPS
        for group in COMMUNITY_MERGE_GROUPS:
            fallback = self._by_cid.get(group['fallbackId'])
            if fallback:
                merged = self._by_cid.setdefault(group['primaryId'], [])
                merged.extend(fallback)
                merged.sort(key=lambda entry: entry[0])

    def records(self, community_id: str):
        return self._by_cid.get(community_id, [])


def signed_price_as_of(index: SnapshotIndex, community_id: str, year_month: str | None):
    """同小区同月签约均价，且快照采集时刻不晚于该月月底。

    返回 (unit_price_yuan, captured_at) 或 None；同月多次采集取最新一次。
    """
    if not year_month or not MONTH_KEY.fullmatch(year_month):
        return None
    deadline = month_end(year_month)
    best = None
    for captured, captured_at, record in index.records(community_id):
        if captured > deadline:
            break  # 按采集时刻升序，后面的只会更晚
        for month, price in record_points(record):
            if month == year_month and positive(price) and (best is None or captured >= best[0]):
                best = (captured, captured_at, price)
    if best is None:
        return None
    return best[2], best[1]


def signed_price_before(index: SnapshotIndex, community_id: str, when: dt.datetime):
    """不晚于 when 的最新签约快照的最新月度点。

    供租售比历史回放使用："当时点"的最新签约价，不未来的均价倒推。
    返回 (unit_price_yuan, month, captured_at) 或 None。
    """
    for captured, captured_at, record in reversed(index.records(community_id)):
        if captured > when:
            continue
        points = sorted((month, price) for month, price in record_points(record)
                        if isinstance(month, str) and MONTH_KEY.fullmatch(month) and positive(price))
        if points:
            month, price = points[-1]
            return price, month, captured_at
    return None


def record_discounts(record: dict, index: SnapshotIndex) -> tuple[dict | None, dict | None]:
    """单条成交记录的 (签约折价, 评估价折价)；分母缺失各自返回 None。

    签约折价只在成交单价与同月签约均价都存在时计算；评估价折价只在
    appraisal_price_yuan 与面积都可换算单价时计算。两套独立，不混算。
    """
    unit = record.get('deal_unit_price')
    signed = appraisal = None
    if positive(unit):
        month = end_month(record.get('end_at'))
        basis = signed_price_as_of(index, record.get('community_id'), month)
        if basis:
            price, captured_at = basis
            signed = {'ratio': round(1 - unit / price, 4), 'signed_month': month,
                      'signed_captured_at': captured_at, 'signed_unit_price_yuan': int(round(price))}
        appraisal_price = record.get('appraisal_price_yuan')
        area = record.get('area_m2')
        if positive(appraisal_price) and positive(area):
            appraisal_unit = appraisal_price / area
            appraisal = {'ratio': round(1 - unit / appraisal_unit, 4),
                         'appraisal_unit_price_yuan': int(round(appraisal_unit))}
    return signed, appraisal


def discount_summary(records: list[dict], index: SnapshotIndex) -> dict:
    """一组成交记录的折价汇总（小区级或市场级共用）。

    只统计有签约分母的"成交单价可比样本"；样本不足时如实返回 null。
    """
    ratios = []
    for record in records:
        signed, _ = record_discounts(record, index)
        if signed:
            ratios.append(signed['ratio'])
    return {'sample_count': len(ratios),
            'avg_ratio': round(mean(ratios), 4) if ratios else None}


def market_summary(records: list[dict], index: SnapshotIndex) -> dict:
    """滨江整体折价概况：跨小区全部有效样本，不受单小区查询过滤影响。"""
    return discount_summary(records, index)


def median_reference(rows: list[dict]) -> float | None:
    """样本不足 3 套时仍给出中位数参考（调用方须标注降级），0 套返回 None。"""
    unit_rents = [row['monthly_rent_yuan'] / row['area_m2'] for row in rows
                  if positive(row.get('monthly_rent_yuan')) and positive(row.get('area_m2'))]
    return median(unit_rents) if unit_rents else None
