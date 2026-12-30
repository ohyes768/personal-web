"""每周周报等权净值记账与快照冻结任务（每周六 12:10）。"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Callable

from src.db.session import SessionLocal
from src.scheduler.weekly_refresh import HISTORY_PATH, _now
from src.services.weekly_report_service import save_weekly_report_snapshot
from src.utils.logger import setup_logger

logger = setup_logger("fund-select.weekly-report.job")
TAB = "weekly-report"


def _append(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False) + "\n")


def weekly_report_snapshot_sync(
    *,
    job_id: str,
    history_path: Path | None = None,
    trigger: str = "scheduled",
    run_id: str | None = None,
    on_progress: Callable[[dict], None] | None = None,
) -> dict:
    """冻结当周严选主动股基池并推进等权净值记账曲线。"""
    path = history_path or HISTORY_PATH
    start = _now()
    metadata = dict(job_id=job_id, run_id=run_id, trigger=trigger, start=start)
    item: dict = dict(tab=TAB, start=start, status="running")
    if on_progress:
        on_progress({**metadata, "status": "running", "items": [item.copy()]})

    db = SessionLocal()
    try:
        snap = save_weekly_report_snapshot(db, live_bench=True)
        summary = {
            "episode_no": snap.episode_no,
            "week_start": snap.week_start,
            "as_of_date": snap.as_of_date,
            "pool_count": snap.pool_count,
            "pool_nav": snap.pool_nav,
            "bench_fund_nav": snap.bench_fund_nav,
            "pool_weekly_return_pct": snap.pool_weekly_return_pct,
        }
        item.update(status="success", result=summary)
    except Exception as exc:
        logger.exception("周报快照记账任务失败")
        item.update(status="failed", error=str(exc)[:300])
    finally:
        db.close()

    item["end"] = _now()
    record = {**metadata, "end": item["end"], "status": item["status"], "items": [item]}
    _append(path, record)
    return record
