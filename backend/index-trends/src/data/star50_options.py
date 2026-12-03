"""上交所 588000 期权风险指标适配。"""
from __future__ import annotations

import logging
import re
from collections import defaultdict
from datetime import date, timedelta

import httpx

from src.core.star50 import ETF_CODE, atm_iv, constant_maturity_iv, positive
from src.data.provider import ProviderError
from src.data.trading_calendar import TradingCalendar

SSE_URL = "https://query.sse.com.cn/commonQuery.do"
RISK_QUERY = "SSE_ZQPZ_YSP_GGQQZSXT_YSHQ_QQFXZB_DATE_L"
LISTING_QUERY = "SSE_ZQPZ_YSP_GGQQZSXT_XXPL_DRHY_SEARCH_L"
CONTRACT = re.compile(rf"{ETF_CODE}([CP])(\d{{2}})(0[1-9]|1[0-2])M(\d{{5}})")
SSE_HEADERS = {
    "Referer": "http://www.sse.com.cn/",
    "User-Agent": "Mozilla/5.0",
}
logger = logging.getLogger(__name__)


async def _query(client: httpx.AsyncClient, sql_id: str, **params: str) -> list[dict]:
    try:
        response = await client.get(
            SSE_URL, params={"isPagination": "false", "sqlId": sql_id, **params},
            headers=SSE_HEADERS,
        )
        response.raise_for_status()
        body = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise ProviderError("上交所期权数据请求失败") from exc
    rows = body.get("result") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        raise ProviderError("上交所期权数据响应无效")
    return rows


async def fetch_risk_rows(client: httpx.AsyncClient, day: date) -> list[dict]:
    return await _query(
        client, RISK_QUERY, trade_date=day.strftime("%Y%m%d"), contractSymbol="",
    )


async def fetch_listed_expiries(client: httpx.AsyncClient) -> dict[tuple[int, int], date]:
    """用当前挂牌表补足交易日历尚未覆盖的远月到期日。"""
    try:
        rows = await _query(client, LISTING_QUERY, expireDate="", underlyingSecurityId=ETF_CODE)
    except ProviderError:
        logger.warning("上交所期权挂牌数据暂不可用，期限计算仅使用交易日历")
        return {}
    expiries = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        match = CONTRACT.fullmatch(str(row.get("CONTRACT_ID", "")))
        if match is None:
            continue
        _, year, month, _ = match.groups()
        try:
            expiries[(2000 + int(year), int(month))] = date.fromisoformat(str(row["EXPIRE_DATE"]))
        except (KeyError, ValueError):
            continue
    return expiries


def option_iv(
    day: date, spot: float, rows: list[dict], calendar: TradingCalendar,
    listed_expiries: dict[tuple[int, int], date],
) -> float | None:
    if not positive(spot):
        return None
    chain: dict[tuple[int, int], dict[float, dict[str, float]]] = defaultdict(
        lambda: defaultdict(dict)
    )
    for row in rows:
        if not isinstance(row, dict) or row.get("TRADE_DATE") != day.isoformat():
            continue
        match = CONTRACT.fullmatch(str(row.get("CONTRACT_ID", "")))
        if match is None:
            continue
        side, year, month, strike = match.groups()
        try:
            iv = float(row["IMPLC_VOLATLTY"])
        except (KeyError, TypeError, ValueError):
            continue
        if positive(iv):
            chain[(2000 + int(year), int(month))][int(strike) / 1000][side] = iv

    by_days = {}
    for (year, month), strikes in chain.items():
        expiry = listed_expiries.get((year, month))
        if expiry is None:
            # 上交所规则：第四个星期三，休市则顺延到下个交易日。
            first = date(year, month, 1)
            scheduled = first + timedelta(days=(2 - first.weekday()) % 7 + 21)
            end = min(scheduled + timedelta(days=15), calendar.coverage_end)
            if scheduled > end:
                continue
            expiry = next(iter(calendar.sessions(scheduled, end)), None)
        if expiry is None or expiry <= day:
            continue
        iv = atm_iv(strikes, spot)
        if iv is not None:
            by_days[(expiry - day).days] = iv
    return constant_maturity_iv(by_days)
