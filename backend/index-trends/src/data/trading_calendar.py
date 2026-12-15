"""交易日历适配层。

职责：把"某天是否交易"这件事交给一个有覆盖范围的交易日历，
并把"日历不可用"与"整周休市"区分开——前者是异常，后者是正常的市场事实。

生产实现 XshgTradingCalendar 用国务院法定节假日表推沪深交易所日历：
交易日 = 周一至周五 且 不是法定节假日。调休补班的周末交易所照常休市，
所以只需要节假日一侧，不需要补班日。节假日表来自 `holidays` 库（纯 Python，
随 pip 升级跟进国家每年公布的放假安排），不依赖 pandas。
测试注入显式会话集，脱网且不受系统当前日期影响。

已知口径差异：交易所休市日与法定节假日偶有一天之差（如 2024 年除夕，
法定不放假但交易所休市）。这类差异由行情事实校验兜底——腾讯有 K 线的日子
才是真交易日，见 diff_calendar_vs_market 与 trend_service 的对账告警。
"""
from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from typing import Protocol, Sequence


class CalendarUnavailableError(RuntimeError):
    """请求区间超出日历覆盖范围。

    与"整周休市"不同：整周休市是日历给出的正常结果，日历不可用是数据缺口，
    不能退化成"周一到周五都是交易日"。
    """


class TradingCalendar(Protocol):
    """交易日历契约：可注入的 sessions(start, end)。"""

    @property
    def coverage_start(self) -> date:
        """日历覆盖的起始日（含）。"""

    @property
    def coverage_end(self) -> date:
        """日历覆盖的结束日（含）。"""

    def sessions(self, start: date, end: date) -> list[date]:
        """返回 [start, end] 内的交易日（升序）。区间越界抛 CalendarUnavailableError。"""


class StaticTradingCalendar:
    """显式会话集日历（测试与固定夹具用）。"""

    def __init__(
        self,
        sessions: Iterable[date],
        coverage_start: date | None = None,
        coverage_end: date | None = None,
    ):
        self._sessions: list[date] = sorted(set(sessions))
        if not self._sessions:
            raise ValueError("会话集不能为空")
        self._coverage_start = coverage_start or self._sessions[0]
        self._coverage_end = coverage_end or self._sessions[-1]

    @property
    def coverage_start(self) -> date:
        return self._coverage_start

    @property
    def coverage_end(self) -> date:
        return self._coverage_end

    def sessions(self, start: date, end: date) -> list[date]:
        if start > end:
            raise ValueError(f"区间起点晚于终点: {start} > {end}")
        self._check_coverage(start, end)
        return [d for d in self._sessions if start <= d <= end]

    def _check_coverage(self, start: date, end: date) -> None:
        if start < self.coverage_start or end > self.coverage_end:
            raise CalendarUnavailableError(
                f"请求区间 {start} ~ {end} 超出日历覆盖范围 "
                f"{self.coverage_start} ~ {self.coverage_end}"
            )


# 节假日表的探测起点与硬上界。
# 起点固定在沪深300 发布的 2005 年：更早的年份没有可靠数据，也没有业务需要。
# 上界固定到"当前年 + 1"：库对尚未公布安排的年份只有法定天数（按算法外推，
# 甚至连后年都有元旦），交易所的调休延长部分要等国务院安排公布后随库升级补入。
# 把外推年份挡在覆盖范围外，越界走 CalendarUnavailableError 而不是静默猜错。
HOLIDAYS_FIRST_YEAR = 2005
HOLIDAYS_HARD_MAX_YEAR_OFFSET = 1

# 交易所休市、但法定节假日表不当作节假日的日期（历史口径差异，已与交易所日历逐日核对）。
# - 2005 春节、2006 春节：库各少记 2 天（早年份数据不全）。
# - 2024 除夕：法定假期自 2-10 起，交易所自 2-09 起休市。
# 新发现的差异由 diff_calendar_vs_market 的对账告警暴露，核对后补进这里。
EXTRA_CLOSED_DAYS: frozenset[date] = frozenset(
    date.fromisoformat(d)
    for d in ("2005-02-07", "2005-02-08", "2006-01-26", "2006-01-27", "2024-02-09")
)


def _is_trading_day(day: date, closed_days: Sequence[date]) -> bool:
    return day.weekday() < 5 and day not in closed_days


class XshgTradingCalendar:
    """沪深交易所日历，由法定节假日表推出。

    覆盖范围 = 节假日表有数据的连续年份（含首尾整年）。库对未来年份的
    数据是国家安排公布后的录入值，不是预测；某年没有数据即视为超出覆盖。
    越界一律抛 CalendarUnavailableError，不退回"周一到周五皆交易日"。
    依赖升级后覆盖范围会自动前移（见 tests/test_trading_calendar.py）。
    """

    def __init__(self, calendar_name: str = "SSE"):
        # calendar_name 保留以兼容既有调用；沪深两市节假日安排一致，不区分。
        del calendar_name
        self._closed_days: frozenset[date] = frozenset(_load_closed_days())
        years = [d.year for d in self._closed_days]
        self._coverage_start = date(min(years), 1, 1)
        self._coverage_end = date(max(years), 12, 31)
        self._sessions: list[date] | None = None

    @property
    def coverage_start(self) -> date:
        return self._coverage_start

    @property
    def coverage_end(self) -> date:
        return self._coverage_end

    def sessions(self, start: date, end: date) -> list[date]:
        if start > end:
            raise ValueError(f"区间起点晚于终点: {start} > {end}")
        if start < self.coverage_start or end > self.coverage_end:
            raise CalendarUnavailableError(
                f"请求区间 {start} ~ {end} 超出日历覆盖范围 "
                f"{self.coverage_start} ~ {self.coverage_end}"
            )
        # 从缓存的完整会话表切片
        return [s for s in self.all_sessions() if start <= s <= end]

    def all_sessions(self) -> Sequence[date]:
        """覆盖范围内的全部交易日（缓存）。"""
        if self._sessions is None:
            closed = self._closed_days
            sessions: list[date] = []
            day = self.coverage_start
            while day <= self.coverage_end:
                if _is_trading_day(day, closed):
                    sessions.append(day)
                day = date.fromordinal(day.toordinal() + 1)
            self._sessions = sessions
        return self._sessions


def _load_closed_days() -> set[date]:
    """加载覆盖范围内各年的法定节假日，并叠加交易所口径的补充休市日。

    `holidays` 不暴露"支持到哪一年"，而且无参构造不填充任何年份，
    所以从 HOLIDAYS_FIRST_YEAR 起逐年加载到硬上界；中间遇到空年份即停止。
    """
    from datetime import datetime

    import holidays

    today = datetime.now().date()
    hard_max = today.year + HOLIDAYS_HARD_MAX_YEAR_OFFSET
    closed: set[date] = set(EXTRA_CLOSED_DAYS)
    for year in range(HOLIDAYS_FIRST_YEAR, hard_max + 1):
        yearly = holidays.country_holidays("CN", years=year)
        if not yearly:
            break
        closed.update(yearly)
    if closed <= EXTRA_CLOSED_DAYS:
        raise CalendarUnavailableError(
            f"节假日表 {HOLIDAYS_FIRST_YEAR} 年起无数据，无法构建交易日历"
        )
    return closed


def diff_calendar_vs_market(
    calendar: TradingCalendar, bar_dates: Iterable[date]
) -> tuple[list[date], list[date]]:
    """日历与行情事实对账，返回 (日历休市但有K线的日期, 日历开市但缺K线的日期)。

    腾讯有 K 线的日子是真实发生的交易，是比任何节假日表都硬的事实。
    两边不一致只说明日历口径有偏差（例如交易所休市与法定放假差一天），
    调用方据此记告警；本函数不改日历、不抛异常。

    只校验 [最早 K 线日, 最晚 K 线日) 这个左闭右开区间：最晚一天可能是
    进行中的交易日（开盘前没有 K 线是正常的），不参与"缺 K 线"判定。
    覆盖范围外的 K 线日期原样归入第一类，方便暴露异常数据。
    """
    dates = sorted(set(bar_dates))
    if not dates:
        return [], []
    closed_with_bars = [d for d in dates if not _day_is_session(calendar, d)]
    first, last = dates[0], dates[-1]
    missing: list[date] = []
    if last > first and first >= calendar.coverage_start:
        try:
            sessions = calendar.sessions(first, last)
        except CalendarUnavailableError:
            sessions = None
        if sessions is not None:
            present = set(dates)
            missing = [s for s in sessions if s < last and s not in present]
    return closed_with_bars, missing


def _day_is_session(calendar: TradingCalendar, day: date) -> bool:
    try:
        return bool(calendar.sessions(day, day))
    except CalendarUnavailableError:
        return False
