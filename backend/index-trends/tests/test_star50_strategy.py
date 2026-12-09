import asyncio
from datetime import date, datetime, timedelta
from math import sqrt

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.routes import router
from src.core.star50 import constant_maturity_iv, investment_rates, percentile_rank
from src.data.provider import KlineBar
from src.data.star50_options import fetch_listed_expiries, fetch_risk_rows, option_iv
from src.data.trading_calendar import StaticTradingCalendar
from src.services.star50_service import Star50Service
from src.services.store import Store


@pytest.mark.parametrize(("medium", "short", "base", "adjustment"), [
    (-0.21, -0.11, 160, 10),
    (-0.20, 0.11, 140, -10),
    (-0.10, -0.10, 100, 0),
    (0.20, 0.10, 70, 0),
    (0.21, 0.11, 40, -10),
])
def test_investment_rates_use_strict_tiers(medium, short, base, adjustment):
    assert investment_rates(medium, short, 80) == (base, adjustment, 1.0)
    assert investment_rates(medium, short, 80.01) == (base, adjustment, 1.3)
    assert investment_rates(medium, short, None) == (base, adjustment, 1.0)


def test_interpolates_total_variance_and_requires_bracketing():
    assert constant_maturity_iv({20: 0.3, 40: 0.5}) == pytest.approx(
        sqrt((20 * 0.3**2 + 40 * 0.5**2) / 60)
    )
    assert constant_maturity_iv({30: 0.4}) == 0.4
    assert constant_maturity_iv({12: 0.3, 20: 0.4}) is None


def test_percentile_excludes_current_and_ranks_ties_at_midpoint():
    days = [date(2026, 11, n) for n in (23, 24, 25, 26, 27)]
    history = dict(zip(days, (0.2, 0.3, 0.3, 0.4, 0.3), strict=True))
    assert percentile_rank(history, days[:-1], history[days[-1]]) == (50.0, 4)
    del history[days[0]]
    assert percentile_rank(history, days[:-1], history[days[-1]]) == (None, 3)


def test_sse_uses_standard_contracts_and_listed_expiry_beyond_calendar():
    day = date(2026, 12, 2)
    near = date(2026, 12, 23)
    far = date(2027, 1, 27)
    calendar = StaticTradingCalendar([day, near], day, date(2026, 12, 31))
    risk = [
        {"TRADE_DATE": day.isoformat(), "CONTRACT_ID": f"588000{side}{month}M01500",
         "IMPLC_VOLATLTY": iv}
        for side in ("C", "P") for month, iv in (("2612", "0.3"), ("2701", "0.4"))
    ]
    risk.append(dict(risk[0], CONTRACT_ID="588000C2612A01500", IMPLC_VOLATLTY="9"))

    def respond(request):
        assert request.url.host == "query.sse.com.cn"
        if "trade_date" in request.url.params:
            assert request.url.params["trade_date"] == "20261202"
            return httpx.Response(200, json={"result": risk})
        return httpx.Response(200, json={"result": [
            {"CONTRACT_ID": "588000C2701M01500", "EXPIRE_DATE": "20270127"}
        ]})

    async def query():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            expiries = await fetch_listed_expiries(client)
            rows = await fetch_risk_rows(client, day)
        assert option_iv(day, 1.5, rows, calendar, {}) is None
        assert option_iv(day, 1.5, rows, calendar, expiries) == pytest.approx(
            constant_maturity_iv({(near - day).days: 0.3, (far - day).days: 0.4})
        )

    asyncio.run(query())


def test_strategy_route_keeps_price_signal_when_iv_is_stale(tmp_path):
    target = date(2026, 12, 2)
    start = date(2025, 12, 2)
    sessions = [
        start + timedelta(days=i) for i in range(366)
        if (start + timedelta(days=i)).weekday() < 5
    ]
    calendar = StaticTradingCalendar(sessions)
    store = Store(tmp_path / "index-trends.db")
    app = FastAPI()
    app.include_router(router)
    app.state.star50_service = Star50Service(
        store, lambda: calendar, now=lambda: datetime(2026, 12, 2, 16)
    )
    store.upsert_daily_quotes([
        KlineBar(day.isoformat(), 100, 100, 100, 100) for day in sessions[-120:]
    ], "000688")
    store.upsert_strategy_iv("000688", [(day.isoformat(), 0.3) for day in sessions[:-1]])
    with TestClient(app) as client:
        path = "/api/indices/000688/strategy"
        before = client.get(path).json()
        assert before["iv_state"] == "stale"
        # 当日值缺失时退回昨值算分位（2026-12-09 行为变更）：stale 也有分位可比
        assert before["iv_percentile"] == 50.0
        assert before["total_pct"] == 100

        store.upsert_strategy_iv("000688", [(target.isoformat(), 0.6)])
        after = client.get(path).json()
        assert after["iv_percentile"] == 100
        assert after["total_pct"] == 130
        assert client.get("/api/indices/000300/strategy").status_code == 404
    store.close()
