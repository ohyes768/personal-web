"""资源指标聚合口径。

两件事：
1. CPU 用中位数而不是均值——采样串行、窗口内只有 6~7 个点，Docker 侧
   偶发的离群样本（线上实测见过 90%）用均值会被单点放大几十倍。
2. 服务级汇总：内存取各容器之和，占用率取最紧张的那个容器。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
import pytest

from src.db import Store
from src.main import build_app
from src.registry import Registry

ORIGIN = {"Origin": "http://localhost:3012"}
MB = 1024 * 1024


@pytest.fixture()
def client(settings) -> TestClient:
    app = build_app(settings)
    with TestClient(app) as test_client:
        yield test_client


def _row(
    key: str,
    *,
    cpu: float | None,
    mem: int | None,
    limit: int | None,
    minutes_ago: int = 1,
) -> dict[str, object]:
    moment = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return {
        "source_key": key,
        "sampled_at": moment.isoformat(timespec="seconds"),
        "cpu_percent": cpu,
        "mem_usage_bytes": mem,
        "mem_limit_bytes": limit,
    }


def test_cpu_median_ignores_single_outlier(store: Store) -> None:
    """一个 90% 的脏样本不能把 0.2% 的 CPU 算成 15%。"""
    key = "nas:compose:app:server:1"
    store.insert_container_metrics(
        [
            _row(key, cpu=0.1, mem=None, limit=None, minutes_ago=5),
            _row(key, cpu=0.2, mem=None, limit=None, minutes_ago=4),
            _row(key, cpu=90.24, mem=None, limit=None, minutes_ago=3),
            _row(key, cpu=0.4, mem=None, limit=None, minutes_ago=2),
            _row(key, cpu=0.3, mem=None, limit=None, minutes_ago=1),
        ]
    )
    entry = store.latest_container_metrics(window_minutes=15)[key]
    # 剔掉离群点后的中位数（脏点被剔除，样本数同步减少）
    assert entry["cpu_median_percent"] == 0.25
    assert entry["cpu_sample_count"] == 4
    assert entry["sample_count"] == 5


def test_cpu_median_keeps_real_high_load(store: Store) -> None:
    """真高负载（中位数就很高）不能被当离群点剔掉。"""
    key = "nas:compose:app:busy:1"
    store.insert_container_metrics(
        [
            _row(key, cpu=50.0, mem=None, limit=None, minutes_ago=3),
            _row(key, cpu=52.0, mem=None, limit=None, minutes_ago=2),
            _row(key, cpu=55.0, mem=None, limit=None, minutes_ago=1),
        ]
    )
    entry = store.latest_container_metrics(window_minutes=15)[key]
    assert entry["cpu_median_percent"] == 52.0
    assert entry["cpu_sample_count"] == 3


def test_memory_percent_is_relative_to_container_limit(store: Store) -> None:
    key = "nas:compose:app:mem:1"
    store.insert_container_metrics(
        [_row(key, cpu=None, mem=800 * MB, limit=1024 * MB, minutes_ago=1)]
    )
    entry = store.latest_container_metrics(window_minutes=15)[key]
    assert entry["mem_p95_bytes"] == 800 * MB
    assert entry["mem_p95_percent"] == 78.1
    assert entry["mem_limit_bytes"] == 1024 * MB


def test_service_metrics_summary_aggregates_components(
    client: TestClient, registry: Registry, store: Store
) -> None:
    """服务级：内存求和、占用率取最紧张的容器、CPU 求和。"""
    created = client.post("/api/services", json={"name": "占用测试"}, headers=ORIGIN)
    assert created.status_code == 201
    service_id = created.json()["id"]
    with store.transaction() as conn:
        registry.bind_component(conn, service_id, "nas:compose:app:web:1")
        registry.bind_component(conn, service_id, "nas:compose:app:worker:1")
    store.insert_container_metrics(
        [
            _row(
                "nas:compose:app:web:1",
                cpu=1.0,
                mem=100 * MB,
                limit=200 * MB,
                minutes_ago=1,
            ),
            _row(
                "nas:compose:app:worker:1",
                cpu=2.0,
                mem=300 * MB,
                limit=400 * MB,
                minutes_ago=1,
            ),
        ]
    )
    items = client.get("/api/services").json()["items"]
    summary = next(item for item in items if item["id"] == service_id)["metrics_summary"]
    assert summary["mem_p95_bytes"] == 400 * MB
    assert summary["mem_p95_percent"] == 75.0
    assert summary["mem_limit_bytes"] == 400 * MB
    assert summary["cpu_median_percent"] == 3.0
    assert summary["sample_count"] == 2
    assert summary["last_sampled_at"] is not None


def test_service_without_components_has_no_metrics(client: TestClient) -> None:
    client.post("/api/services", json={"name": "无组件"}, headers=ORIGIN)
    items = client.get("/api/services").json()["items"]
    summary = next(item for item in items if item["name"] == "无组件")["metrics_summary"]
    assert summary["mem_p95_bytes"] is None
    assert summary["cpu_median_percent"] is None
