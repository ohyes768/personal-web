from datetime import datetime, timedelta
from xml.etree import ElementTree

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src import endpoints
from src.channels import ChannelRegistry
from src.store import EAST8, find_post, write_post


@pytest.fixture
def client(tmp_path):
    registry = ChannelRegistry(tmp_path / "channels.json", {})
    endpoints.set_channel_registry(registry)
    endpoints.set_storage_config(tmp_path / "posts", 15)
    endpoints.set_rss_token("secret")
    endpoints.set_rss_config({"title": "全部", "link": "https://example.com/rss", "self_url": "https://example.com/rss/api/rss-relay/rss.xml"}, 200, 50)
    app = FastAPI()
    app.include_router(endpoints.router)
    return TestClient(app)


def test_create_post_returns_detail_url(client, tmp_path):
    response = client.post("/api/post", json={"title": "标题", "content": "正文", "source": "openclaw"})
    assert response.status_code == 201
    body = response.json()
    post_id = body["id"]
    assert body["detail_url"] == f"https://example.com/rss/view/{post_id}"
    # 已存在的文件可通过单篇接口读回
    assert client.get(f"/api/post/{post_id}").status_code == 200


def test_get_post_detail_matches_list_item(client, tmp_path):
    write_post(tmp_path / "posts", "detail-1", "标题", "正文 markdown", url="https://example.com/a", source="openclaw", channel="unclassified")
    single = client.get("/api/post/detail-1")
    assert single.status_code == 200
    listed = client.get("/api/posts?limit=1").json()["posts"][0]
    assert single.json() == listed


def test_get_post_not_found_and_expired(client, tmp_path):
    assert client.get("/api/post/missing-id").status_code == 404
    expired = datetime.now(EAST8) - timedelta(days=16)
    write_post(tmp_path / "posts", "expired", "旧文", "正文", created_at=expired)
    assert client.get("/api/post/expired").status_code == 404


def test_get_post_rejects_invalid_id(client, tmp_path):
    # 路径穿越 / 超长 id：store 层直接拒绝，API 层转 404
    posts_dir = tmp_path / "posts"
    posts_dir.mkdir()
    assert find_post(posts_dir, "../escape") is None
    assert find_post(posts_dir, "a\\b") is None
    assert find_post(posts_dir, "x" * 201) is None
    assert client.get(f"/api/post/{'x' * 201}").status_code == 404


def test_find_post_parses_existing_file(tmp_path):
    write_post(tmp_path / "posts", "found", "标题", "正文", source="openclaw")
    post = find_post(tmp_path / "posts", "found")
    assert post is not None
    assert post["title"] == "标题"
    assert post["content"] == "正文"


@pytest.mark.parametrize("report_channel", [
    "caibao", "dshplugin", "hkipo", "macro", "wealth", "workreport", "xianyu", "xinwen",
])
def test_report_rss_links_use_stable_report_details(client, report_channel):
    assert client.post("/api/channels", json={"id": report_channel, "title": "报告频道"}).status_code == 201
    source_url = "https://example.com/prospectus.pdf"
    expected = {}
    for title, url, channel in (
        ("分析", source_url, report_channel),
        ("回测", source_url, report_channel),
        ("无资料链接", "", report_channel),
        ("其他频道", source_url, "unclassified"),
    ):
        response = client.post("/api/post", json={
            "title": title, "content": "正文", "url": url, "channel": channel,
        })
        assert response.status_code == 201
        post = response.json()
        expected[post["id"]] = post["detail_url"] if channel == report_channel else source_url
        assert client.get(f"/api/post/{post['id']}").json()["url"] == (url or "")

    for params, wanted in (
        ({}, expected),
        ({"channel": report_channel}, {key: value for key, value in expected.items() if value != source_url}),
    ):
        feed = client.get("/api/rss.xml", params={"token": "secret", **params})
        assert feed.status_code == 200
        items = ElementTree.fromstring(feed.content).findall("./channel/item")
        assert len(items) == len(wanted)
        assert {item.findtext("guid"): item.findtext("link") for item in items} == wanted
