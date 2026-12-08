import logging
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from starlette.responses import FileResponse
from pydantic import BaseModel, Field
from src.collector import collect_latest
from src.downloader import AlbumOfflineError, Downloader, sanitize_filename
from src.device_collections import CollectionError, DeviceCollections
from src.link_import import LinkImportError, parse_album_link, probe_album

logger = logging.getLogger(__name__)
MONTHLY_SECONDS = 30 * 24 * 3600
PAID_SKIP_REASON = "付费专辑不下载（整张跳过）"
# 目录里认作曲目的音频扩展名，与设备合集 scan() 的口径一致。
AUDIO_SUFFIXES = ('.mp3', '.m4a')


def sniff_audio_content_type(path: Path) -> str:
    """按文件魔数返回 Content-Type，而不是信扩展名。

    蜻蜓 FM 的"mp3"直链实际下发 M4A/AAC（ftyp 容器），按 .mp3 扩展名回
    audio/mpeg 会让浏览器解不出流（DEMUXER_ERROR_NO_SUPPORTED_STREAMS）。
    历史文件已落盘成 .mp3 扩展名，改扩展名要动目录/设备扫描，代价大；
    改 Content-Type 是一行修复且对设备端无副作用（NAS 播放器不看 MIME）。
    """
    try:
        with open(path, 'rb') as fh:
            head = fh.read(16)
    except OSError:
        head = b''
    if len(head) >= 12 and head[4:8] == b'ftyp':
        return 'audio/mp4'  # M4A / MP4 容器（AAC）
    if len(head) >= 3 and (head[:3] == b'ID3' or (head[0] == 0xFF and head[1] & 0xE0 == 0xE0)):
        return 'audio/mpeg'
    return 'application/octet-stream'



class Catalog:
    def __init__(self, data_dir: Path):
        data_dir.mkdir(parents=True, exist_ok=True)
        self._init_cancel_flags()
        self.path = data_dir / "kids_catalog.sqlite3"
        with self.db() as con:
            con.executescript('''
              create table if not exists albums (
                id integer primary key, platform text not null, album_id text not null,
                title text not null, url text not null, age_evidence text not null,
                age_confidence text not null, sale_type integer, track_count integer,
                source text not null default 'chart',
                last_seen text not null,
                unique(platform, album_id));
              create table if not exists jobs (
                id integer primary key, album_id integer not null unique, status text not null,
                reason text, created_at text not null, updated_at text not null,
                total_tracks integer default 0, downloaded_tracks integer default 0,
                size_bytes integer,
                foreign key(album_id) references albums(id));
            ''')
            # Keep schema changes and legacy backfills atomic, including restart recovery.
            con.execute('begin immediate')
            # Databases created before sale_type existed gain the column in place.
            columns = {row['name'] for row in con.execute('pragma table_info(albums)')}
            for column in ('sale_type', 'track_count'):
                if column not in columns:
                    con.execute(f'alter table albums add column {column} integer')
            # 手动导入的专辑要跨月保留，来源标记区分榜单与手动。
            if 'source' not in columns:
                con.execute("alter table albums add column source text not null default 'chart'")
            job_columns = {row['name'] for row in con.execute('pragma table_info(jobs)')}
            for column in ('total_tracks', 'downloaded_tracks'):
                if column not in job_columns:
                    con.execute(f'alter table jobs add column {column} integer default 0')
            if 'size_bytes' not in job_columns:
                con.execute('alter table jobs add column size_bytes integer')
            if 'user_trimmed' not in job_columns:
                con.execute('alter table jobs add column user_trimmed integer not null default 0')
                # Legacy deletions carry this exact service-generated reason.
                # Restore visibility only; the completion ledger still needs confirmation.
                con.execute("update jobs set user_trimmed=1 where status='partial' and downloaded_tracks>0 "
                            "and reason='用户删除曲目，剩余 ' || downloaded_tracks || ' 首'")

    @contextmanager
    def db(self):
        con = sqlite3.connect(self.path)
        con.row_factory = sqlite3.Row
        try:
            yield con
            con.commit()
        finally:
            con.close()

    # 下载取消：job_id → 标志位。下载线程逐曲检查，置位后停止（已下载文件保留，可续传）。
    def _init_cancel_flags(self):
        self._cancel_flags = {}
        self._cancel_lock = threading.Lock()

    def cancel_download(self, album_pk: int) -> dict[str, Any]:
        """取消正在排队/下载中的专辑；已下载曲目保留，状态置 cancelled 供「继续下载」续传。"""
        with self.db() as con:
            job = con.execute('select id,status from jobs where album_id=?', (album_pk,)).fetchone()
            if not job:
                raise KeyError(album_pk)
            if job['status'] not in ('queued', 'running'):
                raise RuntimeError('该合集没有在跑的任务')
            with self._cancel_lock:
                self._cancel_flags[job['id']] = True
        return {'job_id': job['id'], 'status': 'cancel_requested'}

    def refresh(self, albums: list[dict[str, Any]]):
        now = datetime.now().isoformat()
        with self.db() as con:
            for row in albums:
                # source 不在 update 集合里：手动导入过的专辑即便出现在榜单中也不翻回 chart，跨月保留。
                con.execute('''insert into albums(platform,album_id,title,url,age_evidence,age_confidence,sale_type,track_count,source,last_seen)
                  values(?,?,?,?,?,?,?,?,'chart',?) on conflict(platform,album_id) do update set
                  title=excluded.title,url=excluded.url,age_evidence=excluded.age_evidence,
                  age_confidence=excluded.age_confidence,sale_type=excluded.sale_type,
                  track_count=excluded.track_count,last_seen=excluded.last_seen''',
                  (row['platform'], str(row['album_id']), row['title'], row['url'],
                   row['age_evidence'], row['age_confidence'], row.get('sale_type'),
                   row.get('track_count'), now))
            # 本期榜单之外的历史专辑（旧付费、被淘汰的）连同下载记录一并清出目录；手动导入的不清理。
            con.execute("delete from jobs where album_id in "
                        "(select id from albums where source='chart' and last_seen != ?)", (now,))
            con.execute("delete from albums where source='chart' and last_seen != ?", (now,))
        return len(albums)

    def list(self):
        with self.db() as con:
            rows = [dict(row) for row in con.execute('''select a.*, coalesce(j.status,'not_downloaded') download_status,
              j.reason, coalesce(j.total_tracks,0) total_tracks, coalesce(j.downloaded_tracks,0) downloaded_tracks,
              j.size_bytes
              from albums a left join jobs j on j.album_id=a.id order by a.platform,a.title''')]
        self._backfill_sizes(rows)
        return rows

    def _device_candidate_rows(self, con):
        rows = con.execute("select a.platform,a.album_id,a.title,a.source,j.downloaded_tracks from albums a join jobs j "
                           "on a.id=j.album_id where (j.status='done' or "
                           "(j.status='partial' and j.user_trimmed=1 and j.downloaded_tracks>0)) "
                           "order by a.platform,a.album_id").fetchall()
        return [{'folder': sanitize_filename(row['title']), 'title': row['title'],
                 'source_id': f"{row['platform']}:{row['album_id']}",
                 'source': row['source'] or 'chart', 'platform': row['platform'],
                 'downloaded_tracks': row['downloaded_tracks'] or 0} for row in rows]

    @contextmanager
    def device_candidates(self):
        """Hold catalog mutations while checking/publishing eligible local collections."""
        with self.db() as con:
            con.execute('begin immediate')
            candidates = self._device_candidate_rows(con)
            if len({item['folder'] for item in candidates}) != len(candidates):
                raise CollectionError('本月多个合集对应同一下载目录，请核对合集名称')
            yield candidates

    def device_candidate_rows(self):
        """只读候选清单：与生成同源同序，供界面勾选，不加写锁。"""
        with self.db() as con:
            candidates = self._device_candidate_rows(con)
        unique, seen = [], set()
        for item in candidates:
            if item['folder'] in seen:
                continue
            seen.add(item['folder'])
            unique.append(item)
        return unique

    def _backfill_sizes(self, rows: "list[dict[str, Any]]"):
        """旧版本下载完的任务没有 size_bytes：扫一次目录补上并持久化，避免每次列表重扫。

        目录已被清理的记 0（算过、无文件），前端对 0 不显示。
        """
        for row in rows:
            if row['download_status'] not in ('done', 'partial') or row['size_bytes'] is not None:
                continue
            size = self.downloader.album_size_bytes(row['platform'], row['title'])
            with self.db() as con:
                con.execute('update jobs set size_bytes=? where album_id=?', (size or 0, row['id']))
            row['size_bytes'] = size or 0

    def audio_files(self, folder: str, music_dir: Path) -> "list[Path]":
        """专辑目录下的音频文件，按文件名排序；目录不存在返回空。"""
        directory = Path(music_dir) / folder
        if not directory.is_dir():
            return []
        return sorted(p for p in directory.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_SUFFIXES)

    def list_tracks(self, album_pk: int, music_dir: Path) -> "list[dict[str, Any]]":
        """已下载曲目清单（曲目管理弹窗数据源）；文件名即曲目身份，目录是事实源。"""
        with self.db() as con:
            row = con.execute('select title from albums where id=?', (album_pk,)).fetchone()
            if not row:
                raise KeyError(album_pk)
            files = self.audio_files(sanitize_filename(row['title']), music_dir)
        tracks = []
        for path in files:
            # 去掉下载时加的「NNN-」序号前缀，还原曲目名；无前缀文件原样展示。
            title = re.sub(r'^\d+-', '', path.stem)
            tracks.append({'file': path.name, 'title': title or path.stem, 'size': path.stat().st_size})
        return tracks

    def delete_track(self, album_pk: int, music_dir: Path, filename: str) -> dict[str, Any]:
        """删除一首已下载曲目并同步 job：剩余>0 → partial，剩余=0 → 清 job 回到未下载。

        主动删曲保留候选资格，但完成态仍失效，需确认当前保留曲目后再生成。
        """
        if ('/' in filename or '\\' in filename or filename in ('.', '..')
                or Path(filename).suffix.lower() not in AUDIO_SUFFIXES):
            raise ValueError('文件名不合法')
        with self.db() as con:
            # Same catalog -> completion lock order as generation and confirmation.
            con.execute('begin immediate')
            row = con.execute('select title from albums where id=?', (album_pk,)).fetchone()
            if not row:
                raise KeyError(album_pk)
            folder = sanitize_filename(row['title'])
            job = con.execute('select status from jobs where album_id=?', (album_pk,)).fetchone()
            if job and job['status'] in ('queued', 'running'):
                raise RuntimeError('正在下载中，请等下载完成后再管理曲目')
            target = Path(music_dir) / folder / filename
            if not target.is_file():
                raise FileNotFoundError(filename)
            if hasattr(self, 'collections'):
                self.collections.mark_failed(folder)
            target.unlink()
            remaining = self.audio_files(folder, music_dir)
            size = sum(p.stat().st_size for p in remaining)
            if remaining:
                con.execute('update jobs set status=?,downloaded_tracks=?,size_bytes=?,reason=?,updated_at=?,user_trimmed=1 '
                            'where album_id=?',
                            ('partial', len(remaining), size, f'用户删除曲目，剩余 {len(remaining)} 首',
                             datetime.now().isoformat(), album_pk))
                status = 'partial'
            else:
                con.execute('delete from jobs where album_id=?', (album_pk,))
                status = 'not_downloaded'
        return {'downloaded_tracks': len(remaining), 'size_bytes': size, 'status': status}

    def queue(self, album_pk: int):
        """把专辑加入下载队列；付费专辑整张跳过（策略 A），免费专辑后台线程下载。"""
        now = datetime.now().isoformat()
        with self.db() as con:
            album = con.execute(
                'select id,platform,album_id,title,sale_type from albums where id=?', (album_pk,)).fetchone()
            if not album:
                raise KeyError(album_pk)
            job = con.execute('select id,status,reason from jobs where album_id=?', (album_pk,)).fetchone()
            if job:
                # failed / 旧版占位（needs_authorization）/ partial（受限曲目或用户删曲后的缺曲态）
                # cancelled（用户中途取消）也走这里续传：download_album 对已存在文件跳过，重跑只补缺的曲目。其余幂等返回。
                if job['status'] not in ('failed', 'needs_authorization', 'partial', 'cancelled'):
                    return dict(job, job_id=job['id'])
                con.execute('delete from jobs where id=?', (job['id'],))
            if album['sale_type'] == 1:
                status, reason = 'skipped_paid', PAID_SKIP_REASON
            else:
                status, reason = 'queued', None
            con.execute('insert into jobs(album_id,status,reason,created_at,updated_at) values(?,?,?,?,?)',
                        (album_pk, status, reason, now, now))
            job_id = con.execute('select last_insert_rowid()').fetchone()[0]
            result = {'job_id': job_id, 'status': status, 'reason': reason}
            if status == 'queued' and hasattr(self, 'collections'):
                self.collections.mark_downloading(sanitize_filename(album['title']))
        if status == 'queued':
            threading.Thread(target=self._run_download, daemon=True,
                             args=(job_id, album['platform'], album['album_id'], album['title']),
                             name=f'download-{album_pk}').start()
        return result

    def import_album(self, row: dict[str, Any]) -> dict[str, Any]:
        """写入手动导入的专辑并触发下载；已在目录则幂等返回现状。

        复用 queue() 的排队语义（已有 job 不重复下载、failed 可重试），
        避免与榜单下载维护两份逻辑。
        """
        now = datetime.now().isoformat()
        platform, album_id = row['platform'], str(row['album_id'])
        sale_type = row.get('sale_type', 0)
        with self.db() as con:
            # 冲突时不覆盖 age_evidence：手动专辑若本就是榜单专辑，保留平台给的年龄依据更有信息量。
            con.execute('''insert into albums(platform,album_id,title,url,age_evidence,age_confidence,sale_type,track_count,source,last_seen)
              values(?,?,?,?,'手动添加','高',?,?,'manual',?) on conflict(platform,album_id) do update set
              title=excluded.title,url=excluded.url,sale_type=excluded.sale_type,
              track_count=excluded.track_count,source='manual',last_seen=excluded.last_seen''',
              (platform, album_id, row['title'], row['url'], sale_type,
               row.get('track_count'), now))
            album_pk = con.execute('select id from albums where platform=? and album_id=?',
                                    (platform, album_id)).fetchone()['id']
            # 旧的「整张付费跳过」任务与本次预检结论矛盾（预检已确认可下载），清掉让下载真正跑起来。
            if sale_type != 1:
                con.execute("delete from jobs where album_id=? and status='skipped_paid'", (album_pk,))
        queued = self.queue(album_pk)
        return {'album_pk': album_pk, 'title': row['title'], 'job_id': queued['job_id'],
                'status': queued['status'], 'reason': queued.get('reason')}

    def _run_download(self, job_id: int, platform: str, album_id: str, title: str):
        logger.info("开始下载专辑 %s《%s》", platform, title)

        def on_progress(done: int, total: int):
            with self.db() as con:
                con.execute('update jobs set status=?,downloaded_tracks=?,total_tracks=?,updated_at=? where id=?',
                            ('running', done, total, datetime.now().isoformat(), job_id))

        def should_cancel():
            with self._cancel_lock:
                return self._cancel_flags.get(job_id, False)

        try:
            report = self.downloader.download_album(platform, album_id, title,
                                                    on_progress=on_progress, should_cancel=should_cancel)
        except AlbumOfflineError as exc:
            logger.info("专辑《%s》已被平台下架: %s", title, exc)
            self._finish(job_id, 'unavailable', f'平台已下架: {exc}')
            self.collections.mark_failed(sanitize_filename(title))
            return
        except Exception as exc:
            logger.warning("专辑《%s》下载失败", title, exc_info=True)
            self._finish(job_id, 'failed', f'下载失败: {exc}')
            self.collections.mark_failed(sanitize_filename(title))
            return
        with self._cancel_lock:
            self._cancel_flags.pop(job_id, None)
        logger.info("专辑《%s》下载完成: 成功 %d 跳过 %d 失败 %d 取消 %s", title, report.downloaded, report.skipped, report.failed, report.cancelled)
        detail = report.skip_summary()
        if report.cancelled:
            # 已下载曲目保留在磁盘，状态置 cancelled：卡片上可「继续下载」续传。
            reason = f'已取消，保留 {report.downloaded} 首，可继续下载补齐'
            self._finish(job_id, 'cancelled', reason, report.size_bytes)
            if hasattr(self, 'collections'):
                self.collections.mark_failed(sanitize_filename(title))
            return
        if report.downloaded and not (report.skipped or report.failed):
            self._finish(job_id, 'done', None, report.size_bytes)
            if hasattr(self, 'collections'):
                try:
                    self.collections.confirm(sanitize_filename(title), expected=report.downloaded)
                except (ValueError, OSError):
                    self.collections.mark_failed(sanitize_filename(title))
                    logger.warning('下载完成，但设备合集文件校验未通过')
        elif report.downloaded:
            reason = f'完成 {report.downloaded}，跳过受限 {report.skipped}，失败 {report.failed}'
            if detail:
                reason = f'{reason}（{detail}）'
            self._finish(job_id, 'partial', reason, report.size_bytes)
        else:
            reason = f'未能下载任何曲目（跳过受限 {report.skipped}，失败 {report.failed}）'
            if detail:
                reason = f'{reason}（{detail}）'
            self._finish(job_id, 'failed', reason)
        if (report.skipped or report.failed or not report.downloaded) and hasattr(self, 'collections'):
            self.collections.mark_failed(sanitize_filename(title))

    def _finish(self, job_id: int, status: str, reason: str | None, size_bytes: int | None = None):
        with self.db() as con:
            con.execute('update jobs set status=?,reason=?,size_bytes=?,updated_at=? where id=?',
                        (status, reason, size_bytes, datetime.now().isoformat(), job_id))


class ImportAlbumBody(BaseModel):
    url: str = Field(min_length=8, max_length=512)


class DeleteTrackBody(BaseModel):
    file: str = Field(min_length=1, max_length=256)


class ConfirmCollection(BaseModel):
    folder: str = Field(min_length=1, max_length=256)


class GenerateCollections(BaseModel):
    # 缺省（不传 folders）= 全部候选，保持旧调用方行为；空列表视为非法选择。
    folders: list[str] | None = Field(default=None, max_length=500)


def create_app(data_dir: Path | None = None, music_dir: Path | None = None,
               collector=collect_latest, downloader: Downloader | None = None,
               auto_refresh_seconds: int | None = None):
    catalog = Catalog(data_dir or Path(os.getenv('KIDS_DATA_DIR', '/app/data')))
    app = FastAPI(title='Kids Catalog API')
    app.state.catalog = catalog
    app.state.music_dir = music_dir or Path(os.getenv('KIDS_MUSIC_DIR', '/music'))
    catalog.downloader = downloader or Downloader(app.state.music_dir)
    collections = DeviceCollections(catalog.path.parent, app.state.music_dir, catalog.device_candidates)
    app.state.collections = collections
    catalog.collections = collections

    def import_completed_downloads():
        # Old done jobs are evidence only when counts match actual valid files.
        # Never overwrite an existing ledger entry, including incomplete downloads.
        with catalog.db() as con:
            rows = con.execute("select a.platform,a.title,j.downloaded_tracks,j.total_tracks "
                               "from albums a join jobs j on a.id=j.album_id where j.status='done'").fetchall()
        with collections.db() as con:
            known = {row['folder'] for row in con.execute('select folder from completions')}
        for row in rows:
            folder = sanitize_filename(row['title'])
            if folder in known or not row['total_tracks'] or row['downloaded_tracks'] != row['total_tracks']:
                continue
            try:
                collections.confirm(folder, expected=row['total_tracks'], only_missing=True)
            except (ValueError, OSError):
                pass

    # Preserve legacy completion evidence before monthly refresh can retire jobs.
    # Only stat the file manifest here; expensive audio validation happens at generation.
    with catalog.db() as con:
        legacy = con.execute("select a.title,j.total_tracks from albums a join jobs j on a.id=j.album_id "
                             "where j.status='done' and j.total_tracks>0 and j.downloaded_tracks=j.total_tracks").fetchall()
    for row in legacy:
        collections.record_legacy(sanitize_filename(row['title']), row['total_tracks'])

    if auto_refresh_seconds:
        def _monthly_refresh():
            while True:
                try:
                    count = catalog.refresh(collector())
                    logger.info("月度自动刷新完成，共 %d 张专辑", count)
                except Exception:
                    logger.warning("月度自动刷新失败", exc_info=True)
                time.sleep(auto_refresh_seconds)

        threading.Thread(target=_monthly_refresh, daemon=True, name='monthly-refresh').start()

    @app.get('/health')
    def health():
        return {'ok': True}

    @app.get('/api/albums')
    def albums():
        return {'albums': catalog.list()}

    @app.post('/api/refresh')
    def refresh():
        latest = collector()
        return {'count': catalog.refresh(latest), 'albums': latest}

    @app.post('/api/albums/{album_id}/download')
    def download(album_id: int):
        try:
            return catalog.queue(album_id)
        except KeyError:
            raise HTTPException(status_code=404, detail='专辑不存在')

    @app.post('/api/albums/{album_id}/download/cancel')
    def cancel_download(album_id: int):
        """取消排队/下载中的合集：已下载曲目保留，之后可「继续下载」续传。"""
        try:
            return catalog.cancel_download(album_id)
        except KeyError:
            raise HTTPException(status_code=404, detail='专辑不存在') from None
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None

    @app.get('/api/albums/{album_id}/tracks')
    def album_tracks(album_id: int):
        try:
            return {'tracks': catalog.list_tracks(album_id, app.state.music_dir)}
        except KeyError:
            raise HTTPException(status_code=404, detail='专辑不存在') from None

    @app.delete('/api/albums/{album_id}/tracks')
    def delete_track(album_id: int, body: DeleteTrackBody):
        """删除一首已下载曲目：磁盘文件与下载台账同步，合集完成态失效。"""
        try:
            return catalog.delete_track(album_id, app.state.music_dir, body.file)
        except KeyError:
            raise HTTPException(status_code=404, detail='专辑不存在') from None
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail='未找到该曲目文件') from None
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None

    @app.post('/api/albums/import')
    def import_album(body: ImportAlbumBody):
        """粘贴专辑链接导入：解析 → 预检 → 入目录 → 自动开始下载，一步到位。"""
        try:
            platform, album_id = parse_album_link(body.url)
            info = probe_album(platform, album_id)
        except LinkImportError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        return catalog.import_album(info)

    @app.get('/api/collections')
    def collection_status():
        state = collections.read()
        # 曲目数优先取完成台账的 manifest 数（生成即按此发布），未确认时退回下载数估计。
        completion = collections.completion_status()
        candidates = []
        for row in catalog.device_candidate_rows():
            status, ledger_tracks = completion.get(row['folder'], (None, None))
            candidates.append({'folder': row['folder'], 'title': row['title'],
                               'source': row['source'], 'platform': row['platform'],
                               'confirmed': status == 'complete',
                               'track_count': (ledger_tracks if status == 'complete' else row['downloaded_tracks']) or 0})
        # 已发布合集的播放目录：快照只带标题，目录名由标题净化得到（与下载/生成同源）。
        # 上月发布、本月已不在候选里的合集也能在浏览器里播。
        published = [{'number': item['number'], 'title': item['title'],
                      'folder': sanitize_filename(item['title'])}
                     for item in (state.get('snapshot') or {}).get('items', [])]
        # 上一版歌单：供前端判断能否提供「恢复上一版」入口。
        previous = collections.previous_snapshot()
        previous_items = previous['items'] if previous else []
        return {**state, 'candidates': candidates, 'published': published,
                'previous': {'generated_at': previous['generated_at'] if previous else None,
                             'count': len(previous_items),
                             'titles': [item['title'] for item in previous_items]}}

    @app.get('/audio/{folder}/{filename}')
    def collection_audio(folder: str, filename: str, request: Request):
        """浏览器播放用的音频直出（Range 支持拖动进度）。

        生产环境由 nginx /kids-audio/ 直接服务 music 目录；dev 模式下
        next 把 /kids-audio/:path* 重写到本路由，行为对齐。
        folder/filename 必须逐段合法（防路径穿越），且文件真实存在。
        """
        for part in (folder, filename):
            if ('/' in part or '\\' in part or part in ('.', '..')
                    or part != sanitize_filename(part)):
                raise HTTPException(404, detail={'code': 'unknown_file', 'message': '音频不存在'})
        target = (Path(app.state.music_dir) / folder / filename).resolve()
        if target.parent.resolve() != (Path(app.state.music_dir) / folder).resolve():
            raise HTTPException(404, detail={'code': 'unknown_file', 'message': '音频不存在'})
        if not target.is_file() or target.suffix.lower() not in AUDIO_SUFFIXES:
            raise HTTPException(404, detail={'code': 'unknown_file', 'message': '音频不存在'})
        # 按魔数回 Content-Type：M4A/AAC 即便扩展名是 .mp3 也要回 audio/mp4，否则浏览器解不出流。
        return FileResponse(target, filename=target.name, media_type=sniff_audio_content_type(target))


    @app.get('/api/collections/{folder}/tracks')
    def collection_tracks(folder: str):
        """合集音频文件清单（浏览器播放数据源）：按文件名排序，仅 .mp3/.m4a。

        folder 必须就是登记时的净化目录名（防路径穿越）；目录不存在或没有音频 → 404。
        """
        if ('/' in folder or '\\' in folder or folder in ('.', '..')
                or folder != sanitize_filename(folder)):
            raise HTTPException(404, detail={'code': 'unknown_folder', 'message': '合集不存在'})
        files = catalog.audio_files(folder, app.state.music_dir)
        if not files:
            raise HTTPException(404, detail={'code': 'unknown_folder',
                                             'message': '合集目录不存在或还没有音频'})
        return {'tracks': [{'file': path.name, 'title': re.sub(r'^\d+-', '', path.stem) or path.stem}
                           for path in files]}

    @app.post('/api/collections/generate', status_code=202)
    def generate_collections(body: GenerateCollections | None = None):
        folders = body.folders if body else None
        if folders is not None:
            if not folders:
                raise HTTPException(422, detail='请至少选择一个合集')
            known = {row['folder'] for row in catalog.device_candidate_rows()}
            unknown = [folder for folder in folders if folder not in known]
            if unknown:
                raise HTTPException(422, detail={'code': 'unknown_folders',
                                                'message': f'未知合集：{"、".join(unknown)}'})
        if not collections.start(import_completed_downloads, folders):
            raise HTTPException(409, detail={'code': 'generation_running', 'message': '正在生成歌单，请稍候'})
        return {'status': 'running'}

    @app.post('/api/collections/confirm')
    def confirm_collection(body: ConfirmCollection):
        try:
            with catalog.db() as con:
                con.execute('begin immediate')
                return {'track_count': collections.confirm(body.folder)}
        except (ValueError, OSError) as exc:
            message = str(exc) if isinstance(exc, CollectionError) else '目录不可读取或路径无效'
            raise HTTPException(422, detail=message) from None

    @app.post('/api/collections/restore')
    def restore_previous_collection():
        """恢复上一版歌单：本地快照换回 + 重推设备，再点一次就切回新版。"""
        try:
            snapshot = collections.restore_previous()
        except CollectionError as exc:
            raise HTTPException(409, detail=str(exc)) from None
        result = collections.resync_device(snapshot)
        return {'status': 'restored', 'device': result}

    @app.get('/api/device/v1/collections')
    def device_directory():
        snapshot = collections.read()['snapshot']
        if snapshot is None:
            raise HTTPException(404, detail={'code': 'directory_missing', 'message': '尚未生成歌单'})
        return snapshot

    @app.get('/api/device/v1/collections/by-number/{number}')
    def device_target(number: int, revision: str):
        status, result = collections.resolve(number, revision)
        if status != 200:
            raise HTTPException(status, detail=result)
        return result

    return app


app = create_app(auto_refresh_seconds=MONTHLY_SECONDS)
