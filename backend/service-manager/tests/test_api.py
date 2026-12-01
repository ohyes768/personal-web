"""API 集成测试（A1 / A13 / A14 的契约面）。"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from src.main import build_app
from tests.conftest import FakeReader, container_payload

ORIGIN = {"Origin": "http://localhost:3012"}


@pytest.fixture()
def client(settings):
    app = build_app(settings)
    with TestClient(app) as test_client:
        yield test_client


def test_health_is_public(client: TestClient) -> None:
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}







def test_write_requires_origin_header(client: TestClient) -> None:
    response = client.post("/api/services", json={"name": "x"})
    assert response.status_code == 401
    assert "Origin" in response.json()["message"]


def test_write_accepts_same_origin_host(client: TestClient) -> None:
    """直连 IP/其他端口访问时，Origin==Host 也通过（不依赖 public_origin 写死）。"""
    response = client.post(
        "/api/services",
        json={"name": "same-origin"},
        headers={"Origin": "http://testserver", "Host": "testserver"},
    )
    assert response.status_code == 201


def test_write_rejects_foreign_origin(client: TestClient) -> None:
    response = client.post(
        "/api/services", json={"name": "x"}, headers={"Origin": "https://evil.example"}
    )
    assert response.status_code == 401


def test_create_and_read_service(client: TestClient) -> None:
    created = client.post(
        "/api/services", json={"name": "股息率", "tags": ["public"]}, headers=ORIGIN
    )
    assert created.status_code == 201
    body = created.json()
    assert body["revision"] == 1
    listed = client.get("/api/services").json()
    assert listed["total"] == 1
    assert listed["items"][0]["status"]["runtime"] == "unknown"
    detail = client.get(f"/api/services/{body['id']}")
    assert detail.status_code == 200


def test_patch_conflict_returns_409(client: TestClient) -> None:
    created = client.post("/api/services", json={"name": "a"}, headers=ORIGIN).json()
    first = client.patch(
        f"/api/services/{created['id']}", json={"name": "b", "revision": 1}, headers=ORIGIN
    )
    assert first.status_code == 200
    second = client.patch(
        f"/api/services/{created['id']}", json={"name": "c", "revision": 1}, headers=ORIGIN
    )
    assert second.status_code == 409
    assert second.json()["code"] == "revision_conflict"


def test_validation_error_shape(client: TestClient) -> None:
    response = client.post("/api/services", json={}, headers=ORIGIN)
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "invalid_request"
    assert "name" in body["field_errors"]


def test_delete_service_removes_ledger(client: TestClient) -> None:
    created = client.post("/api/services", json={"name": "a"}, headers=ORIGIN).json()
    assert client.delete(f"/api/services/{created['id']}", headers=ORIGIN).status_code == 200
    assert client.get(f"/api/services/{created['id']}").status_code == 404


def test_docker_unavailable_does_not_block_ledger(client: TestClient) -> None:
    summary = client.get("/api/summary").json()
    assert summary["docker_available"] is False
    created = client.post("/api/services", json={"name": "offline"}, headers=ORIGIN)
    assert created.status_code == 201


def test_endpoint_crud(client: TestClient) -> None:
    service = client.post("/api/services", json={"name": "a"}, headers=ORIGIN).json()
    endpoint = client.post(
        f"/api/services/{service['id']}/endpoints",
        json={"url": "https://web.duomi77.cn:9443/dividend", "label": "web"},
        headers=ORIGIN,
    )
    assert endpoint.status_code == 201
    body = endpoint.json()
    assert body["kind"] == "external"
    deleted = client.delete(
        f"/api/services/{service['id']}/endpoints/{body['id']}", headers=ORIGIN
    )
    assert deleted.status_code == 200


def test_resources_ports_scope_note(client: TestClient) -> None:
    payload = client.get("/api/resources/ports").json()
    assert payload["items"] == []
    assert "不能据此证明端口空闲" in payload["scope_note"]


def test_services_list_exposes_projects(client: TestClient) -> None:
    """列表要带 compose 项目，前端据此分「自己开发的 / 其他」tab。"""
    created = client.post("/api/services", json={"name": "股息率"}, headers=ORIGIN).json()
    items = client.get("/api/services").json()["items"]
    item = next(entry for entry in items if entry["id"] == created["id"])
    # 没关联组件 → 没有 compose 项目
    assert item["projects"] == []


def test_summary_reports_container_counts(settings, monkeypatch) -> None:
    """发现容器 / 已关联 / 未入账：三个数要能对上账。

    - 发现：上次扫描观测到的容器总数
    - 已关联：绑到业务服务的组件数
    - 未入账：发现了但没绑到任何服务；其中被标记忽略的是有意不入账
    """
    reader = FakeReader(
        [
            container_payload(service="a", container_id="a" * 64),
            container_payload(service="b", container_id="b" * 64),
            container_payload(service="c", container_id="c" * 64),
        ]
    )
    monkeypatch.setattr("src.main.DockerClient", lambda *args, **kwargs: reader)
    app = build_app(settings.model_copy(update={"docker_host": "tcp://fake:2375"}))
    with TestClient(app) as client:
        client.app.state.discovery.run_scan()
        imported = client.post(
            "/api/discovery/import",
            json={
                "components": [
                    {"source_key": "nas:compose:personal-web:a:1", "required": True}
                ],
                "name": "已关联服务",
            },
            headers=ORIGIN,
        )
        assert imported.status_code == 200
        decided = client.patch(
            "/api/discovery/decisions",
            json={"source_keys": ["nas:compose:personal-web:c:1"], "ignored": True},
            headers=ORIGIN,
        )
        assert decided.status_code == 200

        summary = client.get("/api/summary").json()
        assert summary["docker_components"] == 3
        assert summary["docker_running"] == 3
        assert summary["docker_missing"] == 0
        assert summary["components"] == 1
        # 3 - 1 绑定 = 2 未入账，其中 1 个已标记忽略
        assert summary["unregistered_components"] == 2
        assert summary["ignored_components"] == 1


def test_delete_discovery_candidate_removes_row(settings) -> None:
    """DELETE /api/discovery/candidates 能删掉已消失且未绑定的观测行。"""

    reader = FakeReader(
        [
            container_payload(service="keep", container_id="a" * 64),
            container_payload(service="gone", container_id="b" * 64),
        ]
    )
    app = build_app(settings)
    app.state.discovery.reader = reader
    with TestClient(app) as local:
        svc = app.state.discovery
        svc.run_scan()
        reader.payloads = [container_payload(service="keep", container_id="a" * 64)]
        svc.run_scan()
        gone_key = "nas:compose:personal-web:gone:1"
        assert gone_key in svc.components()

        response = local.request(
            "DELETE",
            "/api/discovery/candidates",
            json={"source_keys": [gone_key]},
            headers=ORIGIN,
        )
        assert response.status_code == 200
        assert response.json()["deleted"] == 1
        assert gone_key not in svc.components()


def test_delete_discovery_candidate_rejects_running(settings) -> None:

    app = build_app(settings)
    app.state.discovery.reader = FakeReader([container_payload(service="live", container_id="a" * 64)])
    with TestClient(app) as local:
        svc = app.state.discovery
        svc.run_scan()
        key = "nas:compose:personal-web:live:1"
        response = local.request(
            "DELETE",
            "/api/discovery/candidates",
            json={"source_keys": [key]},
            headers=ORIGIN,
        )
        assert response.status_code == 409
        assert response.json()["code"] == "candidate_not_missing"
