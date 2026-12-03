"""图片上传/读取接口测试。"""

from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src import endpoints
from src.channels import ChannelRegistry
from src.images import cleanup_old_images, find_image, valid_image_id

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 64
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"0" * 64


@pytest.fixture
def client(tmp_path):
    registry = ChannelRegistry(tmp_path / "channels.json", {})
    endpoints.set_channel_registry(registry)
    endpoints.set_storage_config(tmp_path / "posts", 15)
    endpoints.set_rss_token("secret")
    endpoints.set_rss_config({"title": "全部", "link": "https://example.com/rss"}, 200, 50)
    endpoints.set_images_config(tmp_path / "images", "https://web.example.com/rss/api/rss-relay")
    app = FastAPI()
    app.include_router(endpoints.router)
    return TestClient(app)


def test_upload_with_server_generated_id(client, tmp_path):
    resp = client.put(
        "/api/image/_",
        content=PNG_BYTES,
        headers={"Content-Type": "image/png"},
    )
    assert resp.status_code == 201
    body = resp.json()
    assert valid_image_id(body["id"])
    assert body["url"] == f"https://web.example.com/rss/api/rss-relay/image/{body['id']}"
    assert body["size"] == len(PNG_BYTES)
    # 文件确实落在按月分桶目录里
    stored = find_image(tmp_path / "images", body["id"])
    assert stored is not None
    path, media_type = stored
    assert media_type == "image/png"
    assert path.read_bytes() == PNG_BYTES


def test_upload_with_client_supplied_id_is_idempotent(client, tmp_path):
    fixed = "Z1Fjfeishu_token-01"
    for _ in range(2):
        resp = client.put(f"/api/image/{fixed}", content=JPEG_BYTES, headers={"Content-Type": "image/jpeg"})
    assert resp.status_code == 201
    assert resp.json()["id"] == fixed
    stored = find_image(tmp_path / "images", fixed)
    assert stored is not None
    # 同 id 重传覆盖，不产生第二份
    matches = list((tmp_path / "images").rglob(f"{fixed}.*"))
    assert len(matches) == 1


def test_upload_rejects_bad_content_type(client):
    resp = client.put("/api/image/_", content=b"<html/>", headers={"Content-Type": "text/html"})
    assert resp.status_code == 415


def test_upload_rejects_empty_body(client):
    resp = client.put("/api/image/_", content=b"", headers={"Content-Type": "image/png"})
    assert resp.status_code == 422


def test_upload_rejects_oversize(client):
    big = b"0" * (11 * 1024 * 1024)
    resp = client.put("/api/image/_", content=big, headers={"Content-Type": "image/png"})
    assert resp.status_code == 413


def test_upload_rejects_path_traversal_id(client):
    # 含 / 的 id 被 Starlette 路由直接拒（404），其余非法字符走 422
    for bad, expect in [
        ("../escape", (404, 422)),
        ("a/b", (404, 422)),
        ("a\\b", (404, 422)),
        ("..dots", (422,)),
        (".hidden", (422,)),
        ("-lead", (422,)),
    ]:
        resp = client.put(f"/api/image/{bad}", content=PNG_BYTES, headers={"Content-Type": "image/png"})
        assert resp.status_code in expect, bad


def test_get_image_roundtrip(client):
    up = client.put("/api/image/_", content=PNG_BYTES, headers={"Content-Type": "image/png"}).json()
    resp = client.get(f"/api/image/{up['id']}")
    assert resp.status_code == 200
    assert resp.content == PNG_BYTES
    assert resp.headers["content-type"] == "image/png"
    assert "max-age=86400" in resp.headers["cache-control"]


def test_get_image_not_found_and_invalid_id(client):
    assert client.get("/api/image/20990101-000000-abcdef").status_code == 404
    assert client.get("/api/image/../etc").status_code in (404, 422)
    assert client.get("/api/image/x%2Fy").status_code == 404


def test_cleanup_old_images(tmp_path):
    import os
    from datetime import datetime, timedelta, timezone

    images_dir = tmp_path / "images"
    old_dir = images_dir / "202601"
    old_dir.mkdir(parents=True)
    old_file = old_dir / "20260101-000000-aaaaaa.png"
    old_file.write_bytes(PNG_BYTES)
    # mtime 拨回 16 天前
    past = (datetime.now(timezone.utc) - timedelta(days=16)).timestamp()
    os.utime(old_file, (past, past))

    fresh_dir = images_dir / "209901"
    fresh_dir.mkdir()
    fresh_file = fresh_dir / "20990101-000000-bbbbbb.png"
    fresh_file.write_bytes(PNG_BYTES)

    deleted = cleanup_old_images(images_dir, retention_days=15)
    assert deleted == 1
    assert not old_file.exists()
    assert not old_dir.exists()  # 空月份目录顺手删除
    assert fresh_file.exists()


def test_jpg_content_type_normalizes_to_jpeg(client, tmp_path):
    resp = client.put("/api/image/_", content=JPEG_BYTES, headers={"Content-Type": "image/jpg; charset=binary"})
    assert resp.status_code == 201
    body = resp.json()
    assert body["content_type"] == "image/jpeg"
    stored = find_image(tmp_path / "images", body["id"])
    assert stored is not None
    assert stored[1] == "image/jpeg"
