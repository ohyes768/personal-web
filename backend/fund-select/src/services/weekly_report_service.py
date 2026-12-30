"""大浪淘基研究室 · 每周严选股基周报聚合与等权净值记账服务。

核心口径（与 P1-P6 模板一一对应）：
1. 基于 discovery-stock v3 最新完整冻结周全量达标池（方案 A，不设历史在榜率下限）
2. 纯化主动股基：剔除指数型/REITs + 剔除 3 年最大回撤 < 6% 的低波固收+灵活配置
3. A/C 同基份额去重（优先保留 A 份额），TOP10 按 3 年夏普客观原样排名
4. 等权净值曲线严格使用上一期已冻结名单 P_{t-1} 计算本周涨跌（零未来函数）
5. 全池风险雷达遵循「长选短警」（只预警不踢出，含池内身份标 + 逼近 -30% 红线）
6. 支持对高热度/评论区点名基金运行同款 8 道筛子客观体检
"""
from __future__ import annotations

import json
import re
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from statistics import median
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from src.db.models import (
    Fund,
    FundAchievementRank,
    FundPerformance,
    FundRiskMetrics,
    MarketFundRank,
    SharpeBoardObservation,
    SharpeBoardWeek,
    WeeklyReportSnapshot,
)
from src.services.sharpe_board_service import get_profile
from src.utils.config import DATA_DIR
from src.utils.logger import setup_logger
from src.utils.rank import parse_peer_rank

logger = setup_logger("fund-select.weekly-report")

SOURCE = "discovery-stock"
PROFILE_VERSION = "v3"
LOW_VOL_FLEX_DD_THRESHOLD = 6.0  # 混合型-灵活 3 年最大回撤绝对值 < 6% 视为低波固收+
DD_NEAR_LIMIT_THRESHOLD = -27.5  # 3 年最大回撤 ≤ -27.5%（距 -30% 出池红线 ≤ 2.5%）触发逼近预警
EXCLUDED_SUBTYPE_PREFIXES = ("指数型", "QDII-REITs", "Reits", "REITs")

# A/C 份额后缀匹配：仅当前一个字符不是英文字母时才剥离（避免误伤 LOF / ETF / QDII）
_SHARE_SUFFIX_RE = re.compile(r"^(.*?[^A-Za-z])([A-Z])类?$")
_SHARE_PRIORITY = {"A": 0, "": 1, "B": 2, "C": 3, "D": 4, "E": 5, "I": 6}


def strip_share_class(name: str) -> tuple[str, str]:
    """剥离基金名称尾部份额标识（A/C 等），返回 (base_name, share_class)。"""
    cleaned = (name or "").strip()
    m = _SHARE_SUFFIX_RE.match(cleaned)
    if not m:
        return cleaned, ""
    return m.group(1).strip(), m.group(2)


def is_excluded_non_active_equity(
    market_subtype: str | None,
    dd_3y: float | None,
) -> tuple[bool, str | None]:
    """判断基金是否应从「主动股基严选池」纯化剔除。"""
    sub = (market_subtype or "").strip()
    for prefix in EXCLUDED_SUBTYPE_PREFIXES:
        if sub.startswith(prefix):
            return True, "index_or_reit"
    if sub == "混合型-灵活" and dd_3y is not None and abs(dd_3y) < LOW_VOL_FLEX_DD_THRESHOLD:
        return True, "low_vol_fixed_plus"
    return False, None


def deduplicate_share_classes(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """同基金多份额（A/C）合并去重，优先保留 A 份额。"""
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        base, share = strip_share_class(row["name"])
        row["_base_name"] = base
        row["_share_class"] = share
        groups.setdefault(base, []).append(row)

    picked: list[dict[str, Any]] = []
    for candidates in groups.values():
        candidates.sort(
            key=lambda r: (
                _SHARE_PRIORITY.get(r["_share_class"], 99),
                -(r.get("size_yi") or 0.0),
                -(r.get("sharpe") or 0.0),
                r["code"],
            )
        )
        winner = dict(candidates[0])
        winner.pop("_base_name", None)
        winner.pop("_share_class", None)
        picked.append(winner)

    picked.sort(key=lambda r: (-(r.get("sharpe") or 0.0), -(r.get("ret_3y") or -9999.0), r["code"]))
    return picked


def _fetch_index_series_safe(
    index_code: str,
    start_date: str,
    end_date: str,
) -> list[tuple[str, float]]:
    """安全拉取基准指数日线收盘价 [(YYYY-MM-DD, close), ...]，离线/失败返回空列表。"""
    try:
        import akshare as ak

        if index_code == "930950":
            df = ak.stock_zh_index_hist_csindex(
                symbol="930950",
                start_date=start_date.replace("-", ""),
                end_date=end_date.replace("-", ""),
            )
            if df is None or df.empty:
                return []
            date_col = "日期" if "日期" in df.columns else df.columns[0]
            close_col = "收盘" if "收盘" in df.columns else df.columns[4]
            out = []
            for _, r in df.iterrows():
                d = str(r[date_col])[:10]
                v = float(r[close_col])
                if v > 0:
                    out.append((d, v))
            return sorted(out, key=lambda x: x[0])

        if index_code == "sh000300":
            df = ak.stock_zh_index_daily(symbol="sh000300")
            if df is None or df.empty:
                return []
            out = []
            for _, r in df.iterrows():
                d = str(r["date"])[:10]
                if start_date <= d <= end_date:
                    v = float(r["close"])
                    if v > 0:
                        out.append((d, v))
            return sorted(out, key=lambda x: x[0])
    except Exception as exc:
        logger.warning("拉取基准指数 %s 失败（降级跳过）: %s", index_code, exc)
    return []


def compute_series_stats(series: list[tuple[str, float]]) -> dict[str, float | str | None]:
    """根据 [(date, close)] 计算区间收益、最大回撤、最新值及日期。"""
    if len(series) < 2:
        return {"ret_pct": None, "max_dd_pct": None, "latest_date": None, "latest_close": None}
    closes = [v for _, v in series]
    ret_pct = round((closes[-1] / closes[0] - 1.0) * 100.0, 2)
    peak = closes[0]
    max_dd = 0.0
    for c in closes:
        if c > peak:
            peak = c
        dd = (c / peak - 1.0) * 100.0
        if dd < max_dd:
            max_dd = dd
    return {
        "ret_pct": ret_pct,
        "max_dd_pct": round(max_dd, 2),
        "latest_date": series[-1][0],
        "latest_close": round(closes[-1], 4),
    }


def _fetch_benchmarks_summary(as_of: date, prev_as_of: str | None) -> dict[str, Any]:
    """拉取中证偏股基金指数(930950)与沪深300(sh000300)的 3 年统计及本周涨跌。"""
    start_3y = (as_of - timedelta(days=365 * 3 + 10)).isoformat()
    end_str = as_of.isoformat()
    s_fund = _fetch_index_series_safe("930950", start_3y, end_str)
    s_hs300 = _fetch_index_series_safe("sh000300", start_3y, end_str)

    def _window_ret(series: list[tuple[str, float]], since_iso: str | None) -> float | None:
        if not series or not since_iso:
            return None
        before = [v for d, v in series if d <= since_iso]
        after = [v for d, v in series if d <= end_str]
        if not before or not after or before[-1] <= 0:
            return None
        return round((after[-1] / before[-1] - 1.0) * 100.0, 2)

    d_3m = (as_of - timedelta(days=92)).isoformat()
    stats_fund_3y = compute_series_stats(s_fund)
    stats_hs300_3y = compute_series_stats(s_hs300)
    return {
        "csi_equity_fund": {
            "code": "930950",
            "name": "中证偏股基金指数",
            "ret_3y_pct": stats_fund_3y["ret_pct"],
            "dd_3y_pct": stats_fund_3y["max_dd_pct"],
            "ret_3m_pct": _window_ret(s_fund, d_3m),
            "weekly_ret_pct": _window_ret(s_fund, prev_as_of),
            "as_of_date": stats_fund_3y["latest_date"],
        },
        "hs300": {
            "code": "000300",
            "name": "沪深300",
            "ret_3y_pct": stats_hs300_3y["ret_pct"],
            "dd_3y_pct": stats_hs300_3y["max_dd_pct"],
            "ret_3m_pct": _window_ret(s_hs300, d_3m),
            "weekly_ret_pct": _window_ret(s_hs300, prev_as_of),
            "as_of_date": stats_hs300_3y["latest_date"],
        },
    }


def _load_replacement_latest_map(evidence_path: Path | None = None) -> dict[str, dict[str, Any]]:
    """读取最新一期非 preview 的换基周检证据（按 code 索引）。"""
    path = evidence_path or (DATA_DIR / "scheduler" / "fund_replacement_weeks.jsonl")
    latest: dict[str, dict[str, Any]] = {}
    if not path.exists():
        return latest
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                rec = json.loads(line)
                if rec.get("preview"):
                    continue
                for row in rec.get("rows", []):
                    code = row.get("code")
                    if not code:
                        continue
                    old = latest.get(code)
                    if old is None or str(row.get("week", "")) >= str(old.get("week", "")):
                        latest[code] = row
            except (ValueError, KeyError, TypeError):
                continue
    return latest


def _query_peer_3m_map(db: Session, codes: list[str]) -> dict[str, dict[str, Any]]:
    """查询批量基金的近 3 月同类排名分位（来自 fund_achievement_rank）。"""
    if not codes:
        return {}
    rows = db.execute(
        select(FundAchievementRank).where(
            FundAchievementRank.code.in_(codes),
            FundAchievementRank.period_kind == "阶段业绩",
            FundAchievementRank.period == "近3月",
        )
    ).scalars().all()
    out: dict[str, dict[str, Any]] = {}
    for r in rows:
        parsed = parse_peer_rank(r.peer_rank)
        if parsed is not None:
            out[r.code] = {
                "pct": parsed["pct"],
                "rank": parsed["rank"],
                "total": parsed["total"],
                "ret_3m": r.ret,
                "as_of_date": r.as_of_date.isoformat() if r.as_of_date else None,
            }
    return out


def _query_yearly_qualified_map(db: Session, codes: list[str], top_pct: float = 25.0) -> dict[str, int]:
    """统计最近 3 个完整自然年中单年同类前 25% 的达标年数。"""
    if not codes:
        return {}
    rows = db.execute(
        select(FundAchievementRank).where(
            FundAchievementRank.code.in_(codes),
            FundAchievementRank.period_kind == "年度业绩",
        )
    ).scalars().all()
    by_code: dict[str, list[tuple[int, float]]] = {}
    for r in rows:
        if not (r.period and r.period.isdigit() and len(r.period) == 4):
            continue
        parsed = parse_peer_rank(r.peer_rank)
        if parsed is not None:
            by_code.setdefault(r.code, []).append((int(r.period), parsed["pct"]))
    out: dict[str, int] = {}
    for code, entries in by_code.items():
        entries.sort(key=lambda x: x[0], reverse=True)
        recent3 = entries[:3]
        out[code] = sum(1 for _, pct in recent3 if pct <= top_pct)
    return out


def _attribute_exit_reason(
    db: Session,
    code: str,
    yearly_map: dict[str, int],
) -> str:
    """为本周移出严选池的基金给出客观的规则归因。"""
    fund = db.get(Fund, code)
    perf = db.get(FundPerformance, code)
    risk = db.get(FundRiskMetrics, code)
    reasons: list[str] = []
    if perf and perf.dd_3y is not None and perf.dd_3y < -30.0:
        reasons.append(f"3年回撤 {perf.dd_3y:.1f}% 破红线")
    if risk and risk.sharpe is not None and risk.sharpe < 0.8:
        reasons.append(f"3年夏普降至 {risk.sharpe:.2f}")
    if risk and risk.ir is not None and risk.ir < 0.5:
        reasons.append(f"信息比降至 {risk.ir:.2f}")
    if perf and perf.ret_3y is not None and perf.ret_3y < 20.0:
        reasons.append(f"3年收益降至 {perf.ret_3y:.1f}%")
    if fund and fund.size_yi is not None and fund.size_yi < 5.0:
        reasons.append(f"规模降至 {fund.size_yi:.1f}亿")
    mgr_exp = (fund.mgr_experience_years_max or fund.mgr_experience_years) if fund else None
    if mgr_exp is not None and mgr_exp < 5.0:
        reasons.append(f"经理年限 {mgr_exp:.1f}年")
    if yearly_map.get(code, 2) < 2:
        reasons.append("近3年同类前25%未满2年")
    return " · ".join(reasons[:2]) if reasons else "未通过本周 v3 量化门槛"


def evaluate_checkup_funds(
    db: Session,
    codes: list[str],
    pool_codes_set: set[str],
    labels_by_code: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """用同款 8 道筛子 + 短期跑输雷达对指定基金（热门基/粉丝点名基）做客观体检。"""
    clean_codes = [c.strip() for c in codes if re.fullmatch(r"[0-9]{6}", c.strip())]
    if not clean_codes:
        return []
    peer_3m_map = _query_peer_3m_map(db, clean_codes)
    yearly_map = _query_yearly_qualified_map(db, clean_codes)
    results: list[dict[str, Any]] = []
    for code in clean_codes:
        fund = db.get(Fund, code)
        perf = db.get(FundPerformance, code)
        risk = db.get(FundRiskMetrics, code)
        mrank = db.get(MarketFundRank, code)
        if not fund:
            continue
        ret_3y = perf.ret_3y if (perf and perf.ret_3y is not None) else (mrank.ret_3y if mrank else None)
        dd_3y = perf.dd_3y if perf else None
        sharpe = risk.sharpe if risk else None
        ir = risk.ir if risk else None
        size_yi = fund.size_yi
        mgr_exp = fund.mgr_experience_years_max if fund.mgr_experience_years_max is not None else fund.mgr_experience_years
        age_years = fund.age_years
        yearly_q = yearly_map.get(code)
        peer_3m = peer_3m_map.get(code)

        checks: list[dict[str, Any]] = []
        failed_names: list[str] = []

        if dd_3y is not None and dd_3y < -30.0:
            checks.append({"label": "3年最大回撤", "value": f"{dd_3y:.1f}%", "rule": "红线 ≤30% ✗", "status": "fail"})
            failed_names.append("回撤超标")
        if sharpe is not None and sharpe < 0.8:
            checks.append({"label": "3年夏普", "value": f"{sharpe:.2f}", "rule": "红线 ≥0.8 ✗", "status": "fail"})
            failed_names.append("夏普未达线")
        if yearly_q is not None and yearly_q < 2:
            checks.append({"label": "3中2前25%", "value": f"仅 {yearly_q} 年", "rule": "须≥2年达标 ✗", "status": "fail"})
            failed_names.append("稳健度未过线")
        if mgr_exp is not None and mgr_exp < 5.0:
            checks.append({"label": "经理年限", "value": f"{mgr_exp:.1f} 年", "rule": "红线 ≥5年 ✗", "status": "fail"})
            failed_names.append("经理资历未满5年")
        if ret_3y is not None and ret_3y < 20.0:
            checks.append({"label": "近3年收益", "value": f"{ret_3y:+.1f}%", "rule": "红线 ≥20% ✗", "status": "fail"})
            failed_names.append("3年收益未达线")
        if ir is not None and ir < 0.5:
            checks.append({"label": "信息比 IR", "value": f"{ir:.2f}", "rule": "红线 ≥0.5 ✗", "status": "fail"})
            failed_names.append("超额稳定性不足")
        if size_yi is not None and size_yi < 5.0:
            checks.append({"label": "基金规模", "value": f"{size_yi:.1f} 亿", "rule": "红线 ≥5亿 ✗", "status": "fail"})
            failed_names.append("规模偏小")
        if age_years is not None and age_years < 3.0:
            checks.append({"label": "成立年限", "value": f"{age_years:.1f} 年", "rule": "红线 ≥3年 ✗", "status": "fail"})
            failed_names.append("成立未满3年")

        failed_count = len(checks)
        # 补足 3 格展示（优先补充跑输雷达或当前核心指标）
        if len(checks) < 3 and peer_3m is not None:
            pct = peer_3m["pct"]
            is_weak = pct >= 66.7
            val_str = f"后{round(100 - pct)}%" if is_weak else f"前{round(pct)}%"
            checks.append({
                "label": "近3月同类",
                "value": val_str,
                "rule": "近3月偏弱 ⚠" if is_weak else "短期正常 ✓",
                "status": "warn" if is_weak else "pass",
            })
        if len(checks) < 3 and dd_3y is not None and all(c["label"] != "3年最大回撤" for c in checks):
            checks.append({"label": "3年最大回撤", "value": f"{dd_3y:.1f}%", "rule": "红线 ≤30% ✓", "status": "pass"})
        if len(checks) < 3 and sharpe is not None and all(c["label"] != "3年夏普" for c in checks):
            checks.append({"label": "3年夏普", "value": f"{sharpe:.2f}", "rule": "红线 ≥0.8 ✓", "status": "pass"})

        in_pool = code in pool_codes_set
        if in_pool:
            verdict = "已在严选池内"
            summary = "已通过全部 8 道量化红线，当前位列严选池"
        else:
            verdict = f"未入池 · 卡 {failed_count} 项" if failed_count > 0 else "未入池 · 数据待补"
            summary = (
                "、".join(failed_names[:3]) + "，暂不入池"
                if failed_names
                else "未满足全部 8 道红线或样本不完整，暂不入池"
            )
        results.append({
            "code": code,
            "name": fund.name,
            "tag": (labels_by_code or {}).get(code, "市场高热度 · 代表基"),
            "in_pool": in_pool,
            "failed_count": failed_count,
            "verdict": verdict,
            "metrics": checks[:3],
            "summary": summary,
        })
    return results


def _auto_pick_hot_non_pool_codes(db: Session, pool_codes_set: set[str], limit: int = 2) -> list[str]:
    """当未手工指定体检代码时，从库内挑 2 只规模靠前、未入池且有完整业绩/风险指标的主动股基。"""
    profile = get_profile(SOURCE, PROFILE_VERSION)
    subtypes = [s for s in profile["market_subtypes"] if not any(s.startswith(p) for p in EXCLUDED_SUBTYPE_PREFIXES)]
    rows = db.execute(
        select(Fund.code, Fund.name, Fund.size_yi, FundPerformance.dd_3y, FundRiskMetrics.sharpe)
        .join(FundPerformance, FundPerformance.code == Fund.code)
        .join(FundRiskMetrics, FundRiskMetrics.code == Fund.code)
        .where(
            Fund.is_active.is_(True),
            Fund.market_subtype.in_(subtypes),
            Fund.size_yi.is_not(None),
            FundPerformance.dd_3y.is_not(None),
            FundRiskMetrics.sharpe.is_not(None),
        )
        .order_by(desc(Fund.size_yi))
        .limit(80)
    ).all()
    picked: list[str] = []
    seen_bases: set[str] = set()
    for code, name, _size, dd_3y, sharpe in rows:
        if code in pool_codes_set:
            continue
        # 挑有明显卡红线的代表基（回撤超 -30% 或夏普 < 0.8），体检对比最直观
        if not ((dd_3y is not None and dd_3y < -30.0) or (sharpe is not None and sharpe < 0.8)):
            continue
        base, _ = strip_share_class(name)
        if base in seen_bases:
            continue
        seen_bases.add(base)
        picked.append(code)
        if len(picked) >= limit:
            break
    return picked


def build_weekly_report_payload(
    db: Session,
    *,
    week_start: date | None = None,
    checkup_codes: list[str] | None = None,
    live_bench: bool = True,
    evidence_path: Path | None = None,
) -> dict[str, Any]:
    """实时聚合指定周（默认最新 complete 周）的周报完整结构化数据。"""
    profile = get_profile(SOURCE, PROFILE_VERSION)

    # 1. 定位目标完整冻结周
    wk_stmt = select(SharpeBoardWeek).where(
        SharpeBoardWeek.source == SOURCE,
        SharpeBoardWeek.profile_version == PROFILE_VERSION,
        SharpeBoardWeek.status == "complete",
    )
    if week_start is not None:
        wk_stmt = wk_stmt.where(SharpeBoardWeek.week_start == week_start)
    target_week = db.execute(wk_stmt.order_by(desc(SharpeBoardWeek.week_start)).limit(1)).scalar_one_or_none()
    if target_week is None:
        raise ValueError("尚未找到已完整冻结的 discovery-stock v3 夏普榜单周数据")

    week_iso = target_week.week_start.isoformat()
    as_of_dt = (target_week.finished_at or target_week.started_at).date()
    as_of_iso = as_of_dt.isoformat()

    # 2. 读取该周全部观测 + 补齐基金信息/业绩/风险
    obs_rows = db.execute(
        select(SharpeBoardObservation, Fund, FundPerformance, FundRiskMetrics, MarketFundRank)
        .outerjoin(Fund, Fund.code == SharpeBoardObservation.code)
        .outerjoin(FundPerformance, FundPerformance.code == SharpeBoardObservation.code)
        .outerjoin(FundRiskMetrics, FundRiskMetrics.code == SharpeBoardObservation.code)
        .outerjoin(MarketFundRank, MarketFundRank.code == SharpeBoardObservation.code)
        .where(SharpeBoardObservation.week_id == target_week.id)
    ).all()

    raw_count = len(obs_rows)
    excluded_index = 0
    excluded_fixed_plus = 0
    active_candidates: list[dict[str, Any]] = []
    for obs, fund, perf, risk, mrank in obs_rows:
        subtype = fund.market_subtype if fund else None
        dd_3y = perf.dd_3y if perf else None
        excluded, reason = is_excluded_non_active_equity(subtype, dd_3y)
        if excluded:
            if reason == "index_or_reit":
                excluded_index += 1
            else:
                excluded_fixed_plus += 1
            continue
        ret_3y = perf.ret_3y if (perf and perf.ret_3y is not None) else (mrank.ret_3y if mrank else None)
        ret_1y = perf.ret_1y if (perf and perf.ret_1y is not None) else (mrank.ret_1y if mrank else None)
        mgr_exp = None
        if fund:
            mgr_exp = fund.mgr_experience_years_max if fund.mgr_experience_years_max is not None else fund.mgr_experience_years
        active_candidates.append({
            "code": obs.code,
            "name": (fund.name if fund and fund.name else obs.name),
            "market_subtype": subtype,
            "sharpe": round(float(obs.sharpe), 2),
            "ir": round(float(risk.ir), 2) if (risk and risk.ir is not None) else None,
            "ret_3y": round(float(ret_3y), 2) if ret_3y is not None else None,
            "ret_1y": round(float(ret_1y), 2) if ret_1y is not None else None,
            "ret_1w": round(float(mrank.ret_1w), 2) if (mrank and mrank.ret_1w is not None) else None,
            "ret_3m": round(float(mrank.ret_3m), 2) if (mrank and mrank.ret_3m is not None) else None,
            "dd_3y": round(float(dd_3y), 2) if dd_3y is not None else None,
            "size_yi": round(float(fund.size_yi), 1) if (fund and fund.size_yi is not None) else None,
            "mgr_name": fund.mgr_name if fund else None,
            "mgr_exp": round(float(mgr_exp), 1) if mgr_exp is not None else None,
            "nav_latest": perf.nav_latest if perf else (mrank.nav_latest if mrank else None),
            "nav_date": (
                perf.nav_date.isoformat() if (perf and perf.nav_date)
                else (mrank.nav_date.isoformat() if (mrank and mrank.nav_date) else None)
            ),
        })

    pool = deduplicate_share_classes(active_candidates)
    pool_count = len(pool)
    pool_codes = [item["code"] for item in pool]
    pool_codes_set = set(pool_codes)

    # 3. 统计近 52 周夏普达标周数（直接复用 sharpe_board_observations）
    recent_weeks = db.execute(
        select(SharpeBoardWeek.id, SharpeBoardWeek.week_start)
        .where(
            SharpeBoardWeek.source == SOURCE,
            SharpeBoardWeek.profile_version == PROFILE_VERSION,
            SharpeBoardWeek.status == "complete",
            SharpeBoardWeek.week_start <= target_week.week_start,
        )
        .order_by(desc(SharpeBoardWeek.week_start))
        .limit(52)
    ).all()
    recent_week_ids = [w[0] for w in recent_weeks]
    evaluable_weeks = len(recent_week_ids)
    qualified_count_map: dict[str, int] = {}
    if recent_week_ids and pool_codes:
        obs_hist = db.execute(
            select(SharpeBoardObservation.code, SharpeBoardObservation.week_id).where(
                SharpeBoardObservation.week_id.in_(recent_week_ids),
                SharpeBoardObservation.code.in_(pool_codes),
            )
        ).all()
        for c, _wid in obs_hist:
            qualified_count_map[c] = qualified_count_map.get(c, 0) + 1

    # 4. 补齐近 3 月同类分位 & 排名序号
    peer_3m_map = _query_peer_3m_map(db, pool_codes)
    for idx, item in enumerate(pool, 1):
        item["rank"] = idx
        item["qualified_weeks"] = qualified_count_map.get(item["code"], 1)
        item["evaluable_weeks"] = evaluable_weeks
        p3m = peer_3m_map.get(item["code"])
        item["peer_3m_pct"] = p3m["pct"] if p3m else None

    # 5. 查询历史记账快照（零未来函数：只看 week_start < 当前周的最近一条）
    prior_snapshots = db.execute(
        select(WeeklyReportSnapshot)
        .where(WeeklyReportSnapshot.week_start < week_iso)
        .order_by(WeeklyReportSnapshot.week_start.asc())
    ).scalars().all()
    prev_snap = prior_snapshots[-1] if prior_snapshots else None
    existing_snap = db.get(WeeklyReportSnapshot, week_iso)

    episode_no = existing_snap.episode_no if existing_snap else ((prev_snap.episode_no + 1) if prev_snap else 1)

    # 6. 基准指数（930950 & 沪深300）
    benchmarks = (
        _fetch_benchmarks_summary(as_of_dt, prev_snap.as_of_date if prev_snap else None)
        if live_bench
        else {
            "csi_equity_fund": {"code": "930950", "name": "中证偏股基金指数", "ret_3y_pct": None, "dd_3y_pct": None, "ret_3m_pct": None, "weekly_ret_pct": None, "as_of_date": None},
            "hs300": {"code": "000300", "name": "沪深300", "ret_3y_pct": None, "dd_3y_pct": None, "ret_3m_pct": None, "weekly_ret_pct": None, "as_of_date": None},
        }
    )

    # 7. 等权净值记账 + 进出池名单
    prev_pool_list: list[dict[str, Any]] = json.loads(prev_snap.pool_codes_json) if prev_snap else []
    prev_codes_map = {x["code"]: x for x in prev_pool_list}
    entered: list[dict[str, Any]] = []
    exited: list[dict[str, Any]] = []

    if prev_snap is None:
        pool_nav = 1.0
        bench_fund_nav = 1.0
        bench_hs300_nav = 1.0
        pool_weekly_ret = None
        bench_fund_weekly_ret = None
        bench_hs300_weekly_ret = None
        for item in pool:
            item["is_new"] = False
    else:
        # 用 P_{t-1} 计算本周等权涨跌（严格零未来函数）
        prev_codes = list(prev_codes_map.keys())
        mrank_rows = {
            r.code: r
            for r in db.execute(select(MarketFundRank).where(MarketFundRank.code.in_(prev_codes))).scalars().all()
        }
        perf_rows = {
            r.code: r
            for r in db.execute(select(FundPerformance).where(FundPerformance.code.in_(prev_codes))).scalars().all()
        }
        weekly_rets: list[float] = []
        for c, prev_info in prev_codes_map.items():
            mr = mrank_rows.get(c)
            pf = perf_rows.get(c)
            if mr and mr.ret_1w is not None and mr.nav_date and mr.nav_date >= target_week.week_start:
                weekly_rets.append(float(mr.ret_1w))
            elif pf and pf.nav_latest and prev_info.get("nav_latest") and prev_info["nav_latest"] > 0:
                weekly_rets.append((pf.nav_latest / prev_info["nav_latest"] - 1.0) * 100.0)
        pool_weekly_ret = round(sum(weekly_rets) / len(weekly_rets), 2) if weekly_rets else 0.0
        pool_nav = round(prev_snap.pool_nav * (1.0 + pool_weekly_ret / 100.0), 4)
        bench_fund_weekly_ret = benchmarks["csi_equity_fund"]["weekly_ret_pct"]
        bench_hs300_weekly_ret = benchmarks["hs300"]["weekly_ret_pct"]
        bench_fund_nav = round(prev_snap.bench_fund_nav * (1.0 + (bench_fund_weekly_ret or 0.0) / 100.0), 4)
        bench_hs300_nav = round(prev_snap.bench_hs300_nav * (1.0 + (bench_hs300_weekly_ret or 0.0) / 100.0), 4)

        for item in pool:
            is_new = item["code"] not in prev_codes_map
            item["is_new"] = is_new
            if is_new:
                entered.append({
                    "code": item["code"],
                    "name": item["name"],
                    "sharpe": item["sharpe"],
                    "dd_3y": item["dd_3y"],
                    "reason": f"3年夏普 {item['sharpe']:.2f} 达标入池",
                })
        exited_codes = [c for c in prev_codes if c not in pool_codes_set]
        yearly_exit_map = _query_yearly_qualified_map(db, exited_codes)
        for c in exited_codes:
            prev_info = prev_codes_map[c]
            exited.append({
                "code": c,
                "name": prev_info.get("name", c),
                "reason": _attribute_exit_reason(db, c, yearly_exit_map),
            })

    # 8. 构建历史净值曲线序列（供 P2-B SVG 渲染）
    curve: list[dict[str, Any]] = [
        {
            "episode_no": s.episode_no,
            "week_start": s.week_start,
            "as_of_date": s.as_of_date,
            "pool_nav": s.pool_nav,
            "bench_fund_nav": s.bench_fund_nav,
            "bench_hs300_nav": s.bench_hs300_nav,
        }
        for s in prior_snapshots
    ]
    curve.append({
        "episode_no": episode_no,
        "week_start": week_iso,
        "as_of_date": as_of_iso,
        "pool_nav": pool_nav,
        "bench_fund_nav": bench_fund_nav,
        "bench_hs300_nav": bench_hs300_nav,
    })

    # 计算曲线累计表现与最大回撤对比
    def _curve_dd(navs: list[float]) -> float:
        if len(navs) < 2:
            return 0.0
        peak, mdd = navs[0], 0.0
        for v in navs:
            if v > peak:
                peak = v
            dd = (v / peak - 1.0) * 100.0
            if dd < mdd:
                mdd = dd
        return round(mdd, 2)

    pool_cum_ret = round((pool_nav - 1.0) * 100.0, 2)
    bench_cum_ret = round((bench_fund_nav - 1.0) * 100.0, 2)
    excess_cum_ret = round(pool_cum_ret - bench_cum_ret, 2)
    pool_curve_dd = _curve_dd([c["pool_nav"] for c in curve])
    bench_curve_dd = _curve_dd([c["bench_fund_nav"] for c in curve])

    # 9. 全池 Scheme 2 风险雷达（只预警不踢出 + 身份标）
    repl_map = _load_replacement_latest_map(evidence_path)
    alerts: list[dict[str, Any]] = []
    bench_3m = benchmarks["csi_equity_fund"].get("ret_3m_pct")

    for item in pool:
        code = item["code"]
        rank = item["rank"]
        identity = f"TOP{rank} 异动" if rank <= 10 else f"{pool_count}只池内 #{rank}"
        is_top10 = rank <= 10

        # A. 基金经理变更检测（对照上一期冻结快照）
        prev_info = prev_codes_map.get(code)
        if prev_info and prev_info.get("mgr_name") and item.get("mgr_name") and prev_info["mgr_name"] != item["mgr_name"]:
            alerts.append({
                "type": "manager_change",
                "severity": "red",
                "badge": "基金经理变更",
                "code": code,
                "name": item["name"],
                "pool_rank": rank,
                "pool_identity": identity,
                "is_top10": is_top10,
                "kpis": [
                    {"label": "原基金经理", "value": prev_info["mgr_name"], "tone": "neutral"},
                    {"label": "现基金经理", "value": item["mgr_name"], "tone": "alert"},
                    {"label": "池内状态", "value": "3年仍在池", "tone": "neutral"},
                ],
                "note": "在管基金经理发生变更 · 重点跟踪后续业绩稳定性",
            })

        # B. 业绩跑输雷达（优先复用雪球周检连续周数，其次用库内近3月同类后1/3）
        repl = repl_map.get(code)
        if repl and repl.get("status") in ("consider_replace", "watch"):
            is_red = repl["status"] == "consider_replace"
            rank_tail = round(100.0 - float(repl.get("rank", 0)) / max(float(repl.get("rank_total", 1)), 1.0) * 100.0)
            gap_3m = repl.get("gap_3m_pp")
            alerts.append({
                "type": "sustained_lag" if is_red else "short_weak",
                "severity": "red" if is_red else "amber",
                "badge": "重点预警 · 持续跑输" if is_red else "短期偏弱 · 观察",
                "code": code,
                "name": item["name"],
                "pool_rank": rank,
                "pool_identity": identity,
                "is_top10": is_top10,
                "kpis": [
                    {"label": "近3月同类", "value": f"后{max(rank_tail, 1)}%", "tone": "alert"},
                    {"label": "跑输基准", "value": f"{gap_3m:+.1f}%" if gap_3m is not None else "-", "tone": "alert"},
                    {"label": "连续触发", "value": f"{repl.get('streak', 1)} 周", "tone": "neutral"},
                ],
                "note": "近半年持续跑输基准 · 重点跟踪下周走势" if is_red else "短期偏弱暂不踢出 · 观察下周是否修复",
            })
        elif item.get("peer_3m_pct") is not None and item["peer_3m_pct"] >= 66.7:
            rank_tail = max(round(100.0 - item["peer_3m_pct"]), 1)
            ret_3m = item.get("ret_3m")
            gap_val = round(ret_3m - bench_3m, 1) if (ret_3m is not None and bench_3m is not None) else None
            # 仅当同时跑输偏股指数（或无基准对比但近3月为负）时亮灯
            if (gap_val is not None and gap_val < 0) or (gap_val is None and ret_3m is not None and ret_3m < 0):
                alerts.append({
                    "type": "short_weak",
                    "severity": "amber",
                    "badge": "短期偏弱 · 观察",
                    "code": code,
                    "name": item["name"],
                    "pool_rank": rank,
                    "pool_identity": identity,
                    "is_top10": is_top10,
                    "kpis": [
                        {"label": "近3月同类", "value": f"后{rank_tail}%", "tone": "alert"},
                        {"label": "近3月收益", "value": f"{ret_3m:+.1f}%" if ret_3m is not None else "-", "tone": "alert"},
                        {"label": "对比偏股指", "value": f"{gap_val:+.1f}%" if gap_val is not None else "-", "tone": "neutral"},
                    ],
                    "note": "短期偏弱暂不踢出 · 观察下周是否修复",
                })

        # C. 逼近 -30% 出池回撤红线
        if item.get("dd_3y") is not None and item["dd_3y"] <= DD_NEAR_LIMIT_THRESHOLD:
            buffer_pct = round(30.0 - abs(item["dd_3y"]), 2)
            alerts.append({
                "type": "dd_near_limit",
                "severity": "info",
                "badge": "逼近出池红线",
                "code": code,
                "name": item["name"],
                "pool_rank": rank,
                "pool_identity": identity,
                "is_top10": is_top10,
                "kpis": [
                    {"label": "3年最大回撤", "value": f"{item['dd_3y']:.2f}%", "tone": "alert"},
                    {"label": "出池红线", "value": "-30.0%", "tone": "neutral"},
                    {"label": "安全缓冲", "value": f"仅{max(buffer_pct, 0.0):.2f}%", "tone": "alert"},
                ],
                "note": "逼近 -30% 回撤红线 · 跌破将自动移出",
            })

    sev_order = {"sustained_lag": 0, "manager_change": 1, "short_weak": 2, "dd_near_limit": 3}
    alerts.sort(key=lambda a: (sev_order.get(a["type"], 9), a["pool_rank"]))

    # 10. 漏斗与严选池中位数统计（供 P2-A）
    all_subtypes = profile["market_subtypes"]
    active_subtypes = [s for s in all_subtypes if not any(s.startswith(p) for p in EXCLUDED_SUBTYPE_PREFIXES)]
    total_active_universe = db.execute(
        select(Fund.code).where(Fund.is_active.is_(True), Fund.market_subtype.in_(active_subtypes))
    ).scalars().all()
    prefilter_passed = db.execute(
        select(Fund.code)
        .join(MarketFundRank, MarketFundRank.code == Fund.code)
        .where(
            Fund.is_active.is_(True),
            Fund.market_subtype.in_(active_subtypes),
            MarketFundRank.ret_3y >= 20.0,
            Fund.size_yi >= 5.0,
        )
    ).scalars().all()

    sharpes = [x["sharpe"] for x in pool if x.get("sharpe") is not None]
    dds = [x["dd_3y"] for x in pool if x.get("dd_3y") is not None]
    rets = [x["ret_3y"] for x in pool if x.get("ret_3y") is not None]

    # 11. 热门基 / 粉丝基金体检（当预警 <= 1 或显式指定 checkup_codes 时提供）
    used_checkup_codes = checkup_codes or _auto_pick_hot_non_pool_codes(db, pool_codes_set, limit=2)
    checkups = evaluate_checkup_funds(db, used_checkup_codes, pool_codes_set)

    alert_counts = {
        "sustained_lag": sum(1 for a in alerts if a["type"] == "sustained_lag"),
        "short_weak": sum(1 for a in alerts if a["type"] == "short_weak"),
        "manager_change": sum(1 for a in alerts if a["type"] == "manager_change"),
        "dd_near_limit": sum(1 for a in alerts if a["type"] == "dd_near_limit"),
        "total": len(alerts),
    }

    return {
        "brand": {"name": "大浪淘基研究室", "en": "FUND SIFT LAB", "seal": "淘"},
        "meta": {
            "episode_no": episode_no,
            "week_start": week_iso,
            "as_of_date": as_of_iso,
            "source": SOURCE,
            "profile_version": PROFILE_VERSION,
            "is_episode_1": episode_no == 1,
            "saved_snapshot": existing_snap is not None,
        },
        "funnel": {
            "universe_active_equity": len(total_active_universe),
            "prefilter_passed": len(prefilter_passed),
            "v3_raw_qualified": raw_count,
            "excluded_index": excluded_index,
            "excluded_fixed_plus": excluded_fixed_plus,
            "pool_count": pool_count,
            "elimination_rate_pct": round(
                (1.0 - pool_count / max(len(total_active_universe), 1)) * 100.0, 1
            ),
        },
        "pool_stats": {
            "count": pool_count,
            "median_sharpe": round(median(sharpes), 2) if sharpes else None,
            "median_dd_3y": round(median(dds), 1) if dds else None,
            "median_ret_3y": round(median(rets), 1) if rets else None,
        },
        "tracking": {
            "pool_nav": pool_nav,
            "bench_fund_nav": bench_fund_nav,
            "bench_hs300_nav": bench_hs300_nav,
            "pool_weekly_return_pct": pool_weekly_ret,
            "bench_fund_weekly_return_pct": bench_fund_weekly_ret,
            "bench_hs300_weekly_return_pct": bench_hs300_weekly_ret,
            "pool_cum_return_pct": pool_cum_ret,
            "bench_fund_cum_return_pct": bench_cum_ret,
            "excess_cum_return_pct": excess_cum_ret,
            "pool_curve_dd_pct": pool_curve_dd,
            "bench_curve_dd_pct": bench_curve_dd,
            "weeks_tracked": len(curve),
            "curve": curve,
        },
        "benchmarks": benchmarks,
        "top10": pool[:10],
        "pool": pool,
        "changes": {"entered": entered, "exited": exited},
        "risk_radar": {
            "counts": alert_counts,
            "alerts": alerts,
            "mode": "alert" if len(alerts) >= 2 else "checkup",
        },
        "checkups": checkups,
    }


def save_weekly_report_snapshot(
    db: Session,
    *,
    week_start: date | None = None,
    checkup_codes: list[str] | None = None,
    live_bench: bool = True,
    evidence_path: Path | None = None,
) -> WeeklyReportSnapshot:
    """生成并持久化指定周的等权记账快照（同周幂等更新，不破坏 episode_no）。"""
    payload = build_weekly_report_payload(
        db,
        week_start=week_start,
        checkup_codes=checkup_codes,
        live_bench=live_bench,
        evidence_path=evidence_path,
    )
    meta = payload["meta"]
    tracking = payload["tracking"]
    wk_iso = meta["week_start"]

    snap = db.get(WeeklyReportSnapshot, wk_iso)
    if snap is None:
        snap = WeeklyReportSnapshot(
            week_start=wk_iso,
            episode_no=meta["episode_no"],
            created_at=datetime.now(UTC),
        )
        db.add(snap)

    snap.as_of_date = meta["as_of_date"]
    snap.pool_count = payload["pool_stats"]["count"]
    snap.pool_nav = tracking["pool_nav"]
    snap.bench_fund_nav = tracking["bench_fund_nav"]
    snap.bench_hs300_nav = tracking["bench_hs300_nav"]
    snap.pool_weekly_return_pct = tracking["pool_weekly_return_pct"]
    snap.bench_fund_weekly_return_pct = tracking["bench_fund_weekly_return_pct"]
    snap.bench_hs300_weekly_return_pct = tracking["bench_hs300_weekly_return_pct"]
    snap.pool_codes_json = json.dumps(
        [
            {
                "code": x["code"],
                "name": x["name"],
                "mgr_name": x.get("mgr_name"),
                "sharpe": x.get("sharpe"),
                "ret_3y": x.get("ret_3y"),
                "dd_3y": x.get("dd_3y"),
                "nav_latest": x.get("nav_latest"),
                "nav_date": x.get("nav_date"),
            }
            for x in payload["pool"]
        ],
        ensure_ascii=False,
    )
    snap.entered_json = json.dumps(payload["changes"]["entered"], ensure_ascii=False)
    snap.exited_json = json.dumps(payload["changes"]["exited"], ensure_ascii=False)
    snap.alerts_json = json.dumps(payload["risk_radar"]["alerts"], ensure_ascii=False)
    snap.payload_json = json.dumps(payload, ensure_ascii=False)
    snap.updated_at = datetime.now(UTC)

    db.commit()
    db.refresh(snap)
    return snap


def list_weekly_snapshots(db: Session, limit: int = 52) -> list[dict[str, Any]]:
    """返回已保存的历史周报记账快照摘要（最新在前）。"""
    rows = db.execute(
        select(WeeklyReportSnapshot).order_by(desc(WeeklyReportSnapshot.week_start)).limit(limit)
    ).scalars().all()
    return [
        {
            "episode_no": s.episode_no,
            "week_start": s.week_start,
            "as_of_date": s.as_of_date,
            "pool_count": s.pool_count,
            "pool_nav": s.pool_nav,
            "bench_fund_nav": s.bench_fund_nav,
            "bench_hs300_nav": s.bench_hs300_nav,
            "pool_weekly_return_pct": s.pool_weekly_return_pct,
            "bench_fund_weekly_return_pct": s.bench_fund_weekly_return_pct,
        }
        for s in rows
    ]
