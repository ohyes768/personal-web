import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.downloader import AlbumOfflineError, DownloadReport, SkipReason
from src.link_import import LinkImportError
from src.main import create_app


ALBUMS = [{
    "platform": "蜻蜓FM", "album_id": "1", "title": "摇篮曲",
    "url": "https://example.invalid/album/1", "age_evidence": "蜻蜓FM年龄筛选",
    "age_confidence": "高", "sale_type": 0,
}]


class FakeDownloader:
    def __init__(self, report: DownloadReport | None = None):
        self.calls: list[tuple[str, str, str]] = []
        self.report = report or DownloadReport(downloaded=2)

    def download_album(self, platform, album_id, title, on_progress=None, should_cancel=None):
        self.calls.append((platform, album_id, title))
        if on_progress:
            on_progress(self.report.downloaded, self.report.downloaded + self.report.skipped)
        return self.report

    def album_size_bytes(self, platform, title):
        return 1024


def test_refresh_collects_latest_albums_and_persists_them(tmp_path: Path):
    app = create_app(
        data_dir=tmp_path / "data",
        music_dir=tmp_path / "music",
        collector=lambda: [{**ALBUMS[0], "track_count": 148}],
    )
    with TestClient(app) as client:
        refresh = client.post("/api/refresh")
        assert refresh.status_code == 200
        assert refresh.json()["count"] == 1
        listing = client.get("/api/albums").json()
        assert listing["albums"][0]["title"] == "摇篮曲"
        assert listing["albums"][0]["sale_type"] == 0
        assert listing["albums"][0]["track_count"] == 148  # 下载前就能看到曲目成本


def test_finished_download_persists_size_bytes(tmp_path: Path):
    """下载完成把专辑占用落库，前端据此显示多少 MB。"""
    downloader = FakeDownloader(DownloadReport(downloaded=2, size_bytes=2048))
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        client.post(f"/api/albums/{album_pk}/download")
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] != "done" and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["size_bytes"] == 2048


def test_legacy_done_job_backfills_size_from_disk_once(tmp_path: Path):
    """旧版本下载完的任务没有 size：列表时扫目录补算一次并持久化，不重复扫。"""
    downloader = FakeDownloader()
    downloader.album_size_bytes = lambda platform, title: 4096
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    catalog = app.state.catalog
    catalog.refresh(ALBUMS)
    catalog.queue(1)
    deadline = time.monotonic() + 10
    while True:
        with catalog.db() as con:
            row = con.execute('select status from jobs').fetchone()
        if row["status"] == "done" or time.monotonic() > deadline:
            break
        time.sleep(0.05)
    with catalog.db() as con:  # 抹掉 size，模拟旧数据
        con.execute('update jobs set size_bytes=null')
    with TestClient(app) as client:
        assert client.get("/api/albums").json()["albums"][0]["size_bytes"] == 4096
    with catalog.db() as con:
        assert con.execute('select size_bytes from jobs').fetchone()[0] == 4096


def test_paid_album_keeps_its_sale_type(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music")
    paid = [{**ALBUMS[0], "album_id": "2", "title": "会员儿歌", "sale_type": 1}]
    app.state.catalog.refresh(paid)
    with TestClient(app) as client:
        albums = {a["title"]: a for a in client.get("/api/albums").json()["albums"]}
        assert albums["会员儿歌"]["sale_type"] == 1


def test_refresh_retires_albums_dropped_from_latest_catalog(tmp_path: Path):
    """本期榜单没有的历史专辑（含旧付费）连同下载记录清出目录，名额始终留给本期免费内容。"""
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music")
    catalog = app.state.catalog
    catalog.refresh([ALBUMS[0], {**ALBUMS[0], "album_id": "2", "title": "旧付费儿歌", "sale_type": 1}])
    catalog.queue(2)  # 排一张旧付费专辑，留下 skipped_paid 记录（不起下载线程）
    catalog.refresh([ALBUMS[0]])
    with TestClient(app) as client:
        titles = [a["title"] for a in client.get("/api/albums").json()["albums"]]
    assert titles == ["摇篮曲"]
    with catalog.db() as con:
        assert con.execute('select count(*) from jobs').fetchone()[0] == 0


def test_legacy_database_gains_sale_type_column(tmp_path: Path):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True)
    with sqlite3.connect(data_dir / "kids_catalog.sqlite3") as con:
        con.executescript('''create table albums (
          id integer primary key, platform text not null, album_id text not null,
          title text not null, url text not null, age_evidence text not null,
          age_confidence text not null, last_seen text not null,
          unique(platform, album_id));''')
    app = create_app(data_dir=data_dir, music_dir=tmp_path / "music")
    app.state.catalog.refresh(ALBUMS)  # 迁移后写入不再依赖缺省列
    with TestClient(app) as client:
        assert client.get("/api/albums").json()["albums"][0]["sale_type"] == 0


def test_paid_album_download_is_skipped_whole_album(tmp_path: Path):
    """策略 A：付费专辑整张跳过，不启动任何下载。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh([{**ALBUMS[0], "album_id": "2", "title": "会员儿歌", "sale_type": 1}])
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        queued = client.post(f"/api/albums/{album_pk}/download")
        assert queued.status_code == 200
        assert queued.json()["status"] == "skipped_paid"
        listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "skipped_paid"
    assert downloader.calls == []


def test_free_album_download_runs_to_done(tmp_path: Path):
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        queued = client.post(f"/api/albums/{album_pk}/download")
        assert queued.json()["status"] == "queued"
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] != "done" and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "done"
        assert listing["albums"][0]["downloaded_tracks"] == 2
    assert downloader.calls == [("蜻蜓FM", "1", "摇篮曲")]


def test_partial_download_reports_skipped_counts(tmp_path: Path):
    downloader = FakeDownloader(DownloadReport(downloaded=3, skipped=1))
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        client.post(f"/api/albums/{album_pk}/download")
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] in ("queued", "running") and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "partial"
        assert "跳过受限 1" in listing["albums"][0]["reason"]


def test_legacy_needs_authorization_job_can_requeue(tmp_path: Path):
    """旧版占位状态的 job（NAS 数据库残留）点下载时重新排队真实下载。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with app.state.catalog.db() as con:
        album_pk = con.execute('select id from albums').fetchone()['id']
        con.execute("insert into jobs(album_id,status,reason,created_at,updated_at)"
                    " values(?,?,?,datetime('now'),datetime('now'))",
                    (album_pk, 'needs_authorization', '未配置已授权的媒体地址'))
    with TestClient(app) as client:
        requeued = client.post(f"/api/albums/{album_pk}/download")
        assert requeued.json()["status"] == "queued"
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] not in ("done", "partial", "failed") and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "done"
    assert downloader.calls == [("蜻蜓FM", "1", "摇篮曲")]


def test_offline_album_becomes_unavailable_and_cannot_retry(tmp_path: Path):
    """下架专辑落 unavailable 状态：页面置灰展示，重试点击幂等返回不再起线程。"""

    class OfflineDownloader:
        calls = 0

        def download_album(self, platform, album_id, title, on_progress=None, should_cancel=None):
            type(self).calls += 1
            raise AlbumOfflineError("亲，该内容因故已下架，请您谅解")

    downloader = OfflineDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        first = client.post(f"/api/albums/{album_pk}/download").json()
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] == "queued" and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "unavailable"
        assert "已下架" in listing["albums"][0]["reason"]
        again = client.post(f"/api/albums/{album_pk}/download").json()
        assert again["status"] == "unavailable"  # 不再重新排队
    assert OfflineDownloader.calls == 1


def test_cancel_download_stops_running_job_and_allows_resume(tmp_path: Path):
    """取消在跑的下载：状态置 cancelled（保留已下曲目），之后可继续下载续传。"""

    class CancellableDownloader:
        def __init__(self):
            self.started = threading.Event()
            self.cancelled = False
            self.requests_sent = 0
            self.calls = 0

        def download_album(self, platform, album_id, title, on_progress=None, should_cancel=None):
            self.calls += 1
            self.cancelled = False
            self.requests_sent = 0
            self.started.set()
            on_progress(1, 2)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if should_cancel and should_cancel():
                    self.cancelled = True
                    break
                self.requests_sent += 1
                time.sleep(0.02)
            return DownloadReport(downloaded=1, cancelled=self.cancelled)

    downloader = CancellableDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        assert client.post(f"/api/albums/{album_pk}/download").json()["status"] == "queued"
        downloader.started.wait(10)
        assert client.post(f"/api/albums/{album_pk}/download/cancel").json()["status"] == "cancel_requested"
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] != "cancelled" and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "cancelled"
        assert listing["albums"][0]["downloaded_tracks"] == 1
        # 重复取消（无在跑任务）→ 409
        assert client.post(f"/api/albums/{album_pk}/download/cancel").status_code == 409
        # 继续下载：cancelled 走补全重排
        resumed = client.post(f"/api/albums/{album_pk}/download").json()
        assert resumed["status"] == "queued"
        deadline = time.monotonic() + 10
        while downloader.requests_sent < 2 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert downloader.requests_sent >= 2  # 续传时未取消的请求照常发出


def test_cancel_download_unknown_album_404(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=FakeDownloader())
    with TestClient(app) as client:
        assert client.post("/api/albums/999/download/cancel").status_code == 404


def test_duplicate_queue_is_idempotent(tmp_path: Path):
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    app.state.catalog.refresh([{**ALBUMS[0], "sale_type": 1, "title": "会员儿歌"}])
    with TestClient(app) as client:
        album_pk = client.get("/api/albums").json()["albums"][0]["id"]
        first = client.post(f"/api/albums/{album_pk}/download").json()
        second = client.post(f"/api/albums/{album_pk}/download").json()
        assert first["job_id"] == second["job_id"]


PROBE_RESULT = {"platform": "喜马拉雅", "album_id": "4436043", "title": "宝宝巴士经典儿歌",
                 "url": "https://www.ximalaya.com/album/4436043", "sale_type": 0, "track_count": 864}


@pytest.fixture
def probe_ok(monkeypatch):
    """预检走假实现：不打真实网络。"""
    monkeypatch.setattr("src.main.probe_album", lambda platform, album_id: dict(PROBE_RESULT))


def test_import_album_adds_manual_album_and_starts_download(tmp_path: Path, probe_ok):
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        imported = client.post("/api/albums/import",
                               json={"url": "https://www.ximalaya.com/album/4436043"}).json()
        assert imported["status"] == "queued"
        assert imported["title"] == "宝宝巴士经典儿歌"
        albums = client.get("/api/albums").json()["albums"]
        assert len(albums) == 1
        assert albums[0]["source"] == "manual"
        assert albums[0]["age_evidence"] == "手动添加"
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()
        while listing["albums"][0]["download_status"] not in ("done", "partial", "failed") \
                and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()
        assert listing["albums"][0]["download_status"] == "done"
    assert downloader.calls == [("喜马拉雅", "4436043", "宝宝巴士经典儿歌")]


def test_import_album_is_idempotent(tmp_path: Path, probe_ok):
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        first = client.post("/api/albums/import",
                            json={"url": "https://www.ximalaya.com/album/4436043"}).json()
        second = client.post("/api/albums/import",
                             json={"url": "https://www.ximalaya.com/album/4436043"}).json()
        assert first["album_pk"] == second["album_pk"]
        assert first["job_id"] == second["job_id"]
        assert len(client.get("/api/albums").json()["albums"]) == 1
    assert len(downloader.calls) == 1


def test_import_album_rejects_paid_album(tmp_path: Path, monkeypatch):
    def paid(platform, album_id):
        raise LinkImportError("付费专辑不支持下载")

    monkeypatch.setattr("src.main.probe_album", paid)
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        response = client.post("/api/albums/import",
                               json={"url": "https://www.ximalaya.com/album/15746968"})
        assert response.status_code == 422
        assert "付费" in response.json()["detail"]
        assert client.get("/api/albums").json()["albums"] == []
    assert downloader.calls == []


def test_import_album_rejects_unsupported_link(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music")
    with TestClient(app) as client:
        response = client.post("/api/albums/import",
                               json={"url": "https://www.ximalaya.com/sound/959103846"})
        assert response.status_code == 422
        assert "单曲链接不支持" in response.json()["detail"]
        assert client.get("/api/albums").json()["albums"] == []


def test_import_album_rejects_offline_album(tmp_path: Path, monkeypatch):
    """已下架专辑：透出平台原因，不入目录不建 job。"""

    def offline(platform, album_id):
        raise LinkImportError("该专辑已被平台下架：内容不可访问")

    monkeypatch.setattr("src.main.probe_album", offline)
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        response = client.post("/api/albums/import",
                               json={"url": "https://www.ximalaya.com/album/999999999"})
        assert response.status_code == 422
        assert "下架" in response.json()["detail"]
        assert client.get("/api/albums").json()["albums"] == []
    assert downloader.calls == []


def test_import_album_validates_body(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music")
    with TestClient(app) as client:
        assert client.post("/api/albums/import", json={"url": "x"}).status_code == 422
        assert client.post("/api/albums/import", json={}).status_code == 422


def test_import_album_becomes_device_collection_candidate(tmp_path: Path, probe_ok):
    """跨层：手动导入 → 下载完成 → 设备合集候选（source 不参与候选筛选）。"""
    downloader = FakeDownloader(DownloadReport(downloaded=2))
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://www.ximalaya.com/album/4436043"})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            listing = client.get("/api/albums").json()["albums"]
            if listing and listing[0]["download_status"] == "done":
                break
            time.sleep(0.05)
        candidates = client.get("/api/collections").json()["candidates"]
        assert [c["folder"] for c in candidates] == ["宝宝巴士经典儿歌"]
        assert candidates[0]["title"] == "宝宝巴士经典儿歌"


def test_import_album_replaces_stale_paid_skip_job(tmp_path: Path, probe_ok):
    """旧的「整张付费跳过」任务不能挡住手动导入：预检已确认可下载，要真的重新下载。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://www.ximalaya.com/album/4436043"})
        with app.state.catalog.db() as con:
            con.execute("update jobs set status='skipped_paid'")
        imported = client.post("/api/albums/import",
                               json={"url": "https://www.ximalaya.com/album/4436043"}).json()
        assert imported["status"] == "queued"
    assert len(downloader.calls) == 2


def test_refresh_keeps_manual_album_and_its_job(tmp_path: Path, probe_ok):
    """月度刷新只清理榜单来源，手动专辑及其下载记录跨月保留。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://www.ximalaya.com/album/4436043"})
        app.state.catalog.refresh(ALBUMS)
        albums = client.get("/api/albums").json()["albums"]
        titles = {a["title"]: a for a in albums}
        assert set(titles) == {"摇篮曲", "宝宝巴士经典儿歌"}
        assert titles["宝宝巴士经典儿歌"]["source"] == "manual"
        assert titles["摇篮曲"]["source"] == "chart"
    with app.state.catalog.db() as con:
        manual = con.execute("select id from albums where source='manual'").fetchone()
        assert con.execute("select count(*) from jobs where album_id=?", (manual['id'],)).fetchone()[0] == 1


def test_refresh_endpoint_keeps_manual_album(tmp_path: Path, probe_ok):
    """POST /api/refresh 端到端：手动专辑及其下载记录跨月保留。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader,
                     collector=lambda: list(ALBUMS))
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://www.ximalaya.com/album/4436043"})
        assert client.post("/api/refresh").status_code == 200
        albums = client.get("/api/albums").json()["albums"]
        titles = {a["title"]: a for a in albums}
        assert set(titles) == {"摇篮曲", "宝宝巴士经典儿歌"}
        assert titles["宝宝巴士经典儿歌"]["source"] == "manual"
        assert titles["摇篮曲"]["source"] == "chart"


def test_refresh_does_not_revert_manual_album_that_is_also_in_chart(tmp_path: Path, probe_ok):
    """手动导入过的专辑即便出现在当月榜单，来源也保持 manual，跨月不被清出。"""
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music")
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://www.ximalaya.com/album/4436043"})
        chart_row = {"platform": "喜马拉雅", "album_id": "4436043", "title": "宝宝巴士经典儿歌",
                     "url": "https://www.ximalaya.com/album/4436043",
                     "age_evidence": "喜马拉雅儿歌频道热门榜，标注 0-1 岁",
                     "age_confidence": "高", "sale_type": 0}
        app.state.catalog.refresh([chart_row])
        albums = client.get("/api/albums").json()["albums"]
        assert len(albums) == 1
        assert albums[0]["source"] == "manual"
    app.state.catalog.refresh([chart_row])
    with TestClient(app) as client:
        albums = client.get("/api/albums").json()["albums"]
        assert len(albums) == 1
        assert albums[0]["source"] == "manual"


def make_downloaded_app(tmp_path: Path, files: list[str], *, status: str = "done"):
    """构造一张已下载 2 曲的专辑：磁盘文件真实存在，job 直接落库（不经下载线程）。"""
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=FakeDownloader())
    catalog = app.state.catalog
    catalog.refresh(ALBUMS)
    folder = tmp_path / "music" / "摇篮曲"
    folder.mkdir(parents=True)
    for name in files:
        (folder / name).write_bytes(b"x" * 100)
    now = datetime.now().isoformat()
    with catalog.db() as con:
        con.execute("insert into jobs(album_id,status,created_at,updated_at,total_tracks,"
                    "downloaded_tracks,size_bytes) values(1,?,?,?,?,?,?)",
                    (status, now, now, 2, len(files), 100 * len(files)))
    return app


def test_list_tracks_returns_sorted_titles_and_sizes(tmp_path: Path):
    app = make_downloaded_app(tmp_path, ["002-采蘑菇的小姑娘.mp3", "001-白龙马.m4a"])
    with TestClient(app) as client:
        data = client.get("/api/albums/1/tracks").json()
        assert [(t["file"], t["title"], t["size"]) for t in data["tracks"]] == [
            ("001-白龙马.m4a", "白龙马", 100), ("002-采蘑菇的小姑娘.mp3", "采蘑菇的小姑娘", 100)]


def test_list_tracks_empty_when_never_downloaded(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=FakeDownloader())
    app.state.catalog.refresh(ALBUMS)
    with TestClient(app) as client:
        assert client.get("/api/albums/1/tracks").json() == {"tracks": []}


def test_list_tracks_unknown_album_is_404(tmp_path: Path):
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=FakeDownloader())
    with TestClient(app) as client:
        assert client.get("/api/albums/999/tracks").status_code == 404


def test_delete_track_removes_file_and_updates_job(tmp_path: Path):
    """删一首：文件消失、剩余数/大小/状态同步为 partial，已确认合集的完成态失效。"""
    app = make_downloaded_app(tmp_path, ["001-白龙马.m4a", "002-采蘑菇的小姑娘.mp3"])
    with app.state.collections.db() as con:
        con.execute("insert or replace into completions values('摇篮曲','[\"x\"]','complete')")
    with TestClient(app) as client:
        response = client.request("DELETE", "/api/albums/1/tracks", json={"file": "001-白龙马.m4a"})
        assert response.status_code == 200
        assert response.json() == {"downloaded_tracks": 1, "size_bytes": 100, "status": "partial"}
        assert not (tmp_path / "music" / "摇篮曲" / "001-白龙马.m4a").exists()
        listing = client.get("/api/albums").json()["albums"][0]
        assert listing["download_status"] == "partial" and listing["downloaded_tracks"] == 1
        assert listing["size_bytes"] == 100 and "用户删除" in (listing["reason"] or "")
    with app.state.collections.db() as con:
        row = con.execute("select status from completions where folder='摇篮曲'").fetchone()
    assert row is not None and row["status"] == "incomplete"  # 已发布合集的完成态随删除失效


def test_delete_last_track_resets_album_to_not_downloaded(tmp_path: Path):
    """删最后一首：job 清掉，专辑回到未下载，重新排队可整张重下。"""
    app = make_downloaded_app(tmp_path, ["001-白龙马.m4a"])
    with TestClient(app) as client:
        response = client.request("DELETE", "/api/albums/1/tracks", json={"file": "001-白龙马.m4a"})
        assert response.json()["status"] == "not_downloaded"
        listing = client.get("/api/albums").json()["albums"][0]
        assert listing["download_status"] == "not_downloaded"
        queued = client.post("/api/albums/1/download")
        assert queued.status_code == 200 and queued.json()["status"] == "queued"


def test_delete_track_rejects_bad_filenames(tmp_path: Path):
    app = make_downloaded_app(tmp_path, ["001-白龙马.m4a"])
    with TestClient(app) as client:
        for bad in ["../逃逸.m4a", "a/b.m4a", "a\\b.m4a", "..", "封面.txt"]:
            response = client.request("DELETE", "/api/albums/1/tracks", json={"file": bad})
            assert response.status_code == 422, bad
        assert client.request("DELETE", "/api/albums/1/tracks", json={"file": "009-不存在.m4a"}).status_code == 404
        assert (tmp_path / "music" / "摇篮曲" / "001-白龙马.m4a").exists()


def test_delete_track_rejected_while_download_running(tmp_path: Path):
    """下载进行中拒绝管理曲目，避免与下载线程互踩文件。"""
    app = make_downloaded_app(tmp_path, ["001-白龙马.m4a"], status="running")
    with TestClient(app) as client:
        response = client.request("DELETE", "/api/albums/1/tracks", json={"file": "001-白龙马.m4a"})
        assert response.status_code == 409
        assert (tmp_path / "music" / "摇篮曲" / "001-白龙马.m4a").exists()


def test_partial_job_requeues_for_completion(tmp_path: Path):
    """partial（含用户删曲后的缺曲状态）允许重排队，补全下载找回被删曲目。"""
    app = make_downloaded_app(tmp_path, ["001-白龙马.m4a"], status="partial")
    with TestClient(app) as client:
        response = client.post("/api/albums/1/download")
        assert response.status_code == 200 and response.json()["status"] == "queued"
        with app.state.catalog.db() as con:
            jobs = con.execute("select status from jobs").fetchall()
        assert len(jobs) == 1 and jobs[0]["status"] == "queued"


# --- 网易云音乐（2026-11-02）---


NETEASE_PROBE_RESULT = {"platform": "网易云歌单", "album_id": "13907752641",
                         "title": "婴儿哄睡必听",
                         "url": "https://music.163.com/playlist?id=13907752641",
                         "sale_type": None, "track_count": 39}


@pytest.fixture
def netease_probe_ok(monkeypatch):
    monkeypatch.setattr("src.main.probe_album",
                        lambda platform, album_id: dict(NETEASE_PROBE_RESULT))


def test_import_netease_playlist_starts_download(tmp_path: Path, netease_probe_ok):
    """网易云歌单导入：sale_type=None 不触发整张付费跳过，正常排队下载。"""
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        imported = client.post("/api/albums/import",
                               json={"url": "https://music.163.com/playlist?id=13907752641"}).json()
        assert imported["status"] == "queued"
        assert imported["title"] == "婴儿哄睡必听"
        albums = client.get("/api/albums").json()["albums"]
        assert albums[0]["platform"] == "网易云歌单"
        assert albums[0]["source"] == "manual"
    assert downloader.calls == [("网易云歌单", "13907752641", "婴儿哄睡必听")]


def test_import_netease_playlist_becomes_device_collection_candidate(tmp_path: Path, netease_probe_ok):
    """跨层：网易云歌单下载完成 → 设备歌单候选，复用现有发布链路。"""
    downloader = FakeDownloader(DownloadReport(downloaded=2))
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import",
                    json={"url": "https://music.163.com/playlist?id=13907752641"})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            listing = client.get("/api/albums").json()["albums"]
            if listing and listing[0]["download_status"] == "done":
                break
            time.sleep(0.05)
        candidates = client.get("/api/collections").json()["candidates"]
        assert [c["folder"] for c in candidates] == ["婴儿哄睡必听"]


def test_import_netease_reports_per_track_skip_reasons(tmp_path: Path, monkeypatch):
    """VIP 曲目逐条跳过，原因写入 job 的 reason 供前端展示。"""
    monkeypatch.setattr("src.main.probe_album",
                        lambda platform, album_id: dict(NETEASE_PROBE_RESULT))
    downloader = FakeDownloader(DownloadReport(
        downloaded=1, skipped=2,
        skip_reasons=(SkipReason("付费曲甲", "VIP 付费曲目，平台未放行"),
                      SkipReason("付费曲乙", "VIP 付费曲目，平台未放行"))))
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import",
                    json={"url": "https://music.163.com/playlist?id=13907752641"})
        deadline = time.monotonic() + 10
        listing = client.get("/api/albums").json()["albums"]
        while listing and listing[0]["download_status"] not in ("done", "partial", "failed") \
                and time.monotonic() < deadline:
            time.sleep(0.05)
            listing = client.get("/api/albums").json()["albums"]
        reason = listing[0]["reason"]
        assert "VIP 付费曲目，平台未放行 2 首" in reason
        assert "《付费曲甲》" in reason


def test_netease_playlist_and_album_with_same_id_are_distinct(tmp_path: Path, monkeypatch):
    """歌单 ID 与专辑 ID 空间重叠（实测 2884035 两者皆是），platform 不同即两行。"""
    def probe(platform, album_id):
        return {"platform": platform, "album_id": album_id,
                "title": "歌单名" if platform == "网易云歌单" else "专辑名",
                "url": f"https://music.163.com/?id={album_id}",
                "sale_type": None, "track_count": 3}

    monkeypatch.setattr("src.main.probe_album", probe)
    downloader = FakeDownloader()
    app = create_app(data_dir=tmp_path / "data", music_dir=tmp_path / "music", downloader=downloader)
    with TestClient(app) as client:
        client.post("/api/albums/import", json={"url": "https://music.163.com/playlist?id=2884035"})
        client.post("/api/albums/import", json={"url": "https://music.163.com/album?id=2884035"})
        albums = client.get("/api/albums").json()["albums"]
        assert len(albums) == 2
        assert {a["platform"] for a in albums} == {"网易云歌单", "网易云专辑"}


def test_audio_serves_m4a_container_as_audio_mp4(tmp_path: Path):
    """蜻蜓 FM 的 .mp3 直链实际是 ftyp/AAC 容器：按魔数回 audio/mp4，不再信扩展名。"""
    from src.main import sniff_audio_content_type

    ft = tmp_path / "ftyp.mp3"
    ft.write_bytes(b"\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00M4A mp42" + b"x" * 64)
    mp = tmp_path / "id3.mp3"
    mp.write_bytes(b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"\xff\xfb" + b"x" * 64)
    raw = tmp_path / "raw.mp3"
    raw.write_bytes(b"\xff\xfb\x90\x00" + b"x" * 64)
    junk = tmp_path / "junk.mp3"
    junk.write_bytes(b"not-audio-bytes")

    assert sniff_audio_content_type(ft) == "audio/mp4"
    assert sniff_audio_content_type(mp) == "audio/mpeg"
    assert sniff_audio_content_type(raw) == "audio/mpeg"
    assert sniff_audio_content_type(junk) == "application/octet-stream"

    # /audio 路由按魔数回 Content-Type：M4A 容器的 .mp3 文件回 audio/mp4。
    app = make_downloaded_app(tmp_path, ["001-白龙马.mp3"])
    (tmp_path / "music" / "摇篮曲" / "001-白龙马.mp3").write_bytes(
        b"\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00M4A mp42" + b"x" * 64)
    with TestClient(app) as client:
        response = client.get("/audio/摇篮曲/001-白龙马.mp3")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("audio/mp4")
