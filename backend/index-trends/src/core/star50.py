"""科创50定投与 30 天平值隐波的纯计算。"""
from __future__ import annotations

from collections.abc import Collection
from datetime import date
from math import isfinite, sqrt
from statistics import mean
from typing import TypeVar

STAR50_CODE = "000688"
ETF_CODE = "588000"
ETF_SYMBOL = f"sh{ETF_CODE}"
TARGET_DAYS = 30
MIN_HISTORY_COVERAGE = 0.95
Number = TypeVar("Number", int, float)


def positive(value: float) -> bool:
    return isfinite(value) and value > 0


def bracket(points: Collection[Number], target: float) -> tuple[Number, Number] | None:
    lower = max((key for key in points if key <= target), default=None)
    upper = min((key for key in points if key >= target), default=None)
    return (lower, upper) if lower is not None and upper is not None else None


def atm_iv(strikes: dict[float, dict[str, float]], spot: float) -> float | None:
    paired = {
        strike: mean((side["C"], side["P"]))
        for strike, side in strikes.items()
        if side.keys() >= {"C", "P"}
    }
    bounds = bracket(paired, spot)
    if bounds is None:
        return None
    lower, upper = bounds
    if lower == upper:
        return paired[lower]
    weight = (spot - lower) / (upper - lower)
    return paired[lower] * (1 - weight) + paired[upper] * weight


def constant_maturity_iv(by_days: dict[int, float]) -> float | None:
    """在相邻期限间插值总方差，避免在期限不足时外推。"""
    bounds = bracket(by_days, TARGET_DAYS)
    if bounds is None:
        return None
    lower, upper = bounds
    if lower == upper:
        return by_days[lower]
    weight = (TARGET_DAYS - lower) / (upper - lower)
    variance_days = (
        lower * by_days[lower] ** 2 * (1 - weight)
        + upper * by_days[upper] ** 2 * weight
    )
    return sqrt(variance_days / TARGET_DAYS)


def percentile_rank(
    history: dict[date, float], sessions: list[date], current: float | None
) -> tuple[float | None, int]:
    values = [history[day] for day in sessions if day in history]
    count = len(values)
    if current is None or not count or count < MIN_HISTORY_COVERAGE * len(sessions):
        return None, count
    below = sum(value < current for value in values)
    tied = values.count(current)
    return (below + tied / 2) / count * 100, count


def investment_rates(
    medium_bias: float, short_bias: float, iv_percentile: float | None
) -> tuple[int, int, float]:
    if medium_bias < -0.20:
        base = 160
    elif medium_bias < -0.10:
        base = 140
    elif medium_bias > 0.20:
        base = 40
    elif medium_bias > 0.10:
        base = 70
    else:
        base = 100
    adjustment = 10 if short_bias < -0.10 else -10 if short_bias > 0.10 else 0
    boost = 1.3 if iv_percentile is not None and iv_percentile > 80 else 1.0
    return base, adjustment, boost
