"""
52 worker 专用 API（nginx /taskweb-api/ → /api/worker/*）。

鉴权：Bearer token，env TASK_WEB_WORKER_TOKEN（未配置 = 接口 503 关闭）。
52 侧只出站访问，三个动作：claim（领任务）/ result（回传）/ heartbeat（续期）。
"""
from __future__ import annotations

import logging
import os

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from .. import db, queue

logger = logging.getLogger("task-web.worker-api")

router = APIRouter(prefix="/worker", tags=["worker52"])


def _token() -> str | None:
    return os.environ.get("TASK_WEB_WORKER_TOKEN") or None


def _auth(authorization: str | None) -> None:
    expected = _token()
    if not expected:
        raise HTTPException(status_code=503, detail="worker API 未启用（未配置 token）")
    if authorization != f"Bearer {expected}":
        raise HTTPException(status_code=401, detail="unauthorized")


@router.post("/claim")
def claim(authorization: str | None = Header(default=None)):
    _auth(authorization)
    job = queue.claim()
    return {"job": job}  # job=None 表示队列为空


class HeartbeatBody(BaseModel):
    run_id: str


@router.post("/heartbeat")
def heartbeat(body: HeartbeatBody, authorization: str | None = Header(default=None)):
    _auth(authorization)
    deadline = queue.heartbeat(body.run_id)
    if deadline is None:
        raise HTTPException(status_code=404, detail="run 不在队列中")
    return {"deadline": deadline}


class Artifact(BaseModel):
    name: str
    content: str


class ResultBody(BaseModel):
    run_id: str
    success: bool
    final_response: str = ""
    artifacts: list[Artifact] = []
    usage: dict | None = None


@router.post("/result")
def result(body: ResultBody, authorization: str | None = Header(default=None)):
    _auth(authorization)
    run = db.get_run(body.run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run 不存在")
    if run["status"] not in ("running", "queued"):
        raise HTTPException(status_code=409, detail=f"run 状态为 {run['status']}，不可回传")
    out = queue.complete(body.run_id, body.final_response,
                         [a.model_dump() for a in body.artifacts], body.success,
                         usage=body.usage)
    return out
