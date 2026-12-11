"""task-web 52 队列客户端（dividend 执行通道开关，2026-12-09）。

经 task-web 服务间 API（/api/queue/*）入队 / 查结果 / 取消，52 侧 worker
执行后回传结果落 runs，dividend 轮询取回走现有解析校验。所有错误抛
TaskQueueError；入队网络失败不自动重试（避免重复任务，幂等由
(source, external_id) 兜底，调用方需换 external_id 才能重投）。
"""
from __future__ import annotations

import logging
import os
import time
from dataclasses import dataclass
from typing import Any, Optional

import requests

logger = logging.getLogger(__name__)


class TaskQueueError(Exception):
    """task-web 队列通道错误（网络 / HTTP / 契约）。"""


@dataclass(frozen=True)
class TaskQueueConfig:
    base_url: str
    token: str

    @classmethod
    def from_env(cls) -> "TaskQueueConfig":
        return cls(
            base_url=os.environ.get("TASK_WEB_QUEUE_BASE_URL", "").rstrip("/"),
            token=os.environ.get("TASK_WEB_QUEUE_TOKEN", ""),
        )

    def is_configured(self) -> bool:
        return bool(self.base_url and self.token)


SOURCE = "dividend"
POLL_INTERVAL_DEFAULT = 15.0


class TaskQueueClient:
    """task-web 队列 HTTP 客户端；fn 参数仅测试注入用。"""

    def __init__(self, config: TaskQueueConfig,
                 enqueue_fn=None, status_fn=None, cancel_fn=None):
        self._config = config
        self._enqueue_fn = enqueue_fn
        self._status_fn = status_fn
        self._cancel_fn = cancel_fn

    @property
    def is_configured(self) -> bool:
        return self._config.is_configured()

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self._config.token}"}

    def enqueue(self, task_id: str, prompt: str, external_id: str,
                label: str = "") -> str:
        """入队一条外部任务，返回 task-web run_id。409 = 同 id 已排队（幂等），
        4xx/5xx/网络错误抛 TaskQueueError。"""
        if self._enqueue_fn is not None:
            return self._enqueue_fn(task_id, prompt, external_id, label)
        try:
            resp = requests.post(
                f"{self._config.base_url}/api/queue/enqueue",
                json={"task_id": task_id, "prompt": prompt, "source": SOURCE,
                      "external_id": external_id, "label": label[:120]},
                headers=self._headers(), timeout=10)
        except requests.RequestException as exc:
            raise TaskQueueError(f"入队请求异常: {exc}") from exc
        if resp.status_code == 202:
            run_id = str(resp.json().get("run_id") or "")
            if not run_id:
                raise TaskQueueError("入队响应缺少 run_id")
            return run_id
        if resp.status_code == 409:
            raise TaskQueueError("同条目已在 52 队列排队中（幂等拒绝）")
        raise TaskQueueError(f"入队失败 HTTP {resp.status_code}: {resp.text[:200]}")

    def get_run(self, run_id: str) -> dict:
        if self._status_fn is not None:
            return self._status_fn(run_id)
        try:
            resp = requests.get(
                f"{self._config.base_url}/api/queue/runs/{run_id}",
                params={"source": SOURCE}, headers=self._headers(), timeout=10)
        except requests.RequestException as exc:
            raise TaskQueueError(f"查询请求异常: {exc}") from exc
        if resp.status_code == 200:
            return resp.json()
        if resp.status_code == 404:
            raise TaskQueueError(f"task-web 无此 run 或来源不符: {run_id}")
        raise TaskQueueError(f"查询失败 HTTP {resp.status_code}: {resp.text[:200]}")

    def cancel(self, run_id: str) -> bool:
        """取消；返回是否确认取消。任务已终态时 task-web 返回其终态 → 视为已结束。"""
        if self._cancel_fn is not None:
            return bool(self._cancel_fn(run_id))
        try:
            resp = requests.post(
                f"{self._config.base_url}/api/queue/runs/{run_id}/cancel",
                json={"source": SOURCE}, headers=self._headers(), timeout=10)
        except requests.RequestException as exc:
            logger.warning("task-web 取消请求异常 %s: %s", run_id, exc)
            return False
        if resp.status_code == 200:
            return True
        if resp.status_code == 404:
            return False
        logger.warning("task-web 取消失败 %s: HTTP %s", run_id, resp.status_code)
        return False

    def poll_until_terminal(self, run_id: str, timeout: float,
                            interval: float = POLL_INTERVAL_DEFAULT,
                            should_cancel=None, on_status=None) -> dict:
        """轮询到终态；should_cancel() 真值时先取消再等终态。返回终态 dict。

        on_status(status) 在每次查询到新状态时回调（queued→running→终态），
        供调用方把「52 已领取」与调度态区分开；回调异常不影响轮询。
        超时抛 TaskQueueError（含最后状态）。查询连续失败不中断轮询（task-web
        重启窗口），仅在 cancel 检查点与超时判定时生效。

        timeout 只计执行时长：deadline 从 run 首次进入 running 才起算，
        task-web 队列里排队（queued）的时间不计入——排队多久取决于 52 侧
        队列深度，把排队算进单个任务超时会把未执行的任务误判成超时。
        排队阶段没有本地上限，取消（cancel_requested）仍然随时生效。
        """
        run_deadline: Optional[float] = None
        cancel_sent = False
        last_error: Optional[str] = None
        last_status: Optional[str] = None
        while True:
            if should_cancel is not None and should_cancel() and not cancel_sent:
                self.cancel(run_id)
                cancel_sent = True
            try:
                data = self.get_run(run_id)
                last_error = None
            except TaskQueueError as exc:
                last_error = str(exc)
                if run_deadline is not None and time.monotonic() >= run_deadline:
                    raise TaskQueueError(
                        f"task-web run {run_id} 查询超时（最后错误: {last_error}）")
                time.sleep(interval)
                continue
            status = str(data.get("status") or "")
            if on_status is not None and status != last_status:
                try:
                    on_status(status)
                except Exception:
                    pass
                last_status = status
            if status in ("success", "failed", "cancelled"):
                return data
            if status == "running" and run_deadline is None:
                run_deadline = time.monotonic() + timeout
            if run_deadline is not None and time.monotonic() >= run_deadline:
                if not cancel_sent:
                    self.cancel(run_id)
                raise TaskQueueError(
                    f"task-web run {run_id} 超过 {timeout}s 未完成（最后状态 {status or 'unknown'}），已请求取消")
            time.sleep(interval)

    def fetch_log_tail(self, run_id: str) -> str:
        data = self.get_run(run_id)
        return str(data.get("log_tail") or "")


def load_client() -> TaskQueueClient:
    return TaskQueueClient(TaskQueueConfig.from_env())


def availability(config: Optional[TaskQueueConfig] = None) -> tuple[bool, str]:
    """开关可用性：(True, "") 或 (False, 原因)。"""
    cfg = config or TaskQueueConfig.from_env()
    if not cfg.base_url:
        return False, "未配置 TASK_WEB_QUEUE_BASE_URL"
    if not cfg.token:
        return False, "未配置 TASK_WEB_QUEUE_TOKEN"
    return True, ""
