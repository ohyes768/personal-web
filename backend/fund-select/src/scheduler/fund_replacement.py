"""Silent portfolio review: only Snowball's own fund and benchmark series."""
import json
import math
import re
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Callable

import requests

from src.scheduler.weekly_refresh import HISTORY_PATH, TIMEZONE, classify_result
from src.utils.logger import setup_logger
from src.utils.rank import parse_peer_rank

logger = setup_logger('fund-select.replacement')
TAB = 'fund-replacement'
WATCHLIST_NAME = 'fund_replacement_watchlist.json'
EVIDENCE_NAME = 'fund_replacement_weeks.jsonl'
BASE_URL = 'https://danjuanfunds.com'
TIMEOUT = 8.0
RETURN_TOLERANCE_PP = 0.01  # Ranking has no cutoff date; compare same-window fund returns as a proxy.


def _clock() -> datetime:
    return datetime.now(TIMEZONE)


def _trading_dates() -> list[date]:
    import akshare as ak

    return ak.tool_trade_date_hist_sina()['trade_date'].tolist()


def _percent(value, scale=1.0) -> float:
    try:
        number = float(value) * scale
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError('收益或基准缺失') from exc
    if not math.isfinite(number) or number < -100:
        raise ValueError('收益或基准无效')
    return number


def _parse_curve(payload, expected_end: date, min_days: int, max_days: int) -> dict:
    try:
        if not isinstance(payload, dict) or payload.get('result_code') != 0:
            raise ValueError('雪球曲线返回失败')
        points = payload['data']['fund_nav_growth']
        if not isinstance(points, list) or len(points) < 2:
            raise ValueError('曲线样本不足')
        first, last = points[0], points[-1]
        start = date.fromisoformat(first['date'])
        end = date.fromisoformat(last['date'])
        if end != expected_end:
            raise ValueError('曲线未对齐目标交易日')
        if not min_days <= (end - start).days <= max_days:
            raise ValueError('曲线区间不符')
        if _percent(first['value']) != 0 or _percent(first['performance_value']) != 0:
            raise ValueError('曲线起点未归零')
        return {'start': start.isoformat(), 'fund_pct': _percent(last['value'], 100),
                'benchmark_pct': _percent(last['performance_value'], 100)}
    except (KeyError, TypeError, IndexError) as exc:
        raise ValueError('雪球曲线字段不完整') from exc


def parse_evidence(achievement, raw_3m, raw_6m, *, expected_end: date) -> dict:
    """Both values in a window come from the same Snowball response."""
    three = _parse_curve(raw_3m, expected_end, 80, 100)
    six = _parse_curve(raw_6m, expected_end, 170, 195)
    required = {'业绩类型', '周期', '本产品区间收益', '周期收益同类排名'}
    if not required.issubset(achievement.columns):
        raise ValueError('雪球排名字段不完整')
    rows = achievement[(achievement['业绩类型'] == '阶段业绩') & (achievement['周期'] == '近3月')]
    if len(rows) != 1:
        raise ValueError('近3月同类排名缺失或重复')
    row = rows.iloc[0]
    rank = parse_peer_rank(str(row['周期收益同类排名']))
    if rank is None:
        raise ValueError('近3月同类排名无效')
    ranking_return = _percent(row['本产品区间收益'])
    if abs(ranking_return - three['fund_pct']) > RETURN_TOLERANCE_PP:
        raise ValueError('排名与曲线的近3月基金收益不一致')
    return {'source': 'snowball', 'nav_date': expected_end.isoformat(), 'rank': rank['rank'],
            'rank_total': rank['total'], 'ranking_fund_3m_pct': ranking_return,
            'start_3m': three['start'], 'fund_3m_pct': three['fund_pct'], 'benchmark_3m_pct': three['benchmark_pct'],
            'start_6m': six['start'], 'fund_6m_pct': six['fund_pct'], 'benchmark_6m_pct': six['benchmark_pct']}


def _load_evidence(code: str, expected_end: date) -> dict:
    from src.data.achievement_fetcher import fetch_achievement

    with requests.Session() as session:
        session.headers.update({'User-Agent': 'Mozilla/5.0', 'Referer': f'{BASE_URL}/funding/{code}'})
        curves = []
        for window in ('3m', '6m'):
            response = session.get(f'{BASE_URL}/djapi/fund/growth/{code}', params={'day': window}, timeout=TIMEOUT)
            response.raise_for_status()
            curves.append(response.json())
    return parse_evidence(fetch_achievement(code, timeout=TIMEOUT), *curves, expected_end=expected_end)


def evaluate(week: date, evidence: dict | None, previous: dict | None) -> dict:
    """A missing week interrupts a streak but does not begin a new episode."""
    previous = previous or {}
    if previous.get('week') == week.isoformat() and previous['status'] != 'unavailable':
        return {**previous, 'new_candidate': False}
    state = {'week': week.isoformat(), 'streak': 0, 'new_candidate': False,
             'episode_flagged': previous.get('episode_flagged', False)}
    if evidence is None:
        return {**state, 'status': 'unavailable'}
    state.update(evidence)
    gap_3m = evidence['fund_3m_pct'] - evidence['benchmark_3m_pct']
    gap_6m = evidence['fund_6m_pct'] - evidence['benchmark_6m_pct']
    state.update(gap_3m_pp=round(gap_3m, 4), gap_6m_pp=round(gap_6m, 4))
    if evidence['rank'] * 3 <= evidence['rank_total'] * 2 or gap_3m >= 0:
        return {**state, 'status': 'normal', 'episode_flagged': False}
    if previous.get('week') == (week - timedelta(weeks=1)).isoformat():
        state['streak'] = previous['streak']
    state['streak'] += 1
    if state['streak'] >= 4 and gap_6m < 0:
        return {**state, 'status': 'consider_replace', 'new_candidate': not state['episode_flagged'],
                'episode_flagged': True}
    return {**state, 'status': 'watch'}


def _watchlist(path: Path) -> dict[str, str]:
    watchlist = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(watchlist, dict) or not watchlist or any(
        not re.fullmatch(r'[0-9]{6}', code) or not isinstance(name, str) or not name.strip()
        for code, name in watchlist.items()
    ):
        raise ValueError('观察名单必须是非空的基金代码 → 名称对象')
    return watchlist


def _prior_rows(path: Path, week: date) -> tuple[dict, dict]:
    previous, current = {}, {}
    if path.exists():
        with path.open(encoding='utf-8') as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                    if record['preview'] or record['week'] > week.isoformat():
                        continue
                    target = current if record['week'] == week.isoformat() else previous
                    for row in record['rows']:
                        if row['week'] == week.isoformat() and row['status'] == 'unavailable':
                            continue  # Same-week failure must not erase last week's streak on retry.
                        old = target.get(row['code'])
                        if old is None or row['week'] >= old['week']:
                            target[row['code']] = row
                except (ValueError, KeyError, TypeError):
                    continue
    return previous, current


def _append(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + '\n')


def replacement_check_sync(
    *, job_id: str, history_path: Path | None = None, trigger: str = 'scheduled',
    run_id: str | None = None, on_progress: Callable[[dict], None] | None = None,
) -> dict:
    path = history_path or HISTORY_PATH
    private_path = path.with_name(EVIDENCE_NAME)
    now = _clock()
    start = now.isoformat()
    today = now.date()
    week = today - timedelta(days=today.weekday())
    preview = today.weekday() < 5
    metadata = dict(job_id=job_id, run_id=run_id, trigger=trigger, start=start)
    item = dict(tab=TAB, start=start, status='running')
    if on_progress:
        on_progress({**metadata, 'status': 'running', 'items': [item.copy()]})
    try:
        watchlist = _watchlist(path.with_name(WATCHLIST_NAME))
    except (OSError, ValueError):
        item.update(status='failed', error='持仓观察名单未配置或格式无效')
    else:
        rows = []
        try:
            cutoff = today - timedelta(days=1) if preview else week + timedelta(days=4)
            days = _trading_dates()
            if not days or max(days) < cutoff:
                raise ValueError('交易日历未覆盖目标日期')
            expected_end = max((d for d in days if week <= d <= cutoff), default=None)
            previous_rows, current_rows = ({}, {}) if preview else _prior_rows(private_path, week)
            for code, name in watchlist.items():
                previous = previous_rows.get(code)
                if code in current_rows:
                    result = evaluate(week, None, current_rows[code])
                else:
                    try:
                        if expected_end is None:
                            raise ValueError('本周截至检查时没有交易日')
                        evidence = _load_evidence(code, expected_end)
                        result = evaluate(week, evidence, previous)
                        if preview:
                            result.update(streak=0, status='preview', new_candidate=False)
                    except (ValueError, requests.RequestException, KeyError, TypeError, IndexError) as exc:
                        result = {**evaluate(week, None, previous), 'reason': str(exc)[:220]}
                rows.append({**result, 'code': code, 'name': name})
            _append(private_path, {'week': week.isoformat(), 'start': start, 'run_id': run_id,
                                   'preview': preview, 'rows': rows})
            counts = Counter(row['status'] for row in rows)
            summary = {'week': week.isoformat(), 'total': len(rows), 'failed': counts['unavailable'],
                       'counts': dict(counts), 'new_candidates': sum(row['new_candidate'] for row in rows),
                       'preview': preview, 'delivery': 'disabled'}
            item.update(status=classify_result(summary), result=summary)
        except Exception:
            logger.exception('持仓周检未完成')
            item.update(status='failed', error='交易日历或本地证据记录不可用')
    item['end'] = _clock().isoformat()
    record = {**metadata, 'end': item['end'], 'status': item['status'], 'items': [item]}
    _append(path, record)
    return record
