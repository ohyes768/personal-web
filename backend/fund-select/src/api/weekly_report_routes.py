"""周报聚合与历史净值记账只读 API（GET /api/funds/weekly-report*）。

⚠ 注册顺序：本 router 必须在通用 /{code} 路由之前 include（src/main.py）。
"""
from __future__ import annotations

import json
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from src.db.models import WeeklyReportSnapshot
from src.db.session import get_db
from src.services.weekly_report_service import (
    build_weekly_report_payload,
    evaluate_checkup_funds,
    list_weekly_snapshots,
    save_weekly_report_snapshot,
)

router = APIRouter(tags=["weekly-report"])


@router.get("/weekly-report")
async def get_weekly_report(
    week: Optional[str] = Query(None, description="指定周起始周一 YYYY-MM-DD；默认最新完整周"),
    checkup_codes: Optional[str] = Query(
        None,
        description="可选逗号分隔 6 位基金代码，作为 P5 热门/粉丝体检对象（如 001102,012414）",
    ),
    live_bench: bool = Query(True, description="是否实时拉取 930950/沪深300 基准统计"),
    db: Session = Depends(get_db),
):
    """返回周报完整结构化数据（有已冻结快照且未指定重算时优先复用，支持动态覆盖体检代码）。"""
    parsed_week: date | None = None
    if week:
        try:
            parsed_week = date.fromisoformat(week)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="week 须为 YYYY-MM-DD 格式") from exc

    codes_list = [c.strip() for c in checkup_codes.split(",") if c.strip()] if checkup_codes else None

    if parsed_week is not None:
        snap = db.get(WeeklyReportSnapshot, parsed_week.isoformat())
        if snap is not None:
            payload = json.loads(snap.payload_json)
            if codes_list:
                pool_set = {x["code"] for x in payload.get("pool", [])}
                payload["checkups"] = evaluate_checkup_funds(db, codes_list, pool_set)
            payload["meta"]["saved_snapshot"] = True
            return payload

    try:
        return build_weekly_report_payload(
            db,
            week_start=parsed_week,
            checkup_codes=codes_list,
            live_bench=live_bench,
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/weekly-report/history")
async def get_weekly_report_history(
    limit: int = Query(52, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """返回已冻结的历史周报记账快照列表（最新在前）。"""
    items = list_weekly_snapshots(db, limit=limit)
    return {"total": len(items), "items": items}


@router.post("/weekly-report/snapshot")
async def create_weekly_report_snapshot(
    week: Optional[str] = Query(None, description="指定周起始周一 YYYY-MM-DD；默认最新完整周"),
    checkup_codes: Optional[str] = Query(None, description="可选逗号分隔 6 位体检代码"),
    live_bench: bool = Query(True),
    db: Session = Depends(get_db),
):
    """手工触发并冻结当周等权净值记账快照（同周幂等）。"""
    parsed_week: date | None = None
    if week:
        try:
            parsed_week = date.fromisoformat(week)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="week 须为 YYYY-MM-DD 格式") from exc
    codes_list = [c.strip() for c in checkup_codes.split(",") if c.strip()] if checkup_codes else None
    try:
        snap = save_weekly_report_snapshot(
            db,
            week_start=parsed_week,
            checkup_codes=codes_list,
            live_bench=live_bench,
        )
        return json.loads(snap.payload_json)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
