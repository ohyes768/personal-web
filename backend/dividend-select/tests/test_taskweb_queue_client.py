"""taskweb_queue_client.poll_until_terminal 的超时语义测试。

2026-12-11 收口：timeout 只计执行时长（run 首次进入 running 才起算），
task-web 队列里排队（queued）的时间不计入——排队多久取决于 52 侧队列深度，
不应把未执行的任务误判成超时。
"""
import time

import pytest

from src.services.taskweb_queue_client import TaskQueueClient, TaskQueueConfig, TaskQueueError


@pytest.fixture()
def fast_client():
    def make(status_seq, interval=0.0):
        calls = {"n": 0}

        def status_fn(run_id: str) -> dict:
            idx = min(calls["n"], len(status_seq) - 1)
            calls["n"] += 1
            return {"status": status_seq[idx], "output": ""}

        return TaskQueueClient(
            TaskQueueConfig(base_url="http://test", token="t"),
            enqueue_fn=None, status_fn=status_fn, cancel_fn=None,
        ), calls, status_fn, interval

    return make


def test_queued_time_not_counted_into_timeout(fast_client):
    """run 长时间停留在 queued：即使超过 timeout 也不判超时，直到 running。"""
    # timeout=0.05，先在 queued 停 0.2s（远超 timeout），再转 running
    client, _, _, interval = fast_client(["queued", "queued", "queued", "running", "success"], interval=0.02)
    data = client.poll_until_terminal("r1", timeout=0.05, interval=interval)
    assert data["status"] == "success"


def test_timeout_counts_from_running(fast_client):
    """进入 running 后超过 timeout 未到终态：判超时并请求取消。"""
    cancels = []

    def cancel_fn(run_id: str) -> bool:
        cancels.append(run_id)
        return True

    def status_fn(run_id: str) -> dict:
        return {"status": "running", "output": ""}

    client = TaskQueueClient(
        TaskQueueConfig(base_url="http://test", token="t"),
        enqueue_fn=None, status_fn=status_fn, cancel_fn=cancel_fn,
    )
    with pytest.raises(TaskQueueError, match="超过 0.05s 未完成"):
        client.poll_until_terminal("r1", timeout=0.05, interval=0.0)
    assert cancels == ["r1"]


def test_queued_forever_does_not_timeout_but_cancel_works(fast_client):
    """一直 queued 不超时；取消请求生效后 task-web 返回 cancelled 终态。"""
    cancel_requested = {"v": False}

    def cancel_fn(run_id: str) -> bool:
        cancel_requested["v"] = True
        return True

    calls = {"n": 0}

    def status_fn(run_id: str) -> dict:
        calls["n"] += 1
        return {"status": "cancelled" if cancel_requested["v"] else "queued", "output": ""}

    def should_cancel() -> bool:
        return calls["n"] >= 3  # 查询 3 次后发起取消

    client = TaskQueueClient(
        TaskQueueConfig(base_url="http://test", token="t"),
        enqueue_fn=None, status_fn=status_fn, cancel_fn=cancel_fn,
    )
    data = client.poll_until_terminal("r1", timeout=0.05, interval=0.0, should_cancel=should_cancel)
    assert data["status"] == "cancelled"
