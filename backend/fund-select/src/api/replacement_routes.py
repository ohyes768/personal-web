"""换基周检只读展示 API（replacement/weekly）。

只读，不写任何状态：证据来自 scheduler 的私有周检记录
`fund_replacement_weeks.jsonl`（replacement_check_sync 追加），
观察名单来自 `fund_replacement_watchlist.json`。计分逻辑仍在
服务端定时任务（src/scheduler/fund_replacement.py），这里只做
读取、补 rank_pct 与严重度排序，口径与 evaluate() 一致：
  落后 = 近3月同类排名分位 > 66.7%（后1/3）且 3月跑输基准。
status 直接透传服务端结果：normal / watch / consider_replace /
preview / unavailable。
"""
import json
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select

from src.db.models import FundAchievementRank, FundPerformance
from src.db.session import get_db
from src.scheduler.fund_replacement import EVIDENCE_NAME, WATCHLIST_NAME
from src.scheduler.replacement_backfill import BACKFILL_NAME
from src.scheduler.weekly_refresh import HISTORY_PATH
from src.utils.rank import parse_peer_rank

router = APIRouter(prefix="/replacement", tags=["replacement"])

# 健康表展示的周历史长度（周趋势用）
TREND_WEEKS = 12

# 严重度排序权重：越小越靠前（consider_replace 最严重）
_SEVERITY = {"consider_replace": 0, "watch": 1, "preview": 2, "unavailable": 3, "normal": 4}


class ReplacementFundRow(BaseModel):
    code: str
    name: str
    status: str  # normal / watch / consider_replace / preview / unavailable
    streak: int = 0
    new_candidate: bool = False
    episode_flagged: bool = False
    rank: Optional[int] = None
    rank_total: Optional[int] = None
    rank_pct: Optional[float] = None  # rank / rank_total * 100
    fund_3m_pct: Optional[float] = None
    benchmark_3m_pct: Optional[float] = None
    gap_3m_pp: Optional[float] = None
    fund_6m_pct: Optional[float] = None
    benchmark_6m_pct: Optional[float] = None
    gap_6m_pp: Optional[float] = None
    nav_date: Optional[str] = None
    reason: Optional[str] = None  # unavailable 时的失败原因


class ReplacementTrendPoint(BaseModel):
    week: str
    status: str
    streak: int = 0
    gap_3m_pp: Optional[float] = None
    # 预览周前瞻：正式计会「落后」的条件（分位>66.7% 且 3月跑输），前端给空心点标警色
    rank_pct: Optional[float] = None
    # 方案 B：回填点只做展示（东财排名+官方基准自算口径），不参与判定
    backfill: bool = False


class LongTermStat(BaseModel):
    """长窗口（近1年/近3年）收益与雪球同类排名分位——选基口径，仅展示参考。"""
    ret_1y: Optional[float] = None
    rank_1y_pct: Optional[float] = None
    ret_3y: Optional[float] = None
    rank_3y_pct: Optional[float] = None
    # 排名/收益各自的截止日（雪球阶段业绩 as_of_date / 净值 as_of_date）
    rank_as_of: Optional[str] = None
    ret_as_of: Optional[str] = None


class ReplacementFund(BaseModel):
    code: str
    name: str
    current: ReplacementFundRow
    trend: list[ReplacementTrendPoint] = []
    long_term: LongTermStat = LongTermStat()


class ReplacementWeeklyResponse(BaseModel):
    week: str
    preview: bool
    run_id: Optional[str] = None
    started_at: Optional[str] = None
    total: int
    failed: int
    new_candidates: int
    funds: list[ReplacementFund]
    history_weeks: list[str]  # 倒序（最新在前），供周趋势坐标轴


def _latest_and_history(path: Path) -> tuple[Optional[dict], list[dict]]:
    """返回（最新一条周记录, 最近 N 条记录按周倒序）。"""
    records: list[dict] = []
    if path.exists():
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(record, dict) and record.get("week") and isinstance(record.get("rows"), list):
                    records.append(record)
    records.sort(key=lambda r: r["week"])
    return (records[-1] if records else None), records[-TREND_WEEKS:][::-1]


def _load_backfill(path: Path) -> list[dict]:
    """回填记录（升序读入后按周倒序返回），文件缺失/畸形行忽略。"""
    records: list[dict] = []
    if path.exists():
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(record, dict) and record.get("week") and isinstance(record.get("rows"), list):
                    records.append(record)
    records.sort(key=lambda r: r["week"], reverse=True)
    return records


def _watchlist(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _to_row(row: dict, watchlist: dict[str, str]) -> ReplacementFundRow:
    code = str(row.get("code", ""))
    rank, rank_total = row.get("rank"), row.get("rank_total")
    rank_pct = None
    if isinstance(rank, (int, float)) and isinstance(rank_total, (int, float)) and rank_total > 0:
        rank_pct = round(rank / rank_total * 100, 1)
    return ReplacementFundRow(
        code=code,
        name=str(row.get("name") or watchlist.get(code) or code),
        status=str(row.get("status", "unavailable")),
        streak=int(row.get("streak") or 0),
        new_candidate=bool(row.get("new_candidate")),
        episode_flagged=bool(row.get("episode_flagged")),
        rank=rank if isinstance(rank, int) else None,
        rank_total=rank_total if isinstance(rank_total, int) else None,
        rank_pct=rank_pct,
        fund_3m_pct=row.get("fund_3m_pct"),
        benchmark_3m_pct=row.get("benchmark_3m_pct"),
        gap_3m_pp=row.get("gap_3m_pp"),
        fund_6m_pct=row.get("fund_6m_pct"),
        benchmark_6m_pct=row.get("benchmark_6m_pct"),
        gap_6m_pp=row.get("gap_6m_pp"),
        nav_date=row.get("nav_date"),
        reason=row.get("reason"),
    )


def _row_rank_pct(row: dict) -> Optional[float]:
    rank, rank_total = row.get("rank"), row.get("rank_total")
    if isinstance(rank, (int, float)) and isinstance(rank_total, (int, float)) and rank_total > 0:
        return round(rank / rank_total * 100, 1)
    return None


def _load_long_term(codes: list[str], db) -> dict[str, LongTermStat]:
    """长窗口收益与排名：fund_performance（ret_1y/3y）+ fund_achievement_rank（雪球阶段业绩近1年/近3年）。

    查不到的基金返回空 LongTermStat（页面显示 —），不影响短窗口换基判定。
    """
    if not codes:
        return {}
    perf_map: dict[str, tuple] = {}
    for row in db.execute(
        select(FundPerformance).where(FundPerformance.code.in_(codes))
    ).scalars():
        perf_map[row.code] = (row.ret_1y, row.ret_3y, row.as_of_date)
    rank_map: dict[str, dict[str, tuple]] = {}
    for row in db.execute(
        select(FundAchievementRank).where(
            FundAchievementRank.code.in_(codes),
            FundAchievementRank.period_kind == "阶段业绩",
            FundAchievementRank.period.in_(["近1年", "近3年"]),
        )
    ).scalars():
        rank_map.setdefault(row.code, {})[row.period] = (row.peer_rank, row.as_of_date)
    result: dict[str, LongTermStat] = {}
    for code in codes:
        ret_1y = ret_3y = rank_1y_pct = rank_3y_pct = None
        rank_as_of = ret_as_of = None
        if code in perf_map:
            ret_1y, ret_3y, perf_as_of = perf_map[code]
            ret_as_of = perf_as_of.isoformat() if perf_as_of else None
        ranks = rank_map.get(code, {})
        for period, setter in (("近1年", "rank_1y_pct"), ("近3年", "rank_3y_pct")):
            if period in ranks and ranks[period][0]:
                parsed = parse_peer_rank(str(ranks[period][0]))
                if parsed and parsed["total"] > 0:
                    if period == "近1年":
                        rank_1y_pct = round(parsed["rank"] / parsed["total"] * 100, 1)
                    else:
                        rank_3y_pct = round(parsed["rank"] / parsed["total"] * 100, 1)
                    if rank_as_of is None or (ranks[period][1] and ranks[period][1].isoformat() > rank_as_of):
                        rank_as_of = ranks[period][1].isoformat() if ranks[period][1] else None
        result[code] = LongTermStat(
            ret_1y=ret_1y, rank_1y_pct=rank_1y_pct, ret_3y=ret_3y,
            rank_3y_pct=rank_3y_pct, rank_as_of=rank_as_of, ret_as_of=ret_as_of,
        )
    return result


@router.get("/weekly", response_model=ReplacementWeeklyResponse)
async def replacement_weekly(db=Depends(get_db)) -> ReplacementWeeklyResponse:
    evidence_path = HISTORY_PATH.with_name(EVIDENCE_NAME)
    watchlist_path = HISTORY_PATH.with_name(WATCHLIST_NAME)
    watchlist = _watchlist(watchlist_path)
    latest, history = _latest_and_history(evidence_path)
    if latest is None:
        return ReplacementWeeklyResponse(
            week="", preview=False, total=0, failed=0, new_candidates=0,
            funds=[], history_weeks=[],
        )
    # 周趋势：按基金代码聚合各周的（status/streak/gap_3m），预览周原样带出由前端标注。
    # 同一周可能被多次运行写入（手动重跑），按周去重取最新一次运行；
    # history 已按周倒序，setdefault 让最新记录胜出。
    trend_by_code: dict[str, dict[str, ReplacementTrendPoint]] = {}
    history_weeks: list[str] = []
    for record in history:  # 已按周倒序
        if record["week"] not in history_weeks:
            history_weeks.append(record["week"])
        for row in record["rows"]:
            code_trend = trend_by_code.setdefault(str(row.get("code")), {})
            code_trend.setdefault(
                record["week"],
                ReplacementTrendPoint(
                    week=record["week"],
                    status=str(row.get("status", "unavailable")),
                    streak=int(row.get("streak") or 0),
                    gap_3m_pp=row.get("gap_3m_pp"),
                    rank_pct=_row_rank_pct(row),
                ),
            )
    # 方案 B 回填：东财排名+官方基准自算的历史周，只补正式证据没有的周，
    # 点带 backfill=True 由前端画区分样式；不覆盖任何正式周。
    for record in _load_backfill(evidence_path.with_name(BACKFILL_NAME)):
        if record["week"] in history_weeks:
            continue
        history_weeks.append(record["week"])
        for row in record["rows"]:
            code_trend = trend_by_code.setdefault(str(row.get("code")), {})
            code_trend.setdefault(
                record["week"],
                ReplacementTrendPoint(
                    week=record["week"],
                    status=str(row.get("status", "unavailable")),
                    gap_3m_pp=row.get("gap_3m_pp"),
                    rank_pct=_row_rank_pct(row),
                    backfill=True,
                ),
            )
    history_weeks = sorted(set(history_weeks), reverse=True)[:TREND_WEEKS]
    rows = sorted(
        (_to_row(r, watchlist) for r in latest["rows"]),
        key=lambda r: (_SEVERITY.get(r.status, 9), -(r.rank_pct if r.rank_pct is not None else 0)),
    )
    long_term = _load_long_term([r.code for r in rows], db)
    funds = [
        ReplacementFund(
            code=row.code, name=row.name, current=row,
            trend=list(trend_by_code.get(row.code, {}).values()),
            long_term=long_term.get(row.code, LongTermStat()),
        )
        for row in rows
    ]
    statuses = [f.current.status for f in funds]
    return ReplacementWeeklyResponse(
        week=str(latest["week"]),
        preview=bool(latest.get("preview")),
        run_id=latest.get("run_id"),
        started_at=latest.get("start"),
        total=len(funds),
        failed=sum(1 for s in statuses if s == "unavailable"),
        new_candidates=sum(1 for f in funds if f.current.new_candidate),
        funds=funds,
        history_weeks=history_weeks,
    )
