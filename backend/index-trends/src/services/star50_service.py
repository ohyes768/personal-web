"""收盘后的科创50策略和独立的隐波采集任务。"""
from __future__ import annotations

import asyncio
from calendar import monthrange
from datetime import date, datetime, timedelta
from statistics import mean
from typing import Callable
from zoneinfo import ZoneInfo

import httpx

from src.core.star50 import ETF_SYMBOL, STAR50_CODE, investment_rates, percentile_rank, positive
from src.data import provider
from src.data.star50_options import fetch_listed_expiries, fetch_risk_rows, option_iv
from src.data.trading_calendar import TradingCalendar
from src.data.validate import expected_last_session
from src.services.store import Store

SHANGHAI = ZoneInfo("Asia/Shanghai")
BACKFILL_BATCH = 4
# 隐波采集起点：科创50ETF期权上市日（上交所接口可逐日回填）。
IV_HISTORY_START = date(2023, 11, 8)


def year_start(day: date) -> date:
    year = day.year - 1
    return day.replace(year=year, day=min(day.day, monthrange(year, day.month)[1]))


def etf_closes() -> dict[str, float]:
    with provider.new_client() as client:
        bars = provider.fetch_kline(ETF_SYMBOL, "day", 800, client, adjustment="")
    return {bar.date: bar.close for bar in bars if positive(bar.close)}


class Star50Service:
    def __init__(
        self, store: Store, calendar: Callable[[], TradingCalendar],
        now: Callable[[], datetime] = lambda: datetime.now(SHANGHAI),
    ):
        self.store = store
        self.calendar = calendar
        self.now = now
        self._collection_lock = asyncio.Lock()

    async def collect(self) -> None:
        async with self._collection_lock:
            calendar = self.calendar()
            target = expected_last_session(calendar, self.now())
            if target is None:
                return
            start = min(year_start(target), IV_HISTORY_START)
            cached = self.store.load_strategy_iv(STAR50_CODE, start.isoformat(), target.isoformat())
            missing = [
                day for day in reversed(calendar.sessions(start, target))
                if day.isoformat() not in cached
            ]
            if not missing:
                return
            spots = await asyncio.to_thread(etf_closes)
            missing = [day for day in missing if day.isoformat() in spots]
            async with httpx.AsyncClient(timeout=10, follow_redirects=True) as client:
                listed_expiries = await fetch_listed_expiries(client)
                for offset in range(0, len(missing), BACKFILL_BATCH):
                    days = missing[offset:offset + BACKFILL_BATCH]
                    rows = await asyncio.gather(
                        *(fetch_risk_rows(client, day) for day in days),
                        return_exceptions=True,
                    )
                    values = []
                    errors = []
                    for day, result in zip(days, rows, strict=True):
                        if isinstance(result, BaseException):
                            errors.append(result)
                            continue
                        iso = day.isoformat()
                        iv = option_iv(day, spots[iso], result, calendar, listed_expiries)
                        if iv is not None:
                            values.append((iso, iv))
                    if values:
                        self.store.upsert_strategy_iv(STAR50_CODE, values)
                    if errors:
                        raise errors[0]
                    if offset + BACKFILL_BATCH < len(missing):
                        await asyncio.sleep(0.2)

    def status(self) -> dict:
        calendar = self.calendar()
        now = self.now()
        target = expected_last_session(calendar, now)
        payload: dict = {
            "index_code": STAR50_CODE, "as_of": target, "price_as_of": None,
            "close": None, "ma20": None, "ma120": None,
            "ma20_bias_pct": None, "ma120_bias_pct": None,
            "base_pct": None, "adjustment_points": None, "boost": 1.0, "total_pct": None,
            "iv_state": "missing", "iv_as_of": None, "iv_pct": None,
            "iv_percentile": None, "iv_samples": 0, "iv_expected_samples": 0,
        }
        if target is None:
            return payload

        start = year_start(target)
        sessions = calendar.sessions(start, target)
        history = {
            date.fromisoformat(day): iv for day, iv in self.store.load_strategy_iv(
                STAR50_CODE, start.isoformat(), target.isoformat()
            ).items() if positive(iv)
        }
        current_iv = history.get(target)
        iv_day = max(history, default=None)
        # 当日值缺失时退回最近可得值（昨值）算分位，标注 stale；
        # 昨值分位仍可比（同一窗口同一算法），避免整条降级为「分位暂缺」
        rank_basis = current_iv if current_iv is not None else history.get(iv_day)
        percentile, samples = percentile_rank(history, sessions[:-1], rank_basis)
        iv_state = "ready" if percentile is not None else "insufficient_history"
        if current_iv is None:
            iv_state = "stale" if iv_day is not None else "missing"
        payload.update(
            iv_state=iv_state, iv_as_of=iv_day,
            iv_pct=history[iv_day] * 100 if iv_day is not None else None,
            iv_percentile=percentile, iv_samples=samples, iv_expected_samples=len(sessions) - 1,
        )

        close_by_date = {
            bar.date: bar.close for bar in self.store.load_daily_quotes(limit=320, index_code=STAR50_CODE)
            if positive(bar.close) and bar.date <= target.isoformat()
        }
        last_day = max(close_by_date, default=None)
        payload.update(price_as_of=last_day, close=close_by_date.get(last_day))
        required_days = [day.isoformat() for day in sessions[-120:]]
        if len(required_days) != 120 or any(day not in close_by_date for day in required_days):
            return payload

        closes = [close_by_date[day] for day in required_days]
        ma20, ma120 = mean(closes[-20:]), mean(closes)
        short_bias = round(closes[-1] / ma20 - 1, 12)
        medium_bias = round(closes[-1] / ma120 - 1, 12)
        base, adjustment, boost = investment_rates(medium_bias, short_bias, percentile)
        payload.update(
            ma20=ma20, ma120=ma120,
            ma20_bias_pct=short_bias * 100, ma120_bias_pct=medium_bias * 100,
            base_pct=base, adjustment_points=adjustment, boost=boost,
            total_pct=round((base + adjustment) * boost, 2),
        )
        return payload
