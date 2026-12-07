"""
52 队列管理 API（页面用，走站点 basic auth 保护，无独立 token）。

页面：task-web /worker52。动作边界：只做队列操作（重投/放弃/查产物），
不改 prompt——prompt 唯一来源仍是 tasks.yaml（登记制）。
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from .. import queue

router = APIRouter(prefix="/worker-queue", tags=["worker52-admin"])


@router.get("")
def queue_view():
    """队列区 + 历史区 + 统计条，页面一次拉全。"""
    items = queue.list_queue()
    history = queue.list_history()
    stats = {
        "queued": sum(1 for i in items if i["status"] == "queued"),
        "running": sum(1 for i in items if i["status"] == "running"),
        "history": len(history),
        "success": sum(1 for h in history if h["run"]["status"] == "success"),
    }
    return {"items": items, "history": history, "stats": stats}


@router.post("/{run_id}/requeue")
def requeue(run_id: str):
    if not queue.requeue(run_id):
        raise HTTPException(404, "run 不在队列中或状态不可重投")
    return {"ok": True}


@router.post("/{run_id}/abandon")
def abandon(run_id: str):
    if not queue.abandon(run_id, "（页面手动放弃）"):
        raise HTTPException(404, "run 不在队列中或状态不可放弃")
    return {"ok": True}


@router.get("/runs/{run_id}/artifacts")
def artifacts(run_id: str):
    return {"run_id": run_id, "artifacts": queue.list_artifacts(run_id)}


@router.get("/runs/{run_id}/artifacts/{name}")
def artifact_content(run_id: str, name: str):
    content = queue.read_artifact(run_id, name)
    if content is None:
        raise HTTPException(404, "产物不存在")
    return {"name": name, "content": content}
