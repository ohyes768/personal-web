"""换基周检趋势图回填（方案 B：只展示、不参与判定）。

用途：/funds/replacement 的「近12周趋势」点阵在功能上线（2026-12-09）
前没有数据。本模块从东财 pingzhongdata（akshare
fund_open_fund_info_em indicator='同类排名走势'，含每日近三月同类排名
全历史）回填历史周的排名分位，并用库里官方基准 TRI（fund_benchmark，
业绩比较基准，参考日=1000 复利）+ 基金累计净值自算 3 月收益差。

口径边界（与方案 B 决策一致）：
- 回填记录写入独立文件 fund_replacement_backfill.jsonl，
  绝不写进正式证据 fund_replacement_weeks.jsonl；
- 回填行 status 只供展示（同一规则算 normal/watch），API 合并趋势时
  带 backfill=True 标记，前端画成区分样式；
- 连续周（streak）计分仍完全以雪球口径的正式证据为准；
- 东财同类分组与雪球不同（池子不同，分位数值不可直接对比），
  仅用于趋势形态展示。

运行：docker exec fund-select-backend python -m src.scheduler.replacement_backfill
幂等：已回填过的周跳过；重复运行只补增量。
"""
import json
import math
from datetime import date, timedelta
from pathlib import Path
from typing import Optional

from src.db.models import FundBenchmark
from src.db.session import SessionLocal
from src.scheduler.fund_replacement import EVIDENCE_NAME, WATCHLIST_NAME
from src.scheduler.weekly_refresh import HISTORY_PATH
from src.utils.logger import setup_logger

logger = setup_logger('fund-select.replacement_backfill')
BACKFILL_NAME = 'fund_replacement_backfill.jsonl'
WINDOW_WEEKS = 12
RANK_WATCH_PCT = 66.7  # 后 1/3（与正式口径 evaluate() 一致）
GAP_WINDOW_DAYS = 90   # 3 月窗口 ≈ 90 个日历日（取窗口内最近交易日）


def _week_mondays(before: date, count: int) -> list[date]:
    """before 之前（不含）的 count 个周一，升序。"""
    monday = before - timedelta(days=before.weekday())
    weeks = []
    cur = monday - timedelta(weeks=1)
    while len(weeks) < count:
        weeks.append(cur)
        cur -= timedelta(weeks=1)
    return sorted(weeks)


def _real_weeks(path: Path) -> set[str]:
    """正式证据里已存在的周（含预览）——回填不覆盖它们。"""
    weeks: set[str] = set()
    if path.exists():
        with path.open(encoding='utf-8') as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(record, dict) and record.get('week'):
                    weeks.add(record['week'])
    return weeks


def _existing_backfill_weeks(path: Path) -> set[str]:
    weeks: set[str] = set()
    if path.exists():
        with path.open(encoding='utf-8') as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(record, dict) and record.get('week'):
                    weeks.add(record['week'])
    return weeks


def _fetch_rank_history(code: str):
    """东财每日近三月同类排名历史 [(date, rank, total)]，升序。"""
    import akshare as ak
    df = ak.fund_open_fund_info_em(symbol=code, indicator='同类排名走势')
    rows = []
    for _, r in df.iterrows():
        rank = r['同类型排名-每日近三月排名']
        total = r['总排名-每日近三月排名']
        if int(rank) <= 0 or int(total) <= 0:
            continue
        rows.append((str(r['报告日期']), int(rank), int(total)))
    rows.sort(key=lambda x: x[0])
    return rows


def _fetch_nav_history(code: str):
    """基金累计净值历史 [(date, nav)]，升序（分红再投口径的区间收益）。"""
    import akshare as ak
    df = ak.fund_open_fund_info_em(symbol=code, indicator='累计净值走势')
    rows = []
    for _, r in df.iterrows():
        nav = r['累计净值']
        if nav is None or float(nav) <= 0:
            continue
        rows.append((str(r['净值日期']), float(nav)))
    rows.sort(key=lambda x: x[0])
    return rows


def _series_pct(series: list[tuple[str, float]], end: date, days: int) -> Optional[float]:
    """区间收益：end 往前 days 个日历日的最近交易日为起点。无数据返回 None。"""
    if not series:
        return None
    end_s = end.isoformat()
    end_row = next((r for r in reversed(series) if r[0] <= end_s), None)
    if end_row is None:
        return None
    start_s = (end - timedelta(days=days)).isoformat()
    start_row = next((r for r in series if r[0] >= start_s), None)
    if start_row is None or start_row[0] >= end_row[0]:
        return None
    if start_row[1] <= 0 or end_row[1] <= 0:
        return None
    return (end_row[1] / start_row[1] - 1) * 100


def _bench_map(db) -> dict[str, list[tuple[str, float]]]:
    """官方基准 TRI 序列按基金分组（tri 非空）。"""
    out: dict[str, list[tuple[str, float]]] = {}
    for row in db.query(FundBenchmark).filter(FundBenchmark.tri.isnot(None)).order_by(FundBenchmark.date):
        out.setdefault(row.code, []).append((row.date.isoformat(), float(row.tri)))
    return out


def _window_status(rank: int, total: int, gap_3m_pp: Optional[float]) -> str:
    if total <= 0:
        return 'unavailable'
    pct = rank / total * 100
    if pct <= RANK_WATCH_PCT or gap_3m_pp is None or gap_3m_pp >= 0:
        return 'normal'
    return 'watch'


def backfill_sync(*, weeks: int = WINDOW_WEEKS, out_path: Path | None = None) -> dict:
    path = out_path or HISTORY_PATH.with_name(BACKFILL_NAME)
    private_path = HISTORY_PATH.with_name(EVIDENCE_NAME)
    watchlist_path = HISTORY_PATH.with_name(WATCHLIST_NAME)

    watchlist = json.loads(watchlist_path.read_text(encoding='utf-8'))
    if not isinstance(watchlist, dict) or not watchlist:
        raise ValueError('观察名单未配置或为空')

    real = _real_weeks(private_path)
    existing = _existing_backfill_weeks(path)
    # 回填目标：最新正式周之前的 WINDOW_WEEKS 个周一，跳过已有周
    anchor = min((date.fromisoformat(w) for w in real), default=_clock_monday())
    targets = [w for w in _week_mondays(anchor, weeks + len(real)) if w.isoformat() not in real][:weeks]
    todo = [w for w in targets if w.isoformat() not in existing]

    if not todo:
        return {'weeks': [], 'message': '回填已是最新，无新增周'}

    db = SessionLocal()
    try:
        bench = _bench_map(db)
        results = {}
        for code, name in watchlist.items():
            try:
                ranks = _fetch_rank_history(code)
                navs = _fetch_nav_history(code)
            except Exception as exc:  # noqa: BLE001 单基金失败不阻断
                logger.warning('回填写取失败 %s %s: %s', code, name, str(exc)[:120])
                continue
            bseries = bench.get(code, [])
            per_week = {}
            for wk in todo:
                week_end = wk + timedelta(days=4)  # 周五
                rank_row = next((r for r in reversed(ranks) if r[0] <= week_end.isoformat()), None)
                fund_pct = _series_pct(navs, week_end, GAP_WINDOW_DAYS)
                bench_pct = _series_pct(bseries, week_end, GAP_WINDOW_DAYS)
                gap = None
                if fund_pct is not None and bench_pct is not None:
                    gap = round(fund_pct - bench_pct, 4)
                status = 'unavailable'
                if rank_row is not None:
                    status = _window_status(rank_row[1], rank_row[2], gap)
                row = {
                    'code': code, 'name': name, 'week': wk.isoformat(),
                    'status': status, 'streak': 0, 'new_candidate': False,
                    'source': 'eastmoney_backfill',
                }
                if rank_row is not None:
                    row.update(rank=rank_row[1], rank_total=rank_row[2],
                               rank_pct=round(rank_row[1] / rank_row[2] * 100, 1))
                if gap is not None:
                    row.update(gap_3m_pp=gap)
                per_week[wk.isoformat()] = row
            results[code] = per_week

        written = []
        with path.open('a', encoding='utf-8') as stream:
            for wk in todo:
                rows = [results[c][wk.isoformat()] for c in watchlist if wk.isoformat() in results.get(c, {})]
                if not rows:
                    continue
                stream.write(json.dumps({
                    'week': wk.isoformat(), 'preview': False, 'backfill': True,
                    'rows': rows,
                }, ensure_ascii=False) + '\n')
                written.append(wk.isoformat())
        logger.info('趋势回填完成：%d 周 → %s', len(written), path)
        return {'weeks': written, 'message': f'回填 {len(written)} 周'}
    finally:
        db.close()


def _clock_monday() -> date:
    today = date.today()
    return today - timedelta(days=today.weekday())


if __name__ == '__main__':
    print(json.dumps(backfill_sync(), ensure_ascii=False))
