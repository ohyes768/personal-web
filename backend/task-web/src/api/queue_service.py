"""服务间通用入队 API（2026-12-09 dividend 通道开关）。

调用方（dividend 后端等）经 Bearer token 入队/查结果/取消；52 worker 仍走
api/worker.py 的 claim/result。鉴权：Bearer token，env TASK_WEB_ENQUEUE_TOKEN
（未配置 = 接口 503 关闭，与 worker API 同模式）。外部任务回传后不触发
deliver（见 queue.complete），结果留在 runs 上由调用方轮询。
"""
from __future__ import annotations

import os

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from .. import queue

router = APIRouter(prefix="/queue", tags=["queue-service"])

_ENQUEUE_PROMPT_MAX = 200_000


def _token() -> str | None:
    return os.environ.get("TASK_WEB_ENQUEUE_TOKEN") or None


def _auth(authorization: str | None) -> None:
    expected = _token()
    if not expected:
        raise HTTPException(status_code=503, detail="入队 API 未启用（未配置 token）")
    if authorization != f"Bearer {expected}":
        raise HTTPException(status_code=401, detail="unauthorized")


class EnqueueBody(BaseModel):
    task_id: str
    prompt: str
    source: str
    external_id: str
    label: str = ""


@router.post("/enqueue", status_code=202)
def enqueue(body: EnqueueBody, authorization: str | None = Header(default=None)):
    _auth(authorization)
    if len(body.prompt) > _ENQUEUE_PROMPT_MAX:
        raise HTTPException(413, "prompt 超长")
    try:
        run_id = queue.enqueue_external(
            body.task_id, body.prompt, body.source, body.external_id, body.label)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if run_id is None:
        raise HTTPException(409, "同 (source, external_id) 已有排队中的任务")
    return {"run_id": run_id}


@router.get("/runs/{run_id}")
def run_status(run_id: str, authorization: str | None = Header(default=None),
               source: str = ""):
    _auth(authorization)
    status = queue.external_run_status(run_id, source)
    if status is None:
        raise HTTPException(404, "run 不存在或不属于该 source")
    return status


class CancelBody(BaseModel):
    source: str


@router.post("/runs/{run_id}/cancel")
def cancel(run_id: str, body: CancelBody,
           authorization: str | None = Header(default=None)):
    _auth(authorization)
    result = queue.cancel_external(run_id, body.source)
    if result is None:
        raise HTTPException(404, "run 不存在或不属于该 source")
    return {"status": result}
