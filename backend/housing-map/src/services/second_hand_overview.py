"""Read-only composition of the community directory and published snapshots."""

import datetime as dt
import math
import re
from collections import defaultdict
from pathlib import Path
from statistics import mean, median

from src.core.boundary import XIAOSHAN_BORDER_BOUNDARIES
from src.services import price_policy
from src.services.community_admission import community_views
from src.services.community_filters import is_real_community
from src.services.community_registry import existing_registry
from src.services.data_loader import read_second_hand_price_records
from src.services.price_series import MONTH_KEY as _MONTH_KEY
from src.services.price_series import positive as _positive
from src.services.price_series import record_points as _record_points
from src.services.rental_reference.providers import active_sources, same_source
from src.services.rental_reference.statistics import group_stats, is_stale, select_valid
from src.services.rental_reference.storage import load_current

STREETS = ('西兴', '长河', '浦沿', '滨盛')
_STREET_IN_ADDRESS = re.compile(r'(西兴|长河|浦沿)街道')


def _street(community, records):
    # Explicit administrative street in the directory address is stronger than
    # the portal's area labels. A road name (e.g. 滨盛路) is not street evidence.
    address_evidence = set(_STREET_IN_ADDRESS.findall(community.get('address') or ''))
    if address_evidence:
        return next(iter(address_evidence)) if len(address_evidence) == 1 else None
    evidence = set()
    for record in (community, *records):
        label = (record.get('subdistrict') or '').strip().removesuffix('街道')
        if label in STREETS:
            evidence.add(label)
    # TMSF's 滨盛 area label is a portal grouping, not an administrative street;
    # treat it as a first-class group so riverside communities stop showing 待确认.
    return next(iter(evidence)) if len(evidence) == 1 else None


def _price_metrics(path, source_owners, today):
    prices = defaultdict(dict)
    counts = {}
    observations = defaultdict(dict)  # cid -> capture month (YYYY-MM) -> (rank, count, captured_at)
    for record in read_second_hand_price_records(path):
        cid = source_owners.get(str(record['community_id']))
        if cid is None or record.get('source') not in ('tmsf', None):
            continue
        observation = price_policy.signed_count_record(record)
        if observation is not None:
            rank, captured_at = price_policy.snapshot_capture(observation)
            if cid not in counts or rank > counts[cid][0]:
                counts[cid] = (rank, observation['deal_count'], captured_at)
            # Group signed counts by the month they were OBSERVED in, keeping only
            # the latest observation per community per month: a community crawled
            # twice in one month must not contribute its deal_count twice.
            if captured_at:
                observed_month = captured_at[:7]
                if _MONTH_KEY.fullmatch(observed_month):
                    slot = observations[cid].get(observed_month)
                    if slot is None or rank > slot[0]:
                        observations[cid][observed_month] = (rank, observation['deal_count'], captured_at)
        if record['price_type'] != price_policy.PRICE_KIND_DEAL:
            continue
        rank, _ = price_policy.snapshot_capture(record)
        series = prices[cid]
        for month, price in _record_points(record):
            if not isinstance(month, str) or not _MONTH_KEY.fullmatch(month) or not _positive(price):
                continue
            gap = price_policy.month_gap_from_today(month, today=today)
            if gap is not None and gap >= 0 and (month not in series or rank > series[month][0]):
                series[month] = (rank, price)
    return prices, counts, observations


def _rent_metrics(data_dir, registry, community_ids, now):
    current = load_current(data_dir / 'rentals')
    if not current:
        return {}
    entries = current['communities']
    by_source = {(entry.get('source'), entry.get('source_community_id')): entry
                 for entry in entries.values() if isinstance(entry.get('source'), str)
                 and isinstance(entry.get('source_community_id'), str)}
    metrics = {}
    for cid, mapping in active_sources(registry).items():
        if cid not in community_ids:
            continue
        provider, sid = mapping['source'], mapping['source_id']
        entry = entries.get(cid)
        if not same_source(entry, provider, sid):
            entry = by_source.get((provider, sid))
        if entry is None:
            continue
        captured = entry['captured_at']
        valid, _ = select_valid([sample for sample in entry['samples'] if isinstance(sample, dict)])
        stats = group_stats(valid, bedrooms=None, band=None)
        reference = stats['rent_reference']
        # 过期样本仍给出参考值, 由 rent_stale 标注让前端明示「旧数据」,
        # 而不是整列消失; is_stale 只决定标注, 不决定有无。
        unit_rent = reference['median_unit_rent_yuan_m2_month'] if reference else None
        metrics[cid] = (unit_rent, stats['sample_count'], captured, is_stale(captured, now=now))
    return metrics


def _previous_month(month):
    year, number = map(int, month.split('-'))
    if number == 1:
        return f'{year - 1:04d}-12'
    return f'{year:04d}-{number - 1:02d}'


def load_second_hand_overview(price_path: Path, *, district: str = '滨江', now: dt.datetime | None = None) -> dict:
    """Compose eligible rows and a single shared month for the street cards."""
    now = now or dt.datetime.now(dt.UTC)
    today = price_policy.shanghai_today(now.astimezone(price_policy.SHANGHAI_TZ).date())
    data_dir = price_path.parent
    groups = {'滨江': STREETS, '萧山': tuple(XIAOSHAN_BORDER_BOUNDARIES)}
    districts = groups if district == 'all' else {district: groups[district]}
    street_names = [name for names in districts.values() for name in names]
    registry = existing_registry(data_dir, read_only=True)
    rows = []
    month = None
    streets = []
    street_prices = defaultdict(list)
    street_previous = defaultdict(list)
    region_months = defaultdict(list)
    # Per-street, per-month signed-count totals for the card's dual-month display.
    street_counts = defaultdict(lambda: defaultdict(int))
    street_count_months = defaultdict(lambda: defaultdict(list))
    count_observations = {}
    if registry:
        # Select masters before reading their snapshots so every aggregate shares
        # the same population. A portal label alone never qualifies a 萧山 record.
        communities = []
        for community in community_views(registry, data_dir, coordinates={} if district == '滨江' else None):
            area = (community.get('district') or '').removesuffix('区')
            if area not in districts or community['admission_state'] != 'admitted':
                continue
            if area == '萧山' and community.get('coverage_street') not in groups['萧山']:
                continue
            if community['market_state'] == 'second_hand' and is_real_community(community):
                communities.append(community)
        community_ids = {community['community_id'] for community in communities}
        source_owners = {}
        sources = defaultdict(list)
        for record in registry.sources():
            cid = record['community_id']
            if (cid in community_ids and record['status'] == 'matched'
                    and record['source'] == 'tmsf' and record['source_kind'] == 'community'):
                source_owners[record['source_id']] = cid
                sources[cid].append(record)
        prices, counts, count_observations = _price_metrics(price_path, source_owners, today)
        rents = _rent_metrics(data_dir, registry, community_ids, now)
        for community in communities:
            cid = community['community_id']
            area = community['district'].removesuffix('区')
            street = community['coverage_street'] if area == '萧山' else _street(community, sources[cid])
            series = prices[cid]
            deal_month = max(series, default=None)
            if not price_policy.deal_month_is_current(deal_month, today=today):
                deal_month = None
            price, mom = None, None
            if deal_month is not None:
                price = series[deal_month][1]
                previous = series.get(_previous_month(deal_month))
                if previous:
                    change = (price / previous[1] - 1) * 100
                    if math.isfinite(change):
                        mom = change
                if street and (month is None or deal_month > month):
                    month = deal_month
            _, count, counts_captured = counts.get(cid, (None, None, None))
            unit_rent, sample_count, rent_captured, rent_stale = rents.get(cid, (None, None, None, False))
            ratio = price / unit_rent if price is not None and _positive(unit_rent) else None
            price_series = sorted((month, value) for month, (_, value) in prices[cid].items())
            for series_month, series_price in price_series:
                region_months[series_month].append((street, series_price))
            rows.append(dict(community_id=cid, community_name=community['community_name'], district=area, street=street,
                             deal_avg_price=price, deal_month=deal_month, mom_percent=mom,
                             deal_count=count, counts_captured_at=counts_captured,
                             rent_to_sale_ratio=ratio if _positive(ratio) else None,
                             rent_sample_count=sample_count, rent_captured_at=rent_captured,
                             rent_stale=rent_stale,
                             price_trend=[{'month': m, 'avg_price': p} for m, p in price_series]))
        for row in rows:
            if row['street'] and row['deal_month'] == month and month is not None:
                street_prices[row['street']].append(row['deal_avg_price'])
                previous = prices[row['community_id']].get(_previous_month(month))
                if previous:
                    street_previous[row['street']].append(previous[1])

    # 区域租售比汇总：有当月价 + 有效租金的小区取中位数（月数）。
    # 只做服务端汇总，前端速览不得从 rows 明细重算。rent_stale 只计数不剔除：
    # 中位数对个别过期样本不敏感，剔除反而会悄悄改变样本口径。
    rent_ratios = sorted(row['rent_to_sale_ratio'] for row in rows
                         if row['rent_to_sale_ratio'] and _positive(row['rent_to_sale_ratio']))
    rent_summary = None
    if rent_ratios:
        rent_summary = {'median_ratio': median(rent_ratios), 'sample_count': len(rent_ratios),
                        'stale_count': sum(1 for row in rows if row.get('rent_stale'))}

    # Signed-count aggregation runs BEFORE the card loop: street_counts feeds the
    # cards' 当月/上月 columns. Month keys are CAPTURE months (30-day-window
    # snapshots; the deal month is unknown to us), aligned with latest_signings.
    month_totals = defaultdict(int)
    month_captures = defaultdict(list)
    for cid, per_month in count_observations.items():
        cid_street = next((row['street'] for row in rows if row['community_id'] == cid), None)
        for observed_month, (_, count, captured_at) in per_month.items():
            month_totals[observed_month] += count
            if captured_at:
                month_captures[observed_month].append(captured_at)
            if cid_street:
                street_counts[cid_street][observed_month] += count
                if captured_at:
                    street_count_months[cid_street][observed_month].append(captured_at)

    def _month_counts(street: str, target: str | None) -> int | None:
        """Signed-count total for a street in one capture month; None when no observation.

        Signed counts are 30-day-window snapshots keyed by CAPTURE month (the deal
        month is unknown to us), so the card's 当月/上月 columns mean "the latest
        capture month's window" and "the capture month before that" — aligned with
        latest_signings, not with the deal-price month axis.
        """
        if target is None or target not in street_counts[street]:
            return None
        return street_counts[street][target]

    def _month_capture(street: str, target: str | None) -> str | None:
        captures = street_count_months[street].get(target or '', [])
        return max(captures)[:10] if captures else None

    for street in street_names:
        current_prices = street_prices[street]
        current_month = month
        previous_month = _previous_month(month) if month else None
        # 均价口径: 该街道当月有价小区等权平均; 上月取各小区走势里的上月价(有价才算)。
        current = {'avg_price': mean(current_prices) if current_prices else None,
                   'community_count': len(current_prices),
                   'deal_count': _month_counts(street, current_month),
                   'captured_date': _month_capture(street, current_month)}
        previous_prices = [prices[row['community_id']][previous_month][1]
                           for row in rows if row['street'] == street
                           and previous_month in prices[row['community_id']]]
        previous = {'avg_price': mean(previous_prices) if previous_prices else None,
                    'community_count': len(previous_prices),
                    'deal_count': _month_counts(street, previous_month),
                    'captured_date': _month_capture(street, previous_month)}
        entry = {'name': street, 'month': current_month, 'previous_month': previous_month,
                 'current': current, 'previous': previous}
        # Fixed-sample comparison: only communities priced in BOTH months count,
        # so a changing membership never fabricates a rise or a fall.
        pairs = list(zip(current_prices, street_previous[street]))
        if pairs:
            entry['mom_percent'] = (mean(current for current, _ in pairs)
                                    / mean(previous for _, previous in pairs) - 1) * 100
        else:
            entry['mom_percent'] = None
        streets.append(entry)
    monthly = None
    signings_trend = []
    if month_totals:
        latest_month = max(month_totals)
        total = month_totals[latest_month]
        previous_total = month_totals.get(_previous_month(latest_month))
        mom = (total / previous_total - 1) * 100 if previous_total else None
        captures = month_captures[latest_month]
        monthly = {'month': latest_month, 'total': total, 'mom_percent': mom,
                   'captured_date': max(captures)[:10] if captures else None}
        # Full capture-month window totals, oldest first: raw 30-day-window counts
        # per month. These are snapshots of a rolling window (deal months unknown),
        # so consumers must treat the series as an activity trend reference only.
        for m in sorted(month_totals):
            caps = month_captures[m]
            signings_trend.append({'month': m, 'total': month_totals[m],
                                   'captured_date': max(caps)[:10] if caps else None})
    # Region-level monthly average: equal-weight mean of communities priced in that
    # month, split per street for the chart and overall for the summary.
    # Membership varies month to month (crawls and deal activity differ), so the
    # caller must present this as a trend reference, not exact YoY data.
    region_trend = []
    street_trends = {street: [] for street in street_names}
    for m, entries in sorted(region_months.items()):
        region_trend.append({'month': m, 'avg_price': int(mean(v for _, v in entries)),
                             'community_count': len(entries)})
        for street in street_names:
            values = [v for s, v in entries if s == street]
            if values:
                street_trends[street].append({'month': m, 'avg_price': int(mean(values)),
                                              'community_count': len(values)})
    return {'month': month, 'rows': rows, 'streets': streets, 'latest_signings': monthly,
            'signings_trend': signings_trend, 'rent_summary': rent_summary,
            'region_trend': region_trend,
            'street_trends': [{'name': s, 'points': street_trends[s]} for s in street_names]}
