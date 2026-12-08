"""Weekly replacement candidates use dated, consistent Snowball observations."""
import json
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pandas as pd
import pytest


def sample(end, rank=70, fund=-0.10, baseline=-0.04, half=-0.08):
    def curve(start, value, benchmark):
        return {"result_code": 0, "data": {"fund_nav_growth": [
            {"date": start.isoformat(), "value": "0", "performance_value": "0"},
            {"date": end.isoformat(), "value": str(value), "performance_value": str(benchmark),
             "than_value": "-0.99"},
        ]}}
    achievement = pd.DataFrame([{"业绩类型": "阶段业绩", "周期": "近3月",
                                 "本产品区间收益": fund * 100,
                                 "周期收益同类排名": f"{rank}/100"}])
    return achievement, curve(end - timedelta(days=90), fund, baseline), curve(end - timedelta(days=181), half, -0.02)


def evidence(end, **kwargs):
    from src.scheduler.fund_replacement import parse_evidence
    return parse_evidence(*sample(end, **kwargs), expected_end=end)


def test_use_fund_benchmark_not_hs300_and_exact_rank_boundary():
    from src.scheduler.fund_replacement import evaluate

    week = date(2026, 12, 7)
    e = evidence(week + timedelta(days=4), rank=67)
    assert e["benchmark_3m_pct"] == -4
    assert evaluate(week, e, None)["status"] == "watch"
    assert evaluate(week, {**e, "rank": 66}, None)["status"] == "normal"


@pytest.mark.parametrize("bad", ["stale", "mismatch", "missing_benchmark", "wrong_window", "impossible_rank"])
def test_never_score_untrustworthy_data(bad):
    from src.scheduler.fund_replacement import parse_evidence

    end = date(2026, 12, 11)
    rank, curve, half = sample(end)
    if bad == "stale":
        half["data"]["fund_nav_growth"][-1]["date"] = "2026-12-10"
    if bad == "mismatch":
        rank.loc[0, "本产品区间收益"] = -11
    if bad == "missing_benchmark":
        del curve["data"]["fund_nav_growth"][-1]["performance_value"]
    if bad == "wrong_window":
        half["data"]["fund_nav_growth"][0]["date"] = "2026-09-11"
    if bad == "impossible_rank":
        rank.loc[0, "周期收益同类排名"] = "101/100"
    with pytest.raises(ValueError):
        parse_evidence(rank, curve, half, expected_end=end)


def test_requires_four_consecutive_weeks_and_half_year_benchmark():
    from src.scheduler.fund_replacement import evaluate

    start = date(2026, 11, 2)
    previous = None
    for offset in range(4):
        week = start + timedelta(weeks=offset)
        previous = evaluate(week, evidence(week + timedelta(days=4), half=0), previous)
    assert previous["streak"] == 4 and not previous["new_candidate"]
    week += timedelta(weeks=1)
    candidate = evaluate(week, evidence(week + timedelta(days=4)), previous)
    assert candidate["status"] == "consider_replace" and candidate["new_candidate"]
    repeated = evaluate(week, evidence(week + timedelta(days=4)), candidate)
    assert repeated["streak"] == 5 and not repeated["new_candidate"]
    later = week + timedelta(weeks=2)
    after_gap = evaluate(later, evidence(later + timedelta(days=4)), candidate)
    assert after_gap["streak"] == 1 and after_gap["episode_flagged"]
    recovered = evaluate(later + timedelta(weeks=1), {**evidence(later + timedelta(days=11)), "rank": 25}, after_gap)
    assert not recovered["episode_flagged"]


def test_weekly_runner_is_private_retryable_and_weekday_only_previews(tmp_path, monkeypatch):
    from src.scheduler import fund_replacement as monitor

    zone = ZoneInfo("Asia/Shanghai")
    now = datetime(2026, 12, 12, 11, 45, tzinfo=zone)
    monkeypatch.setattr(monitor, "_clock", lambda: now)
    open_days = [date(2026, 12, 10), date(2026, 12, 11)]
    monkeypatch.setattr(monitor, "_trading_dates", lambda: open_days)
    calls = []

    def load(code, expected_end):
        calls.append((code, expected_end))
        if code == "000001" and len(calls) == 1:
            raise ValueError("数据源暂不可用")
        return evidence(expected_end)

    monkeypatch.setattr(monitor, "_load_evidence", load)
    history = tmp_path / "weekly_refresh.jsonl"
    run = lambda **kw: monitor.replacement_check_sync(job_id="replacement", history_path=history, **kw)
    assert run()["status"] == "failed"   # No watchlist; no outbound calls.
    assert calls == []
    (tmp_path / "fund_replacement_watchlist.json").write_text(json.dumps({"000001": "private-name", "000002": "other"}), encoding="utf-8")
    assert run()["status"] == "partial"
    assert run()["status"] == "success"  # Retries only the previously unavailable fund.
    assert [c for c, _ in calls] == ["000001", "000002", "000001"]
    assert all(d == date(2026, 12, 11) for _, d in calls)
    now = datetime(2026, 12, 15, 11, tzinfo=zone)
    open_days.append(date(2026, 12, 14))
    assert run(trigger="manual")["items"][0]["result"]["preview"]
    records = [json.loads(row) for row in (tmp_path / "fund_replacement_weeks.jsonl").read_text(encoding="utf-8").splitlines()]
    assert records[-1]["preview"] and records[-1]["rows"][0]["streak"] == 0
    public = history.read_text(encoding="utf-8")
    assert all(private not in public for private in ("000001", "private-name", "benchmark_3m_pct"))
