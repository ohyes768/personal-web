"""服务间通用入队（dividend 通道开关）：入队/claim/结果/取消。

覆盖 2026-12-09 的逐条 prompt 能力：外部任务与登记任务互不干扰、
外部回传不触发 deliver、(source, external_id) 互斥、token 门禁。
"""
import json

import pytest


TASKS_YAML = """tasks:
  - id: dividend-quality-rating
    name: 股票基本面评级（dividend 投递）
    group: ai
    engine: docker
    image: hermes-trigger:latest
    command: python hermes_trigger.py
    timeout: 1800
  - id: natgeo-like
    name: 有推送的登记任务
    group: ai
    engine: docker
    image: hermes-trigger:latest
    command: python hermes_trigger.py
    prompt: 登记任务固定 prompt
    deliver:
      kind: dingtalk
      channel: test
    timeout: 600
"""


@pytest.fixture()
def svc_client(env, monkeypatch):
    """登记演示任务 + 配置入队 token 的 TestClient。"""
    from fastapi.testclient import TestClient

    from src import registry
    from src.main import app, scheduler

    env["tasks_yaml"].write_text(TASKS_YAML, encoding="utf-8")
    registry.sync_registry()
    monkeypatch.setenv("TASK_WEB_ENQUEUE_TOKEN", "svc-token")
    monkeypatch.setenv("TASK_WEB_WORKER_TOKEN", "worker-token")
    return TestClient(app, raise_server_exceptions=False)


AUTH = {"Authorization": "Bearer svc-token"}


def _enqueue(client, **over):
    body = {
        "task_id": "dividend-quality-rating",
        "prompt": "请使用 basic-quality-rating skill 评估 600900",
        "source": "dividend",
        "external_id": "q-1",
        "label": "600900 长江电力·评级",
    }
    body.update(over)
    return client.post("/api/queue/enqueue", json=body, headers=AUTH)


def test_enqueue_requires_token(svc_client, monkeypatch):
    body = {"task_id": "dividend-quality-rating", "prompt": "p",
            "source": "dividend", "external_id": "t0"}
    # token 未配置 → 503 关闭（env 在请求时读取，删掉即生效）
    monkeypatch.delenv("TASK_WEB_ENQUEUE_TOKEN", raising=False)
    assert svc_client.post("/api/queue/enqueue", json=body).status_code == 503
    # token 配置了但不对 → 401
    monkeypatch.setenv("TASK_WEB_ENQUEUE_TOKEN", "svc-token")
    assert svc_client.post(
        "/api/queue/enqueue", json=body, headers={"Authorization": "Bearer nope"}
    ).status_code == 401


def test_enqueue_and_claim_returns_per_run_prompt(svc_client):
    resp = _enqueue(svc_client)
    assert resp.status_code == 202
    run_id = resp.json()["run_id"]

    # 52 claim：拿到逐条 prompt，而不是登记任务（壳任务无 prompt）
    from src import queue
    claimed = queue.claim()
    assert claimed["run_id"] == run_id
    assert claimed["prompt"].startswith("请使用 basic-quality-rating")
    assert claimed["source"] == "dividend"
    assert claimed["external_id"] == "q-1"
    assert claimed["label"] == "600900 长江电力·评级"


def test_enqueue_validation(svc_client):
    assert _enqueue(svc_client, source="bad source!").status_code == 400
    assert _enqueue(svc_client, external_id="").status_code == 400
    assert _enqueue(svc_client, prompt="  ").status_code == 400
    assert _enqueue(svc_client, task_id="no-such").status_code == 400


def test_external_id_mutex(svc_client):
    assert _enqueue(svc_client, external_id="q-1").status_code == 202
    assert _enqueue(svc_client, external_id="q-1").status_code == 409
    # 不同 external_id 不互斥；不同 source 同 id 也不互斥
    assert _enqueue(svc_client, external_id="q-2").status_code == 202
    assert _enqueue(svc_client, source="other", external_id="q-1").status_code == 202


def test_external_complete_skips_deliver(svc_client):
    """natgeo-like（带 deliver）走登记任务回传仍会推送吗——本题只验证外部任务
    不触发 deliver：外部回传后 runs.delivery_status 保持空。"""
    run_id = _enqueue(svc_client, external_id="x1").json()["run_id"]
    from src import queue
    queue.claim()
    queue.complete(run_id, "评分 JSON", artifacts=[], success=True,
                   usage={"input": 1})
    from src import db
    run = db.get_run(run_id)
    assert run["status"] == "success"
    assert run["output"] == "评分 JSON"
    assert not run.get("delivery_status")


def test_status_and_cancel(svc_client):
    run_id = _enqueue(svc_client, external_id="c1").json()["run_id"]

    # 未领取即可取消
    resp = svc_client.post(f"/api/queue/runs/{run_id}/cancel",
                           json={"source": "dividend"}, headers=AUTH)
    assert resp.status_code == 200
    assert resp.json()["status"] == "cancelled"

    from src import db
    assert db.get_run(run_id)["status"] == "cancelled"

    # 终态后再查：仍可查结果
    st = svc_client.get(f"/api/queue/runs/{run_id}?source=dividend",
                        headers=AUTH)
    assert st.status_code == 200
    assert st.json()["status"] == "cancelled"
    assert "外部任务取消" in st.json()["log_tail"]

    # 他人 source 查不到、取消不了
    assert svc_client.get(f"/api/queue/runs/{run_id}?source=other",
                          headers=AUTH).status_code == 404


def test_running_cancel_blocks_result_writeback(svc_client):
    run_id = _enqueue(svc_client, external_id="r1").json()["run_id"]
    from src import queue
    queue.claim()  # → running
    resp = svc_client.post(f"/api/queue/runs/{run_id}/cancel",
                           json={"source": "dividend"}, headers=AUTH)
    assert resp.status_code == 200

    # 52 之后回传：run 已 cancelled → worker API 409 拒绝，孤儿结果不落库
    result = svc_client.post("/api/worker/result", headers={
        "Authorization": "Bearer worker-token"}, json={
        "run_id": run_id, "final_response": "迟到的结果",
        "artifacts": [], "success": True})
    assert result.status_code == 409

    from src import db
    run = db.get_run(run_id)
    assert run["status"] == "cancelled"
    assert run["output"] is None


def test_registry_task_unaffected(svc_client):
    """登记任务（natgeo-like）转投链路不受外部任务影响：fallback 入队仍按
    「同 task_id 一条」互斥，claim 拿到登记 prompt。"""
    from src import db, queue
    task = db.get_task("natgeo-like")
    from src import executor  # noqa: F401

    # 直接造一条 fallback：模拟 hermes 失败转投
    conn = db.get_conn()
    hermes_run = f"natgeo-like-{db.now_str()}-000"
    db.insert_run({
        "run_id": hermes_run, "task_id": "natgeo-like",
        "scheduled_at": db.now_str(), "started_at": None, "finished_at": None,
        "duration_ms": None, "trigger": "manual", "status": "failed",
        "exit_code": 1, "log_path": "", "missed_schedule_at": None,
    })
    new_id = queue.enqueue_fallback(hermes_run, task, "HTTP 429 rate limit")
    assert new_id is not None
    claimed = queue.claim()
    assert claimed["task_id"] == "natgeo-like"
    assert claimed["prompt"] == "登记任务固定 prompt"
    assert claimed["source"] is None
