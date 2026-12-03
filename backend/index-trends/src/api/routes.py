"""REST API。

内部统一 /api 前缀；外部经 Nginx /api/index-trends/* 剥前缀转发（新服务接入契约）。
指数代码全链路字符串（code-type-guidelines）：每个指数接口都按 {code} 取自己的
行情、模型与估值，未知代码返回 404 并列出支持列表。
"""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException, Query, Request

from src import __version__
from src.core.indexes import BY_CODE, DEFAULT_INDEX_CODE, index_codes
from src.core.star50 import STAR50_CODE
from src.core.models import (
    CURRENT_WEEKLY_MODEL_KINDS,
    LEGACY_KIND_TO_WEEKLY,
)
from src.data import lixinger as lx
from src.data.trading_calendar import CalendarUnavailableError
from src.services.trend_service import WeeklyTrendService
from src.services.valuation_service import ValuationService

router = APIRouter(prefix="/api")


def get_service(request: Request) -> WeeklyTrendService:
    service = getattr(request.app.state, "trend_service", None)
    if service is None:
        raise HTTPException(status_code=503, detail="服务未初始化")
    return service


def get_valuation_service(request: Request) -> ValuationService | None:
    """估值服务（未启用时为 None；页面按“估值不可用”降级）。"""
    return getattr(request.app.state, "valuation_service", None)


def valuation_status(request: Request, index_code: str = DEFAULT_INDEX_CODE) -> dict:
    """只读本地缓存的估值状态（不在 GET 内请求供应商）。"""
    service = get_valuation_service(request)
    if service is None:
        metrics = {
            metric: {
                "state": "disabled",
                "reason": "service_not_initialized",
                "metric": metric,
                "source": lx.VALUATION_SOURCE,
                "window": lx.VALUATION_WINDOW,
                "target_date": None,
                "as_of": None,
                "value": None,
                "percentile_pct": None,
                "captured_at": None,
                "windows": {
                    window: {
                        "state": "disabled",
                        "reason": "service_not_initialized",
                        "metric": metric,
                        "window": window,
                        "source": lx.VALUATION_SOURCE,
                        "target_date": None,
                        "as_of": None,
                        "value": None,
                        "percentile_pct": None,
                        "captured_at": None,
                    }
                    for window in lx.VALUATION_WINDOWS
                },
            }
            for metric in lx.VALUATION_METRIC_KEYS
        }
        legacy = metrics[lx.VALUATION_METRIC]
        return {
            "index_code": index_code,
            "state": "disabled",
            "reason": "service_not_initialized",
            "source": lx.VALUATION_SOURCE,
            "metric": lx.VALUATION_METRIC,
            "window": lx.VALUATION_WINDOW,
            "target_date": None,
            "as_of": None,
            "pe_ttm": None,
            "percentile_pct": None,
            "captured_at": None,
            "metrics": metrics,
        }
    return service.status(index_code=index_code)


def _require_supported_index(code: str) -> None:
    if code not in BY_CODE:
        supported = "、".join(index_codes())
        raise HTTPException(
            status_code=404, detail=f"暂不支持指数: {code}（支持 {supported}）"
        )


def _require_channel_index(code: str) -> None:
    """通道类接口（模型窗口、通道图）只对有通道的指数开放。"""
    _require_supported_index(code)
    if not BY_CODE[code].has_channel:
        raise HTTPException(
            status_code=409,
            detail=f"{BY_CODE[code].name}不提供回归通道，只有价格走势与估值分位",
        )


def _resolve_current_kind(kind: str) -> str:
    """旧月线 kind 只作为别名解析到周线，响应里的 timeframe 仍是 week。"""
    mapped = LEGACY_KIND_TO_WEEKLY.get(kind, kind)
    if mapped not in CURRENT_WEEKLY_MODEL_KINDS:
        raise HTTPException(status_code=400, detail=f"非法当前模型: {kind}")
    return mapped


_MONTHLY_MODEL_DETAIL = "该模型属于月线周期，不能用于周线图。请改用周线模型。"


@router.get("/health")
async def health() -> dict:
    return {"status": "ok", "service": "index-trends", "version": __version__}


@router.get("/indices")
async def indices(request: Request) -> dict:
    return get_service(request).indices_overview()


@router.get("/indices/{code}/history")
async def history(code: str, request: Request) -> dict:
    _require_channel_index(code)
    return get_service(request).history_overview(code)


@router.get("/indices/{code}/chart")
async def chart(
    code: str,
    request: Request,
    model: str = Query(..., description="模型ID，或 kind:<当前模型种类> 取最新版本"),
    scope: str = Query("current", pattern="^(history|current)$"),
) -> dict:
    _require_channel_index(code)
    service = get_service(request)
    if model.startswith("kind:"):
        kind = _resolve_current_kind(model.split(":", 1)[1])
        target = service.store.latest_weekly_model(code, kind)
    else:
        target = service.weekly_model_by_id(code, model)
        if target is None and service.monthly_model_by_id(model) is not None:
            raise HTTPException(status_code=409, detail=_MONTHLY_MODEL_DETAIL)
    if target is None:
        raise HTTPException(status_code=404, detail=f"模型不存在: {model}")
    return service.build_chart(target, scope)


@router.get("/indices/{code}/status")
async def status(
    code: str,
    request: Request,
    model: str = Query(..., description="当前模型种类 trailing_10y_weekly|since_inception_weekly，旧月线 kind 仅作别名"),
) -> dict:
    _require_supported_index(code)
    kind = _resolve_current_kind(model)
    payload = get_service(request).current_status(code, kind)
    # 估值与模型无关：同一指数的两个模型共享一份估值口径
    payload["valuation"] = valuation_status(request, code)
    return payload


@router.get("/indices/{code}/prices")
async def prices(
    code: str,
    request: Request,
    weeks: int = Query(260, ge=20, le=1200, description="返回最近多少个完整周"),
) -> dict:
    """价格走势（周收盘序列）：任何指数都能取，不需要通道模型。"""
    _require_supported_index(code)
    return get_service(request).price_series(code, weeks)


@router.get("/indices/{code}/strategy")
async def strategy(code: str, request: Request) -> dict:
    if code != STAR50_CODE:
        raise HTTPException(status_code=404, detail="该指数未配置定投策略")
    service = getattr(request.app.state, "star50_service", None)
    if service is None:
        raise HTTPException(status_code=503, detail="策略服务未初始化")
    try:
        return service.status()
    except CalendarUnavailableError as exc:
        raise HTTPException(status_code=503, detail="交易日历暂不可用") from exc


@router.get("/indices/{code}/valuation")
async def valuation(code: str, request: Request) -> dict:
    """某指数的估值状态（PB 与 PE-TTM 两条分位）。

    与通道解耦：只做估值的指数走这里，不需要 model 参数。
    """
    _require_supported_index(code)
    return valuation_status(request, code)


@router.get("/indices/{code}/valuation/history")
async def valuation_history(
    code: str,
    request: Request,
    metric: str = Query(..., description="指标：pb_mcw（主）| pe_ttm_mcw"),
    window: str = Query(
        lx.VALUATION_WINDOW,
        description=f"分位窗口：{'|'.join(lx.VALUATION_WINDOWS)}（默认主口径 {lx.VALUATION_WINDOW}）",
    ),
    start_date: str | None = Query(None, description="起始日期（YYYY-MM-DD，可选）"),
) -> dict:
    """分位历史序列（分位走势图数据源）。"""
    _require_supported_index(code)
    if metric not in lx.VALUATION_METRIC_KEYS:
        supported = "、".join(lx.VALUATION_METRIC_KEYS)
        raise HTTPException(status_code=400, detail=f"不支持的指标: {metric}（支持 {supported}）")
    if window not in lx.VALUATION_WINDOWS:
        supported_windows = "、".join(lx.VALUATION_WINDOWS)
        raise HTTPException(
            status_code=400, detail=f"不支持的窗口: {window}（支持 {supported_windows}）"
        )
    service = get_valuation_service(request)
    if service is None:
        raise HTTPException(status_code=503, detail="估值服务未初始化")
    return service.history(code, metric, start_date, window)


@router.get("/reports")
async def list_reports(
    request: Request,
    limit: int = Query(20, ge=1, le=100),
) -> dict:
    """历史周报只读存档；新简报由 Hermes 生成与投递。"""
    service = get_service(request)
    return {"reports": service.store.list_reports(limit), "total_returned": min(limit, 100)}


@router.post("/refresh")
async def refresh(
    request: Request,
    index_code: str = Query(DEFAULT_INDEX_CODE, description="要刷新的指数代码"),
) -> dict:
    """手动刷新：行情按指数互不影响，估值尽力而为。"""
    _require_supported_index(index_code)
    service = get_service(request)
    from src.data.provider import ProviderError

    has_channel = BY_CODE[index_code].has_channel
    result = None
    if has_channel:
        try:
            result = await service.refresh(index_code)
        except ProviderError as e:
            raise HTTPException(status_code=502, detail=str(e))  # noqa: B904
        except ValueError as e:
            raise HTTPException(status_code=502, detail=f"数据校验失败: {e}")  # noqa: B904
    # 估值采集尽力而为：失败不改行情的成功/失败语义，只在响应里给出估值状态
    valuation_service = get_valuation_service(request)
    valuation = valuation_status(request, index_code)
    if valuation_service is not None:
        try:
            valuation = await asyncio.to_thread(
                valuation_service.refresh, index_code=index_code
            )
        except Exception:  # noqa: BLE001 — 估值异常不改变行情结果
            valuation = valuation_status(request, index_code)
    return {
        "success": result.success if result else valuation.get("state") != "error",
        "message": result.message if result else "已刷新行情与估值（该指数不拟合回归通道）",
        "index_code": index_code,
        "data_cutoff_week": result.data_cutoff_week if result else None,
        "new_models": result.new_models if result else None,
        "weekly_count": result.weekly_count if result else None,
        "snapshot_id": result.snapshot_id if result else None,
        "valuation": valuation,
    }
