"""验收用 API 测试：health / 任务列表 / 调度修改 / 手动执行 / runs / 日志。"""
from __future__ import annotations

import time

from src import db


def test_health(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"


def test_tasks_registered(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    r = client.get("/api/tasks")
    body = r.json()
    assert body["total"] == 3
    ids = {t["id"] for t in body["tasks"]}
    assert ids == {"demo-success", "demo-failure", "demo-ai"}
    # 导入默认禁用
    assert all(t["enabled"] is False for t in body["tasks"])


def test_update_schedule_validates_cron(client):
    r = client.put("/api/tasks/demo-success/schedule",
                   json={"cron": "not-a-cron"})
    assert r.status_code == 400
    r = client.put("/api/tasks/demo-success/schedule",
                   json={"cron": "*/5 * * * *", "enabled": True})
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is True
    assert body["cron"] == "*/5 * * * *"


def test_manual_run_requires_password(client):
    r = client.post("/api/tasks/demo-success/run", json={"password": "wrong"})
    assert r.status_code == 401
    r = client.post("/api/tasks/demo-success/run", json={"password": "test-pass"})
    assert r.status_code == 200
    run_id = r.json()["run_id"]
    # 等执行线程结束
    for _ in range(50):
        run = db.get_run(run_id)
        if run["status"] not in ("waiting", "running"):
            break
        time.sleep(0.1)
    assert run["status"] == "success"
    assert run["exit_code"] == 0
    assert run["trigger"] == "manual"


def test_failure_run_records_exit_code(client):
    r = client.post("/api/tasks/demo-failure/run", json={"password": "test-pass"})
    run_id = r.json()["run_id"]
    for _ in range(50):
        run = db.get_run(run_id)
        if run["status"] not in ("waiting", "running"):
            break
        time.sleep(0.1)
    assert run["status"] == "failed"
    assert run["exit_code"] == 3


def test_mutex_skip(client):
    """第二个并发触发应记 skipped 而不是并发执行。"""
    from src import executor

    task = db.get_task("demo-success")
    task["command"] = "sleep 2" if _is_posix() else "ping -n 2 127.0.0.1"
    db.upsert_task({**task})
    run1 = executor.start_run(task, trigger="manual")
    run2 = executor.start_run(task, trigger="scheduled", scheduled_at=db.now_str())
    assert db.get_run(run2)["status"] == "skipped"
    assert db.get_run(run1)["status"] in ("waiting", "running", "success")


def test_run_logs_endpoint(client):
    r = client.post("/api/tasks/demo-success/run", json={"password": "test-pass"})
    run_id = r.json()["run_id"]
    for _ in range(50):
        if db.get_run(run_id)["status"] not in ("waiting", "running"):
            break
        time.sleep(0.1)
    r = client.get(f"/api/runs/{run_id}/logs")
    assert r.status_code == 200
    body = r.json()
    assert "ok" in body["stdout"]


def test_runs_filter(client):
    r = client.get("/api/runs", params={"status": "success"})
    assert r.status_code == 200
    assert all(x["status"] == "success" for x in r.json()["runs"])


def test_restart_recovery_marks_interrupted(env):
    from src import db as dbm

    run_id = dbm.new_run_id("demo-success")
    dbm.insert_run({
        "run_id": run_id, "task_id": "demo-success", "scheduled_at": None,
        "started_at": dbm.now_str(), "finished_at": None, "duration_ms": None,
        "trigger": "manual", "status": "running", "exit_code": None,
        "log_path": None, "missed_schedule_at": None,
    })
    from src.scheduler import TaskScheduler

    s = TaskScheduler(timezone="Asia/Shanghai")
    recovered = s.__class__ and _recover(s)
    assert recovered >= 1
    assert dbm.get_run(run_id)["status"] == "interrupted"


def _recover(scheduler) -> int:
    from src import db as dbm

    return dbm.mark_running_as_interrupted()


def _is_posix() -> bool:
    import os

    return os.name == "posix"


def test_manual_run_worker52_channel(client):
    # hermes 仍是默认通道
    r = client.post("/api/tasks/demo-success/run",
                    json={"password": "test-pass", "channel": "hermes"})
    assert r.status_code == 200
    run_id = r.json()["run_id"]
    assert db.get_run(run_id)["trigger"] == "manual"

    # 脚本任务不允许投 52 队列（52 是 hermes 的降级算力，只有 AI 任务用）
    r = client.post("/api/tasks/demo-success/run",
                    json={"password": "test-pass", "channel": "worker52"})
    assert r.status_code == 400

    # AI 任务 worker52 通道：直接入队，不跑 hermes
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "test-pass", "channel": "worker52"})
    assert r.status_code == 200
    queued_id = r.json()["run_id"]
    run = db.get_run(queued_id)
    assert run["trigger"] == "worker52"
    assert run["status"] == "queued"
    # 队列表里有对应行，可被 52 claim
    assert db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE run_id=?", (queued_id,)
    ).fetchone()

    # 同任务重复投递被拒（409）
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "test-pass", "channel": "worker52"})
    assert r.status_code == 409

    # 未知通道 400
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "test-pass", "channel": "nope"})
    assert r.status_code == 400

    # worker52 通道密码校验同样生效
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "wrong", "channel": "worker52"})
    assert r.status_code == 401


def test_worker_queue_requeue_allows_terminal_states(client):
    from src import queue as wq
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "test-pass", "channel": "worker52"})
    run_id = r.json()["run_id"]
    # 模拟 worker 领取后被回收成 interrupted
    wq.claim()
    db.update_run(run_id, status="interrupted", finished_at=db.now_str())
    # 终态可以重投（重投按钮的核心场景）
    assert wq.requeue(run_id) is True
    assert db.get_run(run_id)["status"] == "queued"
    # success 不允许重投
    db.update_run(run_id, status="success")
    assert wq.requeue(run_id) is False


def test_worker_queue_abandon_interrupted(client):
    """重启恢复遗留的 interrupted 队列行：放弃按钮应生效（清队列行，run 保持终态）。"""
    from src import queue as wq
    r = client.post("/api/tasks/demo-ai/run",
                    json={"password": "test-pass", "channel": "worker52"})
    run_id = r.json()["run_id"]
    wq.claim()
    # 模拟重启恢复：run 标 interrupted 但队列行残留
    db.update_run(run_id, status="interrupted", finished_at=db.now_str())
    assert wq.abandon(run_id, "（页面手动放弃）") is True
    assert db.get_run(run_id)["status"] == "interrupted"
    assert db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE run_id=?", (run_id,)).fetchone() is None
    # 队列行已清后再次放弃 → False
    assert wq.abandon(run_id) is False
