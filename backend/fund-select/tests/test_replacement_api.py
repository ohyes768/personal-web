"""GET /api/funds/replacement/weekly 只读展示 API 测试。"""
import json

import pytest
from fastapi.testclient import TestClient

from src.api.replacement_routes import router as replacement_router
from src.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    # 证据/名单路径走 HISTORY_PATH.with_name(...)，测试里整体替换 HISTORY_PATH
    from src.api import replacement_routes as mod
    from src.scheduler import weekly_refresh

    history = tmp_path / "weekly_refresh.jsonl"
    monkeypatch.setattr(mod, "HISTORY_PATH", history)
    monkeypatch.setattr(weekly_refresh, "HISTORY_PATH", history)
    evidence = tmp_path / "fund_replacement_weeks.jsonl"
    watchlist = tmp_path / "fund_replacement_watchlist.json"
    watchlist.write_text(
        json.dumps({"012124": "博道盛彦混合A", "003598": "华商润丰灵活配置混合A"}),
        encoding="utf-8",
    )
    # 正式周（计分）+ 预览周，各一行；正式周里一只 watch（streak=2）、一只 normal
    evidence.write_text(
        json.dumps({
            "week": "2026-12-07", "run_id": "r1", "preview": False,
            "rows": [
                {"code": "012124", "name": "博道盛彦混合A", "week": "2026-12-07",
                 "streak": 2, "new_candidate": False, "episode_flagged": False,
                 "rank": 3800, "rank_total": 5633, "fund_3m_pct": -10.4,
                 "benchmark_3m_pct": -9.9, "gap_3m_pp": -0.5,
                 "fund_6m_pct": -13.2, "benchmark_6m_pct": -13.4, "gap_6m_pp": 0.2,
                 "status": "watch", "nav_date": "2026-12-05"},
                {"code": "003598", "name": "华商润丰灵活配置混合A", "week": "2026-12-07",
                 "streak": 0, "new_candidate": False, "episode_flagged": False,
                 "rank": 84, "rank_total": 2080, "fund_3m_pct": 4.6,
                 "benchmark_3m_pct": -7.1, "gap_3m_pp": 11.8,
                 "fund_6m_pct": -5.4, "benchmark_6m_pct": -10.5, "gap_6m_pp": 5.1,
                 "status": "normal", "nav_date": "2026-12-05"},
            ],
        }, ensure_ascii=False) + "\n" +
        json.dumps({
            "week": "2026-12-14", "run_id": "r2", "preview": True,
            "rows": [
                {"code": "012124", "name": "博道盛彦混合A", "week": "2026-12-14",
                 "streak": 0, "new_candidate": False, "episode_flagged": False,
                 "rank": 2125, "rank_total": 5633, "fund_3m_pct": -10.44,
                 "benchmark_3m_pct": -9.88, "gap_3m_pp": -0.56,
                 "fund_6m_pct": -13.2, "benchmark_6m_pct": -13.41, "gap_6m_pp": 0.21,
                 "status": "preview", "nav_date": "2026-12-14"},
                {"code": "003598", "name": "华商润丰灵活配置混合A", "week": "2026-12-14",
                 "streak": 0, "new_candidate": False, "episode_flagged": False,
                 "rank": 84, "rank_total": 2080, "fund_3m_pct": 4.6,
                 "benchmark_3m_pct": -7.1, "gap_3m_pp": 11.8,
                 "fund_6m_pct": -5.4, "benchmark_6m_pct": -10.5, "gap_6m_pp": 5.1,
                 "status": "preview", "nav_date": "2026-12-14"},
            ],
        }, ensure_ascii=False) + "\n" +
        # 同周重跑（服务端每次全量重算）：只应取这条（最新运行）的数据
        json.dumps({
            "week": "2026-12-14", "run_id": "r3", "preview": True,
            "rows": [
                {"code": "012124", "name": "博道盛彦混合A", "week": "2026-12-14",
                 "streak": 0, "new_candidate": False, "episode_flagged": False,
                 "rank": 2100, "rank_total": 5633, "fund_3m_pct": -10.30,
                 "benchmark_3m_pct": -9.88, "gap_3m_pp": -0.42,
                 "fund_6m_pct": -13.0, "benchmark_6m_pct": -13.41, "gap_6m_pp": 0.41,
                 "status": "preview", "nav_date": "2026-12-14"},
                {"code": "003598", "name": "华商润丰灵活配置混合A", "week": "2026-12-14",
                 "streak": 0, "new_candidate": False, "episode_flagged": False,
                 "rank": 84, "rank_total": 2080, "fund_3m_pct": 4.6,
                 "benchmark_3m_pct": -7.1, "gap_3m_pp": 11.8,
                 "fund_6m_pct": -5.4, "benchmark_6m_pct": -10.5, "gap_6m_pp": 5.1,
                 "status": "preview", "nav_date": "2026-12-14"},
            ],
        }, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return TestClient(app)


def test_weekly_returns_latest_record(client):
    body = client.get("/api/funds/replacement/weekly").json()
    assert body["week"] == "2026-12-14"
    assert body["preview"] is True
    assert body["total"] == 2
    assert body["failed"] == 0
    assert body["new_candidates"] == 0
    assert set(body["history_weeks"]) == {"2026-12-14", "2026-12-07"}


def test_weekly_computes_rank_pct_and_severity_order(client):
    body = client.get("/api/funds/replacement/weekly").json()
    funds = body["funds"]
    # rank_pct 服务端补算；当前快照取同周最新一次运行（r3）
    assert funds[0]["current"]["rank_pct"] == round(2100 / 5633 * 100, 1)
    # 预览周两条 status 相同，分位高的（落后方）排前
    codes = [f["code"] for f in funds]
    assert codes == ["012124", "003598"]


def test_weekly_includes_trend(client):
    body = client.get("/api/funds/replacement/weekly").json()
    row = next(f for f in body["funds"] if f["code"] == "012124")
    weeks = [p["week"] for p in row["trend"]]
    assert len(weeks) == len(set(weeks))  # 同周重跑去重
    assert set(weeks) == {"2026-12-14", "2026-12-07"}
    d14 = next(p for p in row["trend"] if p["week"] == "2026-12-14")
    assert d14["gap_3m_pp"] == -0.42  # 取最新一次运行的数据


def test_weekly_empty_evidence(client):
    # 删掉证据文件本身（不是 runs 文件），接口应返回空快照而不是报错
    from src.api import replacement_routes as mod
    mod.HISTORY_PATH.with_name("fund_replacement_weeks.jsonl").unlink(missing_ok=True)
    body = client.get("/api/funds/replacement/weekly").json()
    assert body["week"] == ""
    assert body["funds"] == []


def test_weekly_merges_backfill(client):
    """回填周只进趋势（backfill=True），不覆盖正式周、不影响 current。"""
    from src.api import replacement_routes as mod
    bf = mod.HISTORY_PATH.with_name("fund_replacement_backfill.jsonl")
    bf.write_text(json.dumps({
        "week": "2026-11-30", "preview": False, "backfill": True,
        "rows": [
            {"code": "012124", "name": "博道盛彦混合A", "week": "2026-11-30",
             "status": "watch", "streak": 0, "source": "eastmoney_backfill",
             "rank": 4200, "rank_total": 5633, "gap_3m_pp": -1.2},
        ],
    }, ensure_ascii=False) + "\n", encoding="utf-8")
    body = client.get("/api/funds/replacement/weekly").json()
    assert "2026-11-30" in body["history_weeks"]
    row = next(f for f in body["funds"] if f["code"] == "012124")
    bf_point = next(p for p in row["trend"] if p["week"] == "2026-11-30")
    assert bf_point["backfill"] is True
    assert bf_point["status"] == "watch"
    d14 = next(p for p in row["trend"] if p["week"] == "2026-12-14")
    assert d14["backfill"] is False
    assert body["funds"][0]["current"]["status"] == "preview"
