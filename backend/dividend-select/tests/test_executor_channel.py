"""执行通道开关（52 队列）测试：设置持久化、假客户端跑通 quality/valuation 队列分支、
取消、互斥调序限制、登记与重启清理、API 开关与会话分流。"""
import asyncio
import json

import pytest

from src.api.models import DividendStock
from src.services.executor_settings import ExecutorSettings, PendingRegistry
from src.services.hermes_client import HermesConfig
from src.services.quality_service import QualityService, build_stock_payload
from src.services.refresh_jobs import RefreshJobManager
from src.services.run_log import RunLog
from src.services.taskweb_queue_client import (
    SOURCE,
    TaskQueueClient,
    TaskQueueConfig,
    TaskQueueError,
    availability,
)
from src.services.valuation_service import VALUATION_INSTRUCTIONS, ValuationService

CFG = HermesConfig(base_url="http://nas:8642", api_key="secret", profile="ohyes768",
                   poll_interval=0, timeout=5, max_concurrent=2)


def stock(**updates):
    fields = dict(code="000001", name="样本", exchange="深市主板", avg_yield_3y=4.2,
                  roe=12.5, roe_avg_3y=13, roe_year=2025,
                  roe_history=[dict(year=y, value=13) for y in [2023, 2024, 2025]])
    fields.update(updates)
    return DividendStock(**fields)


def quality_output(code="000001", name="样本"):
    return json.dumps({
        "code": code, "name": name,
        "dimensions": {"business": 4, "moat": 5, "industry": 3, "management": 3, "financial": 5},
        "weighted_score": round(4 * 0.25 + 5 * 0.25 + 3 * 0.20 + 3 * 0.15 + 5 * 0.15, 2),
        "stars": 4, "boundary": None, "summary": "质量尚可", "risks": ["风险一"],
        "watch_points": [], "report_md": "# 基本面评级\n\n## 五维评分\n内容完整",
    }, ensure_ascii=False)


class FakeClient(TaskQueueClient):
    """假 task-web：enqueue 立即终态（可脚本化状态序列）。"""

    def __init__(self, results: dict[str, dict] | None = None, fail_enqueue=False):
        super().__init__(TaskQueueConfig(base_url="http://tw", token="t"))
        self.enqueued: list[dict] = []
        self.cancelled: list[str] = []
        self._results = results or {}
        self._fail = fail_enqueue

    @property
    def is_configured(self) -> bool:  # 测试恒可用
        return not self._fail

    def enqueue(self, task_id, prompt, external_id, label=""):
        self.enqueued.append({"task_id": task_id, "prompt": prompt,
                              "external_id": external_id, "label": label})
        run_id = f"tw-{len(self.enqueued)}"
        self._results.setdefault(run_id, {
            "status": "success", "output": quality_output(),
            "log_tail": "[task-web] worker52 回传：status=success",
        })
        self._by_ext = getattr(self, "_by_ext", {})
        self._by_ext[external_id] = run_id
        return run_id

    def get_run(self, run_id):
        return self._results[run_id]

    def cancel(self, run_id):
        self.cancelled.append(run_id)
        self._results[run_id] = {"status": "cancelled", "output": "", "log_tail": ""}
        return True


# ---------------------------------------------------------------- 设置与可用性

class TestExecutorSettings:
    def test_default_hermes_and_persist(self, tmp_path):
        s = ExecutorSettings(tmp_path / "analysis_executor.json")
        assert s.get() == "hermes"
        s.set("queue")
        assert ExecutorSettings(tmp_path / "analysis_executor.json").get() == "queue"
        assert s.get() == "queue"

    def test_invalid_rejected(self, tmp_path):
        s = ExecutorSettings(tmp_path / "f.json")
        with pytest.raises(ValueError):
            s.set("auto")

    def test_availability(self, monkeypatch):
        monkeypatch.delenv("TASK_WEB_QUEUE_BASE_URL", raising=False)
        monkeypatch.delenv("TASK_WEB_QUEUE_TOKEN", raising=False)
        ok, reason = availability()
        assert not ok and "BASE_URL" in reason
        monkeypatch.setenv("TASK_WEB_QUEUE_BASE_URL", "http://tw")
        ok, reason = availability()
        assert not ok and "TOKEN" in reason
        monkeypatch.setenv("TASK_WEB_QUEUE_TOKEN", "t")
        assert availability() == (True, "")


# ---------------------------------------------------------------- quality 队列分支

def _run_quality(tmp_path, executor, client):
    async def scenario():
        settings = ExecutorSettings(tmp_path / "analysis_executor.json")
        settings.set(executor)
        service = QualityService(tmp_path / "quality_scores.json",
                                 queue_client=client, executor_settings=settings)
        manager = RefreshJobManager(tmp_path / "jobs")
        stocks = {"000001": stock()}
        job = service.submit_analysis(
            ["000001"], CFG, stocks, "2026-09-30", manager,
            submit_run_fn=lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应走 Hermes")),
            poll_run_fn=lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应走 Hermes")),
            executor=executor)
        await manager.close(timeout=10)
        return service, manager.get(job["job_id"])
    return asyncio.run(scenario())


class TestQualityQueueBranch:
    def test_queue_channel_runs_and_saves(self, tmp_path):
        client = FakeClient()
        service, job = _run_quality(tmp_path, "queue", client)
        assert len(client.enqueued) == 1
        call = client.enqueued[0]
        assert call["task_id"] == "dividend-quality-rating"
        assert "basic-quality-rating" in call["prompt"]
        assert call["external_id"].startswith("quality-000001-")
        # 结果落盘 + 台账 executor=queue
        scores = json.loads((tmp_path / "quality_scores.json").read_text())
        assert scores["000001"]["stars"] == 4
        entry = RunLog(tmp_path / "quality_run_log.json").find_by_run_id(
            service.find_run_entry("x") and None or _tw_run(client))
        assert entry["executor"] == "queue"

    def test_hermes_channel_never_touches_queue(self, tmp_path):
        client = FakeClient()
        _run_quality(tmp_path, "hermes", client)
        assert client.enqueued == []

    def test_unconfigured_channel_rejected(self, tmp_path):
        async def scenario():
            settings = ExecutorSettings(tmp_path / "analysis_executor.json")
            service = QualityService(tmp_path / "quality_scores.json",
                                     queue_client=None, executor_settings=settings)
            manager = RefreshJobManager(tmp_path / "jobs")
            with pytest.raises(ValueError, match="52 队列通道未配置"):
                service.submit_analysis(["000001"], CFG, {"000001": stock()},
                                        "2026-09-30", manager,
                                        submit_run_fn=lambda *a, **k: "r",
                                        poll_run_fn=lambda *a, **k: "{}",
                                        executor="queue")
        asyncio.run(scenario())

    def test_queue_failure_marks_failed(self, tmp_path):
        client = FakeClient(results={"tw-1": {"status": "failed", "output": "",
                                              "log_tail": "52 执行失败: rate limit"}})
        service, job = _run_quality(tmp_path, "queue", client)
        assert job["failed_codes"] == ["000001"]
        entry = service.find_run_entry("tw-1")
        assert entry["state"] == "failed"
        assert "rate limit" in entry["error"]


def _tw_run(client) -> str:
    return client._by_ext[client.enqueued[0]["external_id"]]


def _item_id(service, code: str) -> str:
    return service.queue_snapshot()["per_code"][code]["item_id"]


# ---------------------------------------------------------------- 取消与在途登记

class TestQueueCancelAndPending:
    def test_running_cancel_propagates(self, tmp_path):
        """运行中取消：cancel_requested → 客户端 cancel → task-web cancelled → 条目取消。"""
        async def scenario():
            client = FakeClient(results={"tw-1": {"status": "queued", "output": "", "log_tail": ""},
                                         "tw-2": {"status": "queued", "output": "", "log_tail": ""}})
            # 首次查询返回 queued（执行中），被取消后再查询返回 cancelled
            original = client.get_run

            def slow(run_id):
                import time
                time.sleep(0.02)
                return original(run_id)
            client.get_run = slow
            settings = ExecutorSettings(tmp_path / "analysis_executor.json")
            settings.set("queue")
            service = QualityService(tmp_path / "quality_scores.json",
                                     queue_client=client, executor_settings=settings)
            manager = RefreshJobManager(tmp_path / "jobs")
            stocks = {"000001": stock()}
            job = service.submit_analysis(
                ["000001"], CFG, stocks, "2026-09-30", manager,
                submit_run_fn=lambda *a, **k: "r", poll_run_fn=lambda *a, **k: "{}",
                executor="queue")
            # 等 running 后取消
            import time
            for _ in range(50):
                snap = service.queue_snapshot()["per_code"].get("000001", {})
                if snap.get("state") in ("running", "cancelling"):
                    break
                time.sleep(0.02)
            service.cancel_item(_item_id(service, "000001"), manager)
            await manager.close(timeout=15)
            return service, client
        service, client = asyncio.run(scenario())
        assert client.cancelled, "应向 task-web 发起取消"

    def test_pending_registry_roundtrip(self, tmp_path):
        reg = PendingRegistry(tmp_path / "pending.json")
        reg.register("tw-a", {"code": "000001"})
        assert PendingRegistry(tmp_path / "pending.json").all_ids() == ["tw-a"]
        reg.unregister("tw-a")
        assert PendingRegistry(tmp_path / "pending.json").all_ids() == []


# ---------------------------------------------------------------- valuation 通道

class TestValuationQueueBranch:
    def test_instructions_folded_into_prompt(self, tmp_path):
        captured = {}

        class CaptureClient(FakeClient):
            def enqueue(self, task_id, prompt, external_id, label=""):
                captured["prompt"] = prompt
                return super().enqueue(task_id, prompt, external_id, label)

        async def scenario():
            client = CaptureClient()
            settings = ExecutorSettings(tmp_path / "analysis_executor.json")
            settings.set("queue")
            service = ValuationService(tmp_path / "valuation_reports.json",
                                       queue_client=client, executor_settings=settings)
            manager = RefreshJobManager(tmp_path / "jobs")
            stocks = {"000001": stock()}
            service.submit_valuation(
                ["000001"], CFG, stocks, "2026-09-30", manager, {},
                submit_run_fn=lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应走 Hermes")),
                poll_run_fn=lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应走 Hermes")),
                market_snapshot_fn=lambda code: None,
                executor="queue")
            await manager.close(timeout=10)
            return client
        asyncio.run(scenario())
        assert "预算纪律" in captured["prompt"]
        assert "52 通道折入正文" in captured["prompt"]

    def test_move_blocked_for_queue_items(self, tmp_path):
        async def scenario():
            client = FakeClient(results={"tw-1": {"status": "queued", "output": "", "log_tail": ""},
                                         "tw-2": {"status": "queued", "output": "", "log_tail": ""}})
            settings = ExecutorSettings(tmp_path / "analysis_executor.json")
            settings.set("queue")
            service = QualityService(tmp_path / "quality_scores.json",
                                     queue_client=client, executor_settings=settings)
            manager = RefreshJobManager(tmp_path / "jobs")
            stocks = {"000001": stock(), "000002": stock(code="000002")}
            job = service.submit_analysis(
                ["000001", "000002"], CFG, stocks, "2026-09-30", manager,
                submit_run_fn=lambda *a, **k: "r", poll_run_fn=lambda *a, **k: "{}",
                executor="queue")
            from src.services.quality_service import QueueConflict
            with pytest.raises(QueueConflict, match="不支持调序"):
                service.move_item(_item_id(service, "000002"), "front", manager)
            # 收尾：把两条 run 置终态让 job 自然结束（取消条目即可）
            for code in ("000001", "000002"):
                item_id = _item_id(service, code)
                try:
                    service.cancel_item(item_id, manager)
                except Exception:
                    pass
            client._results.update({
                rid: {"status": "cancelled", "output": "", "log_tail": ""}
                for rid in list(client._results)
            })
            await manager.close(timeout=10)
        asyncio.run(scenario())


# ---------------------------------------------------------------- API 开关

class TestExecutorAPI:
    def _client(self, monkeypatch, tmp_path):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from src.api import routes

        settings = ExecutorSettings(tmp_path / "analysis_executor.json")
        monkeypatch.setattr(routes, "_executor_settings", lambda: settings)
        app = FastAPI()
        app.include_router(routes.router)
        return TestClient(app), settings

    def test_get_default_and_put(self, monkeypatch, tmp_path):
        tc, settings = self._client(monkeypatch, tmp_path)
        got = tc.get("/analysis-executor").json()
        assert got["executor"] == "hermes"
        assert "queue_available" in got

        monkeypatch.setenv("TASK_WEB_QUEUE_BASE_URL", "http://tw")
        monkeypatch.setenv("TASK_WEB_QUEUE_TOKEN", "t")
        resp = tc.put("/analysis-executor", json={"executor": "queue"})
        assert resp.status_code == 200
        assert resp.json()["executor"] == "queue"
        assert settings.get() == "queue"

    def test_put_rejected_when_queue_unavailable(self, monkeypatch, tmp_path):
        tc, settings = self._client(monkeypatch, tmp_path)
        monkeypatch.delenv("TASK_WEB_QUEUE_BASE_URL", raising=False)
        resp = tc.put("/analysis-executor", json={"executor": "queue"})
        assert resp.status_code == 409
        assert settings.get() == "hermes"

    def test_put_invalid(self, monkeypatch, tmp_path):
        tc, _ = self._client(monkeypatch, tmp_path)
        assert tc.put("/analysis-executor", json={"executor": "auto"}).status_code == 400

    def test_default_executor_settings_path_matches_data_dir(self):
        """路由层开关落盘路径必须指向持久卷 DATA_DIR（与 main.py 同目录），防止重建容器丢失开关。"""
        from src.api import routes
        from src.utils.helpers import DATA_DIR

        settings = routes._executor_settings()
        assert settings._path.resolve() == (DATA_DIR / "analysis_executor.json").resolve()
        assert (routes.PROJECT_ROOT / "data").resolve() == DATA_DIR.resolve()

    def test_session_branch_taskweb(self, monkeypatch, tmp_path):
        """executor=queue 的台账条目 → 下载走 task-web（不碰 Hermes）。"""
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from src.api import routes

        class Cfg:
            quality_path = tmp_path / "q.json"

        service = QualityService(tmp_path / "q.json")
        service._run_log.record("000001", state="failed", run_id="tw-x",
                                executor="queue", error="boom")
        routes.set_quality_service(service)
        routes.set_valuation_service(None)
        called = {"hermes": False}

        def fake_hermes(cfg, run_id):
            called["hermes"] = True
            return "hermes markdown"
        monkeypatch.setattr(routes, "build_session_markdown", fake_hermes)
        monkeypatch.setenv("TASK_WEB_QUEUE_BASE_URL", "http://tw")
        monkeypatch.setenv("TASK_WEB_QUEUE_TOKEN", "t")

        class FakeQ(TaskQueueClient):
            def __init__(self, config=None):
                super().__init__(config or TaskQueueConfig("http://tw", "t"))
            def get_run(self, run_id):
                return {"task_id": "dividend-quality-rating", "status": "failed",
                        "output": "", "started_at": "t", "finished_at": "t",
                        "duration_ms": 1, "log_tail": "52 执行失败: rate limit"}
        monkeypatch.setattr(
            "src.services.taskweb_queue_client.TaskQueueClient", FakeQ)

        app = FastAPI()
        app.include_router(routes.router)
        tc = TestClient(app)
        resp = tc.get("/quality/runs/tw-x/session")
        assert resp.status_code == 200
        assert "52 执行记录" in resp.text
        assert called["hermes"] is False
        routes.set_quality_service(None)

    def test_session_branch_hermes_default(self, monkeypatch, tmp_path):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from src.api import routes

        service = QualityService(tmp_path / "q.json")
        service._run_log.record("000001", state="failed", run_id="hermes-1",
                                executor="hermes", error="boom")
        routes.set_quality_service(service)
        routes.set_valuation_service(None)
        monkeypatch.setattr(routes, "build_session_markdown",
                            lambda cfg, run_id: "# hermes session")
        class FakeCfg:
            is_configured = True
            @classmethod
            def from_env(cls):
                return cls()
        monkeypatch.setattr(routes, "HermesConfig", FakeCfg)
        app = FastAPI()
        app.include_router(routes.router)
        resp = TestClient(app).get("/quality/runs/hermes-1/session")
        assert resp.status_code == 200
        assert "hermes session" in resp.text
        routes.set_quality_service(None)


class TestQueueClaimedSemantics:
    """52 领取语义：派发不写 started_at，run 变 running 才写 claimed_at。"""

    def test_mark_queue_claimed(self, tmp_path):
        for svc in (
            ValuationService(tmp_path / "v.json"),
            QualityService(tmp_path / "q.json"),
        ):
            item = {"state": "running", "started_at": None, "claimed_at": None}
            svc._mark_queue_claimed(item, "queued")
            assert item["claimed_at"] is None and item["started_at"] is None
            svc._mark_queue_claimed(item, "running")
            assert item["claimed_at"] and item["started_at"] == item["claimed_at"]
            first = item["claimed_at"]
            svc._mark_queue_claimed(item, "running")
            assert item["claimed_at"] == first  # 幂等
