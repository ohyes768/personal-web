"""FastAPI 应用入口。"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Awaitable, Callable

from fastapi import FastAPI

from src import __version__
from src.api.routes import router
from src.config import get_settings
from src.core.indexes import index_codes
from src.services.scheduler import JOB_DAILY, JOB_VALUATION, RefreshScheduler
from src.services.star50_service import Star50Service
from src.services.store import Store
from src.services.trend_service import WeeklyTrendService
from src.services.valuation_service import ValuationService

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("index-trends")


def build_jobs(
    market_job: Callable[[], Awaitable[object]],
    valuation_job: Callable[[], Awaitable[object]],
) -> dict[str, Callable[[], Awaitable[object]]]:
    """构造两个互相独立的调度回调。

    - daily：工作日 16:30 行情刷新，**不联动估值**。
    - valuation：工作日 16:32 估值采集；休市日跳过，日历不可用时抛错。
    """
    return {JOB_DAILY: market_job, JOB_VALUATION: valuation_job}


def create_app() -> FastAPI:
    settings = get_settings()
    store = Store(settings.data_dir / "index-trends.db")
    trend_service = WeeklyTrendService(store)
    star50_service = Star50Service(store, trend_service.trading_calendar)
    valuation_service = ValuationService(
        store,
        token=settings.lixinger_token.get_secret_value(),
        calendar=trend_service.trading_calendar,
    )

    async def daily_job() -> object:
        # 行情刷新与估值采集解耦：估值由独立的 16:32 任务负责，
        # 行情失败也不改变估值的采集时机。
        # 按指数逐个刷新：一个指数的行情异常不阻断其他指数。
        results: dict[str, object] = {}
        # 行情对所有指数都采：没有通道的指数也要价格走势
        for code in index_codes():
            try:
                results[code] = await trend_service.refresh(code)
            except Exception:  # noqa: BLE001 — 单指数失败不影响其他指数
                logger.exception("行情刷新失败: %s", code)
                results[code] = {"index_code": code, "success": False}
        return results

    async def valuation_job() -> object:
        # 每日估值采集：休市日跳过（不发请求），日历不可用时抛错。
        results = []
        for code in index_codes():
            # 按指数隔离：一个指数采集失败不得中断其余指数的采集
            try:
                result = await asyncio.to_thread(valuation_service.refresh_scheduled, code)
            except Exception:  # noqa: BLE001 — 单指数失败不影响其他指数
                logger.exception("估值采集失败: %s", code)
                results.append({"index_code": code, "state": "error"})
                continue
            if isinstance(result, dict) and result.get("skipped"):
                logger.info("估值采集跳过：%s %s", code, result.get("reason"))
            results.append(result)
        return results

    jobs = build_jobs(daily_job, valuation_job)
    scheduler = RefreshScheduler(
        refresh_fn=jobs[JOB_DAILY],
        daily_cron=settings.daily_refresh_cron,
        valuation_fn=jobs[JOB_VALUATION],
        valuation_cron=settings.valuation_refresh_cron,
        star50_fn=star50_service.collect,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        scheduler.start()
        app.state.scheduler = scheduler
        app.state.trend_service = trend_service
        app.state.valuation_service = valuation_service
        app.state.star50_service = star50_service
        # 启动估值初始化；简报调度与投递由 Hermes 负责。
        valuation_init = asyncio.create_task(_refresh_valuation(valuation_service))
        star50_init = asyncio.create_task(scheduler.run_star50())
        logger.info("index-trends %s 启动，数据目录 %s", __version__, settings.data_dir)
        try:
            yield
        finally:
            valuation_init.cancel()
            star50_init.cancel()
            await asyncio.gather(valuation_init, star50_init, return_exceptions=True)
            await scheduler.shutdown()
            store.close()
            logger.info("index-trends 已关闭")

    app = FastAPI(title="Index Trends API", version=__version__, lifespan=lifespan)
    app.include_router(router)
    return app


async def _refresh_valuation(valuation_service: ValuationService) -> None:
    """采集全部指数的估值（尽力而为）：异常只记录，不影响行情。"""
    for code in index_codes():
        worker = asyncio.create_task(asyncio.to_thread(valuation_service.refresh, index_code=code))
        try:
            await asyncio.shield(worker)
        except asyncio.CancelledError:
            # 取消等待无法停止已经在读写 SQLite 的线程，退出前先等本次调用落地。
            await asyncio.gather(worker, return_exceptions=True)
            raise
        except Exception as exc:  # noqa: BLE001 — 估值问题不阻断其他链路
            logger.warning("估值采集失败 %s: %s", code, exc)


app = create_app()


if __name__ == "__main__":
    import uvicorn

    settings = get_settings()
    uvicorn.run(
        "src.main:app",
        host=settings.service_host,
        port=settings.service_port,
        reload=True,
    )
