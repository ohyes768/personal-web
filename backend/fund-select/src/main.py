"""
FastAPI 应用入口
fund-select 后端服务
"""
import sys
from contextlib import asynccontextmanager
from pathlib import Path

# 加载 .env / .env.local（在所有 import 之前，确保 os.getenv 读到值）
try:
    from dotenv import load_dotenv
    PROJECT_ROOT = Path(__file__).parent.parent
    load_dotenv(PROJECT_ROOT / ".env")
    load_dotenv(PROJECT_ROOT / ".env.local", override=True)  # .env.local 优先级最高
except ImportError:
    pass  # 没装 python-dotenv 也不报错，走 os.getenv 默认值

# 添加项目根目录到 Python 路径
PROJECT_ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from src.api.routes import (
    router,
    router_discovery_bond,
    router_discovery_stock,
    router_stock,
)
from src.api.manager_routes import router as router_managers
from src.api.sharpe_board import router as sharpe_board_router
from src.api.sharpe_trend import router as sharpe_trend_router
from src.db.session import init_db
from src.scheduler.manager import SchedulerManager
from src.scheduler.routes import router as scheduler_router
from src.utils.config import get_server_host, get_server_port
from src.utils.logger import setup_logger

logger = setup_logger("fund-select")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("=" * 50)
    logger.info("fund-select 服务启动中...")
    logger.info(f"地址: {get_server_host()}:{get_server_port()}")
    logger.info("=" * 50)

    # 建表（幂等）
    init_db()

    # 启动定时调度（四个 tab 每周六错峰刷新）
    scheduler = SchedulerManager()
    scheduler.start(app)
    app.state.scheduler = scheduler

    yield

    logger.info("fund-select 服务关闭中...")
    await scheduler.shutdown(wait=False)


app = FastAPI(
    title="Fund Select API",
    description="债基筛选平台 API（31 只精选基金）",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(scheduler_router, prefix="/api/funds")
# 静态 /sharpe-board 与 /managers 必须在通用 /{code} 详情路由（router）之前注册：
# FastAPI 按注册顺序匹配，后注册会被 /{code} 吞掉当基金代码查（404）
# /replacement/* 同理须在通用 /{code} 之前注册
from src.api.replacement_routes import router as replacement_router
from src.api.weekly_report_routes import router as weekly_report_router

app.include_router(weekly_report_router, prefix="/api/funds")
app.include_router(replacement_router, prefix="/api/funds")
app.include_router(sharpe_board_router, prefix="/api/funds")
app.include_router(sharpe_trend_router, prefix="/api/funds")
app.include_router(router_managers, prefix="/api/funds")
app.include_router(router, prefix="/api/funds")
app.include_router(router_stock, prefix="/api/funds")
app.include_router(router_discovery_bond, prefix="/api/funds")
app.include_router(router_discovery_stock, prefix="/api/funds")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "src.main:app",
        host=get_server_host(),
        port=get_server_port(),
        reload=False,
        log_level="info",
    )
