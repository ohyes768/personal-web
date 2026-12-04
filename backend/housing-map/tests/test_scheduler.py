"""scheduler 模块测试: 周二全量 + 周五补漏 cron、409 互斥不抛、启停幂等"""

import asyncio
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from apscheduler.triggers.cron import CronTrigger

from src import scheduler
from src.scheduler import (
    FULL_REFRESH_CRON,
    FULL_REFRESH_JOB_ID,
    MISSING_REFRESH_CRON,
    MISSING_REFRESH_JOB_ID,
    run_full_refresh,
    run_missing_refresh,
    shutdown_scheduler,
    start_scheduler,
)


@pytest.fixture(autouse=True)
def _reset_scheduler():
    """清掉模块级单例，避免失败用例残留影响后续用例。"""
    yield
    scheduler._scheduler = None

_SHANGHAI = ZoneInfo("Asia/Shanghai")
# 2026-11-30 是周一 00:00（下次触发应是周二 05:30）
_MONDAY_START = datetime(2026, 11, 30, 0, 0, tzinfo=_SHANGHAI)
# 2026-12-03 是周四 20:00（下次全量触发点是下周二；下次补漏是明天周五）
_THURSDAY_EVE = datetime(2026, 12, 3, 20, 0, tzinfo=_SHANGHAI)


def test_full_cron_fires_tuesday_0530():
    # 周一 00:00 算下次全量触发，必须落在周二 05:30
    # （dow 若误写数字会被当成 crontab 习惯，周二直接被跳过）
    trigger = CronTrigger.from_crontab(FULL_REFRESH_CRON, timezone="Asia/Shanghai")
    nxt = trigger.get_next_fire_time(None, _MONDAY_START)
    assert nxt == datetime(2026, 12, 1, 5, 30, tzinfo=_SHANGHAI)


def test_missing_cron_fires_friday_0530():
    # 周四晚上算下次补漏触发，落在周五 05:30
    trigger = CronTrigger.from_crontab(MISSING_REFRESH_CRON, timezone="Asia/Shanghai")
    nxt = trigger.get_next_fire_time(None, _THURSDAY_EVE)
    assert nxt == datetime(2026, 12, 4, 5, 30, tzinfo=_SHANGHAI)


def test_full_cron_from_friday_fires_next_tuesday():
    # 周五 06:00（补漏刚跑完）算下次全量，落在下周二
    friday_after = datetime(2026, 12, 4, 6, 0, tzinfo=_SHANGHAI)
    trigger = CronTrigger.from_crontab(FULL_REFRESH_CRON, timezone="Asia/Shanghai")
    nxt = trigger.get_next_fire_time(None, friday_after)
    assert nxt == datetime(2026, 12, 8, 5, 30, tzinfo=_SHANGHAI)


def test_run_full_refresh_skips_when_busy(monkeypatch):
    # 已有刷新在跑 (409): 只记日志，不抛异常（抛了会被 APScheduler 记为 job error）
    async def fake_start(limit, mode="all"):
        return False, 409, {"success": False, "error": "已有刷新任务在运行"}

    monkeypatch.setattr(scheduler.refresh_service, "start_refresh", fake_start)
    asyncio.run(run_full_refresh())  # 不抛即通过


def test_run_full_refresh_swallows_start_failure(monkeypatch):
    # 启动失败 (500): 记 error 日志但不抛，避免下一轮 misfire 噪音
    async def fake_start(limit, mode="all"):
        return False, 500, {"success": False, "error": "小区清单为空"}

    monkeypatch.setattr(scheduler.refresh_service, "start_refresh", fake_start)
    asyncio.run(run_full_refresh())


def test_run_full_refresh_starts_all_mode(monkeypatch):
    calls = []

    async def fake_start(limit, mode="all"):
        calls.append((limit, mode))
        return True, 200, {"success": True, "data": {"total": 142}}

    monkeypatch.setattr(scheduler.refresh_service, "start_refresh", fake_start)
    asyncio.run(run_full_refresh())
    assert calls == [(0, "all")]  # 0 = 全量, mode=all


def test_run_missing_refresh_starts_missing_mode(monkeypatch):
    calls = []

    async def fake_start(limit, mode="all"):
        calls.append((limit, mode))
        return True, 200, {"success": True, "data": {"total": 21}}

    monkeypatch.setattr(scheduler.refresh_service, "start_refresh", fake_start)
    asyncio.run(run_missing_refresh())
    assert calls == [(0, "missing")]  # 补漏: mode=missing


def test_start_scheduler_registers_both_jobs():
    # AsyncIOScheduler 的 start/shutdown 都要在运行中的事件循环里（生产在 lifespan 内）
    async def scenario():
        start_scheduler()
        assert scheduler._scheduler is not None
        jobs = {job.id for job in scheduler._scheduler.get_jobs()}
        assert FULL_REFRESH_JOB_ID in jobs
        assert MISSING_REFRESH_JOB_ID in jobs
        start_scheduler()  # 第二次调用: 只记警告，不新建
        assert scheduler._scheduler is not None
        shutdown_scheduler()
        assert scheduler._scheduler is None

    asyncio.run(scenario())


def test_shutdown_scheduler_idempotent():
    shutdown_scheduler()  # 未启动时静默
    assert scheduler._scheduler is None
