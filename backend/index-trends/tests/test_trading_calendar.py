"""交易日历适配层：可注入 sessions(start, end)、覆盖范围与异常区分。

脱网：测试用显式会话集构造日历，不依赖系统当前日期与在线日历。
"""
from __future__ import annotations

from datetime import date, timedelta

import pytest

from src.data.trading_calendar import (
    CalendarUnavailableError,
    StaticTradingCalendar,
    XshgTradingCalendar,
    diff_calendar_vs_market,
)


def _dates(*items: str) -> list[date]:
    return [date.fromisoformat(d) for d in items]


@pytest.fixture()
def static_calendar() -> StaticTradingCalendar:
    return StaticTradingCalendar(
        sessions=_dates(
            "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30",
            "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06",
        ),
        coverage_start=date(2026, 1, 1),
        coverage_end=date(2026, 12, 31),
    )


def test_sessions_returns_sorted_list(static_calendar):
    got = static_calendar.sessions(date(2026, 10, 26), date(2026, 10, 30))
    assert got == _dates("2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30")


def test_sessions_excludes_holiday_and_weekend(static_calendar):
    got = static_calendar.sessions(date(2026, 10, 31), date(2026, 11, 1))
    assert got == []


def test_out_of_coverage_raises_calendar_unavailable(static_calendar):
    with pytest.raises(CalendarUnavailableError):
        static_calendar.sessions(date(2025, 12, 1), date(2026, 1, 15))
    with pytest.raises(CalendarUnavailableError):
        static_calendar.sessions(date(2026, 12, 1), date(2027, 1, 15))


def test_xshg_calendar_covers_launch_week():
    """SSE 日历覆盖 2005-04（沪深300 发布当月），这是"成立以来"起点的前提。"""
    cal = XshgTradingCalendar()
    sessions = cal.sessions(date(2005, 4, 1), date(2005, 4, 30))
    assert len(sessions) == 21
    assert sessions[0] == date(2005, 4, 1)
    assert cal.coverage_start <= date(2005, 4, 1)


def test_xshg_calendar_known_holidays():
    cal = XshgTradingCalendar()
    # 2026 国庆休市：10-01 至 10-07 全休
    assert cal.sessions(date(2026, 10, 1), date(2026, 10, 7)) == []
    assert date(2026, 10, 8) in cal.sessions(date(2026, 10, 8), date(2026, 10, 8))


def test_xshg_calendar_has_upper_bound():
    """库有年份上界：越界必须报错，不得退回"周一到周五皆交易日"。"""
    cal = XshgTradingCalendar()
    assert cal.coverage_end <= date(2027, 12, 31)
    with pytest.raises(CalendarUnavailableError):
        cal.sessions(cal.coverage_end + timedelta(days=1), cal.coverage_end + timedelta(days=40))


def test_xshg_calendar_starts_at_holiday_table_floor():
    """覆盖起点由节假日表数据推出：2005 年起（库在更早年份无数据）。"""
    cal = XshgTradingCalendar()
    assert cal.coverage_start == date(2005, 1, 1)
    # 2005 春节 2-07 ~ 2-15 休市（2-07/08 来自 EXTRA_CLOSED_DAYS，其余来自节假日表）
    assert cal.sessions(date(2005, 2, 7), date(2005, 2, 15)) == []
    assert cal.sessions(date(2005, 2, 16), date(2005, 2, 16)) == [date(2005, 2, 16)]


def test_xshg_calendar_ignores_makeup_workdays():
    """调休补班的周末交易所照常休市：日历只看节假日一侧。"""
    cal = XshgTradingCalendar()
    # 2026 春节 2-16 ~ 2-20、2-23 休市
    assert cal.sessions(date(2026, 2, 16), date(2026, 2, 20)) == []
    assert cal.sessions(date(2026, 2, 23), date(2026, 2, 23)) == []
    # 2026-02-14（周六）、02-28（周六）是国务院的补班日，但交易所照常休市
    assert cal.sessions(date(2026, 2, 14), date(2026, 2, 14)) == []
    assert cal.sessions(date(2026, 2, 28), date(2026, 2, 28)) == []


def test_xshg_calendar_coverage_is_contiguous_years():
    """覆盖范围必须是整年且首尾相接，中间不能有空档。"""
    cal = XshgTradingCalendar()
    assert cal.coverage_start.month == 1 and cal.coverage_start.day == 1
    assert cal.coverage_end.month == 12 and cal.coverage_end.day == 31
    assert cal.coverage_start < cal.coverage_end


def test_diff_flags_bar_on_calendar_closed_day():
    """腾讯有 K 线但日历说休市 → 归入 closed_with_bars（如 2024 除夕口径差）。"""
    cal = XshgTradingCalendar()
    closed_with_bars, missing = diff_calendar_vs_market(
        cal, [date(2024, 2, 8), date(2024, 2, 9), date(2024, 2, 19)]
    )
    assert date(2024, 2, 9) in closed_with_bars
    assert missing == []


def test_diff_flags_missing_bar_on_session():
    """日历说是交易日却没有 K 线 → 归入 missing；最晚一天不参与判定。"""
    cal = XshgTradingCalendar()
    closed_with_bars, missing = diff_calendar_vs_market(
        cal, [date(2026, 10, 9), date(2026, 10, 13)]
    )
    assert closed_with_bars == []
    assert missing == [date(2026, 10, 12)]


def test_diff_ignores_in_progress_last_day():
    cal = XshgTradingCalendar()
    _, missing = diff_calendar_vs_market(cal, [date(2026, 10, 9), date(2026, 10, 13)])
    # 10-13 是最后一天（可能是进行中的交易日），只应报 10-12 缺失
    assert missing == [date(2026, 10, 12)]


def test_diff_empty_input():
    cal = XshgTradingCalendar()
    assert diff_calendar_vs_market(cal, []) == ([], [])
