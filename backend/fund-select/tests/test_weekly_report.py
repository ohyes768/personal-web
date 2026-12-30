"""大浪淘基研究室周报聚合、等权净值账本、风险雷达与 API 测试。"""
from datetime import date, datetime

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.weekly_report_routes import router as weekly_report_router
from src.db.models import (
    Fund,
    FundAchievementRank,
    FundPerformance,
    FundRiskMetrics,
    MarketFundRank,
    SharpeBoardObservation,
    SharpeBoardWeek,
)
from src.db.session import get_db
from src.services.weekly_report_service import (
    build_weekly_report_payload,
    deduplicate_share_classes,
    evaluate_checkup_funds,
    is_excluded_non_active_equity,
    save_weekly_report_snapshot,
    strip_share_class,
)


def _seed_week_data(db):
    """构建 2 周完整 v3 数据，包含 A/C 重复、固收+低波混基、指数基、逼近红线基与热门未入池基。"""
    db.add_all([
        Fund(code="000746", name="招商行业精选股票", market_subtype="股票型", age_years=10.0,
             size_yi=24.9, mgr_name="郭锐", mgr_experience_years_max=14.5, is_active=True),
        Fund(code="003598", name="华商润丰混合A", market_subtype="混合型-灵活", age_years=8.0,
             size_yi=32.6, mgr_name="胡中原", mgr_experience_years_max=7.8, is_active=True),
        Fund(code="007509", name="华商润丰混合C", market_subtype="混合型-灵活", age_years=7.0,
             size_yi=31.2, mgr_name="胡中原", mgr_experience_years_max=7.8, is_active=True),
        Fund(code="004750", name="广发鑫和A", market_subtype="混合型-灵活", age_years=8.0,
             size_yi=9.8, mgr_name="吴迪", mgr_experience_years_max=6.6, is_active=True),
        Fund(code="501060", name="中金中证优选300指数(LOF)A", market_subtype="指数型-股票", age_years=7.0,
             size_yi=7.0, mgr_name="耿帅军", mgr_experience_years_max=6.2, is_active=True),
        Fund(code="000925", name="汇添富外延增长主题股票A", market_subtype="股票型", age_years=11.0,
             size_yi=28.5, mgr_name="蔡志文", mgr_experience_years_max=7.1, is_active=True),
        Fund(code="001102", name="热门消费主题混合A", market_subtype="混合型-偏股", age_years=9.0,
             size_yi=120.0, mgr_name="某明星经理", mgr_experience_years_max=4.0, is_active=True),
    ])
    db.add_all([
        FundPerformance(code="000746", as_of_date=date(2026, 12, 26), nav_latest=3.10, nav_date=date(2026, 12, 25), ret_3y=82.8, dd_3y=-14.8),
        FundPerformance(code="003598", as_of_date=date(2026, 12, 26), nav_latest=2.50, nav_date=date(2026, 12, 25), ret_3y=123.9, dd_3y=-27.3),
        FundPerformance(code="007509", as_of_date=date(2026, 12, 26), nav_latest=2.40, nav_date=date(2026, 12, 25), ret_3y=123.3, dd_3y=-27.3),
        FundPerformance(code="004750", as_of_date=date(2026, 12, 26), nav_latest=1.50, nav_date=date(2026, 12, 25), ret_3y=22.7, dd_3y=-1.99),
        FundPerformance(code="501060", as_of_date=date(2026, 12, 26), nav_latest=1.80, nav_date=date(2026, 12, 25), ret_3y=47.9, dd_3y=-11.4),
        FundPerformance(code="000925", as_of_date=date(2026, 12, 26), nav_latest=2.00, nav_date=date(2026, 12, 25), ret_3y=31.9, dd_3y=-29.99),
        FundPerformance(code="001102", as_of_date=date(2026, 12, 26), nav_latest=1.20, nav_date=date(2026, 12, 25), ret_3y=-12.0, dd_3y=-42.5),
    ])
    db.add_all([
        FundRiskMetrics(code="000746", sharpe=1.31, ir=1.33, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="003598", sharpe=1.05, ir=1.16, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="007509", sharpe=1.04, ir=1.15, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="004750", sharpe=2.85, ir=1.26, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="501060", sharpe=1.05, ir=4.58, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="000925", sharpe=0.95, ir=0.93, as_of_date=date(2026, 12, 26)),
        FundRiskMetrics(code="001102", sharpe=0.35, ir=0.10, as_of_date=date(2026, 12, 26)),
    ])
    db.add_all([
        MarketFundRank(code="000746", nav_date=date(2026, 12, 25), nav_latest=3.10, ret_1w=2.0, ret_3m=5.0, ret_3y=82.8),
        MarketFundRank(code="003598", nav_date=date(2026, 12, 25), nav_latest=2.50, ret_1w=4.0, ret_3m=8.0, ret_3y=123.9),
        MarketFundRank(code="000925", nav_date=date(2026, 12, 25), nav_latest=2.00, ret_1w=-1.0, ret_3m=-5.0, ret_3y=31.9),
        MarketFundRank(code="001102", nav_date=date(2026, 12, 25), nav_latest=1.20, ret_1w=-2.0, ret_3m=-11.0, ret_3y=-12.0),
    ])
    db.add_all([
        FundAchievementRank(code="000746", period_kind="阶段业绩", period="近3月", ret=5.0, peer_rank="214/1000", as_of_date=date(2026, 12, 26)),
        FundAchievementRank(code="000925", period_kind="阶段业绩", period="近3月", ret=-5.0, peer_rank="800/1000", as_of_date=date(2026, 12, 26)),
        FundAchievementRank(code="001102", period_kind="阶段业绩", period="近3月", ret=-11.0, peer_rank="850/1000", as_of_date=date(2026, 12, 26)),
        FundAchievementRank(code="001102", period_kind="年度业绩", period="2025", ret=10.0, peer_rank="200/1000", as_of_date=date(2026, 12, 26)),
        FundAchievementRank(code="001102", period_kind="年度业绩", period="2024", ret=-5.0, peer_rank="700/1000", as_of_date=date(2026, 12, 26)),
        FundAchievementRank(code="001102", period_kind="年度业绩", period="2023", ret=-8.0, peer_rank="800/1000", as_of_date=date(2026, 12, 26)),
    ])

    wk1 = SharpeBoardWeek(
        source="discovery-stock", profile_version="v3", week_start=date(2026, 12, 14),
        profile_json="{}", profile_hash="h1", algorithm_version="risk-3y-v3", status="complete",
        started_at=datetime(2026, 12, 19, 2, 0), finished_at=datetime(2026, 12, 19, 2, 30),
        selected_count=5,
    )
    wk2 = SharpeBoardWeek(
        source="discovery-stock", profile_version="v3", week_start=date(2026, 12, 21),
        profile_json="{}", profile_hash="h2", algorithm_version="risk-3y-v3", status="complete",
        started_at=datetime(2026, 12, 26, 2, 0), finished_at=datetime(2026, 12, 26, 2, 30),
        selected_count=6,
    )
    db.add_all([wk1, wk2])
    db.flush()

    db.add_all([
        SharpeBoardObservation(week_id=wk1.id, code="000746", name="招商行业精选股票", sharpe=1.30),
        SharpeBoardObservation(week_id=wk1.id, code="003598", name="华商润丰混合A", sharpe=1.02),
        SharpeBoardObservation(week_id=wk1.id, code="004750", name="广发鑫和A", sharpe=2.80),
        SharpeBoardObservation(week_id=wk2.id, code="000746", name="招商行业精选股票", sharpe=1.31),
        SharpeBoardObservation(week_id=wk2.id, code="003598", name="华商润丰混合A", sharpe=1.05),
        SharpeBoardObservation(week_id=wk2.id, code="007509", name="华商润丰混合C", sharpe=1.04),
        SharpeBoardObservation(week_id=wk2.id, code="004750", name="广发鑫和A", sharpe=2.85),
        SharpeBoardObservation(week_id=wk2.id, code="501060", name="中金中证优选300指数(LOF)A", sharpe=1.05),
        SharpeBoardObservation(week_id=wk2.id, code="000925", name="汇添富外延增长主题股票A", sharpe=0.95),
    ])
    db.commit()


def test_share_class_strip_and_dedup():
    assert strip_share_class("广发价值核心混合A") == ("广发价值核心混合", "A")
    assert strip_share_class("鹏华盛世创新混合(LOF)A") == ("鹏华盛世创新混合(LOF)", "A")
    assert strip_share_class("招商瑞智优选混合(LOF)") == ("招商瑞智优选混合(LOF)", "")
    assert strip_share_class("中证500ETF") == ("中证500ETF", "")

    deduped = deduplicate_share_classes([
        {"code": "007509", "name": "华商润丰混合C", "size_yi": 50.0, "sharpe": 1.04, "ret_3y": 120.0},
        {"code": "003598", "name": "华商润丰混合A", "size_yi": 30.0, "sharpe": 1.05, "ret_3y": 123.0},
    ])
    assert [x["code"] for x in deduped] == ["003598"]


def test_non_active_equity_purification():
    assert is_excluded_non_active_equity("指数型-股票", -15.0) == (True, "index_or_reit")
    assert is_excluded_non_active_equity("混合型-灵活", -1.99) == (True, "low_vol_fixed_plus")
    assert is_excluded_non_active_equity("混合型-灵活", -14.8) == (False, None)
    assert is_excluded_non_active_equity("股票型", -5.0) == (False, None)


def test_episode1_and_episode2_no_lookahead_accounting(db_session):
    _seed_week_data(db_session)

    # 第 1 期（2026-12-14）：纯化后仅剩 000746 与 003598（004750 低波固收+ 已剔除）
    snap1 = save_weekly_report_snapshot(db_session, week_start=date(2026, 12, 14), live_bench=False)
    assert snap1.episode_no == 1
    assert snap1.pool_count == 2
    assert snap1.pool_nav == 1.0

    # 第 2 期（2026-12-21）：应按第 1 期冻结的 2 只（ret_1w=2.0%, 4.0% → 均值 +3.0%）算本周净值
    # 新进 000925（ret_1w=-1.0%）绝不能污染第 2 期收益（零未来函数）
    payload2 = build_weekly_report_payload(db_session, week_start=date(2026, 12, 21), live_bench=False)
    assert payload2["meta"]["episode_no"] == 2
    assert [x["code"] for x in payload2["pool"]] == ["000746", "003598", "000925"]
    assert payload2["funnel"]["excluded_index"] == 1
    assert payload2["funnel"]["excluded_fixed_plus"] == 1
    assert payload2["tracking"]["pool_weekly_return_pct"] == 3.0
    assert payload2["tracking"]["pool_nav"] == 1.03
    assert [x["code"] for x in payload2["changes"]["entered"]] == ["000925"]
    assert payload2["changes"]["exited"] == []

    # 风险雷达应捕获 000925 的回撤逼近红线（-29.99%）和近3月后20%偏弱，且带 TOP3 身份标
    alert_codes = {a["code"] for a in payload2["risk_radar"]["alerts"]}
    assert "000925" in alert_codes
    dd_alert = next(a for a in payload2["risk_radar"]["alerts"] if a["type"] == "dd_near_limit")
    assert dd_alert["pool_identity"] == "TOP3 异动"


def test_checkup_funds_scoring(db_session):
    _seed_week_data(db_session)
    res = evaluate_checkup_funds(db_session, ["001102"], {"000746"})
    assert len(res) == 1
    card = res[0]
    assert card["in_pool"] is False
    assert card["failed_count"] >= 4
    assert "回撤超标" in card["summary"]


def test_weekly_report_api_endpoints(db_session):
    _seed_week_data(db_session)
    app = FastAPI()
    app.include_router(weekly_report_router, prefix="/api/funds")
    app.dependency_overrides[get_db] = lambda: db_session
    client = TestClient(app)

    r_bad = client.get("/api/funds/weekly-report?week=not-a-date")
    assert r_bad.status_code == 422

    r_ok = client.get("/api/funds/weekly-report?live_bench=false&checkup_codes=001102")
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["meta"]["episode_no"] == 1
    assert body["pool_stats"]["count"] == 3
    assert body["checkups"][0]["code"] == "001102"

    r_snap = client.post("/api/funds/weekly-report/snapshot?live_bench=false")
    assert r_snap.status_code == 200
    r_hist = client.get("/api/funds/weekly-report/history")
    assert r_hist.status_code == 200
    assert r_hist.json()["total"] == 1
