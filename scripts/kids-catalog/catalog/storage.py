"""Persistent metadata, rate limits and non-destructive CSV export."""

import csv
import hashlib
import os
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def run_lock(directory: Path):
    """OS-released advisory lock: survives crashes without a stale PID file."""
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / '.run.lock').open('a+b') as handle:
        if os.fstat(handle.fileno()).st_size == 0:
            handle.write(b'0')
            handle.flush()
        handle.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError('数据目录已有任务运行，请等待结束') from exc
        try:
            yield
        finally:
            handle.seek(0)
            if os.name == 'nt':
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


class Store:
    def __init__(self, directory: Path):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(directory / 'catalog.sqlite3')
        self.db.row_factory = sqlite3.Row
        self.db.executescript('''
        CREATE TABLE IF NOT EXISTS albums (
          platform TEXT, id TEXT, url TEXT, title TEXT, author TEXT, description TEXT,
          total INTEGER, visible_count INTEGER, complete INTEGER,
          first_seen REAL, last_seen REAL, PRIMARY KEY(platform,id));
        CREATE TABLE IF NOT EXISTS tracks (
          platform TEXT, id TEXT, album_id TEXT, title TEXT, url TEXT,
          duration INTEGER, published TEXT, first_seen REAL, last_seen REAL,
          PRIMARY KEY(platform,album_id,id));
        CREATE TABLE IF NOT EXISTS observations (
          url TEXT, collected_at REAL, kind TEXT, count INTEGER, total INTEGER);
        CREATE TABLE IF NOT EXISTS candidates (
          source_url TEXT, url TEXT, title TEXT, first_seen REAL, last_seen REAL,
          PRIMARY KEY(source_url,url));
        CREATE TABLE IF NOT EXISTS pages (
          url TEXT PRIMARY KEY, status TEXT, detail TEXT, checked_at REAL, last_success REAL);
        CREATE TABLE IF NOT EXISTS hosts (
          host TEXT PRIMARY KEY, last_request REAL DEFAULT 0,
          paused INTEGER DEFAULT 0, resume_after REAL DEFAULT 0, reason TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS downloads (
          platform TEXT, id TEXT, relative_path TEXT, sha256 TEXT, size_bytes INTEGER,
          status TEXT, registered_at REAL, verified_at REAL, PRIMARY KEY(platform,id));
        CREATE INDEX IF NOT EXISTS downloads_sha256 ON downloads(sha256);
        CREATE VIEW IF NOT EXISTS track_inventory AS
          SELECT t.*, COALESCE(d.status,'not_registered') AS download_status,
                 d.relative_path AS local_path, d.sha256
          FROM tracks t LEFT JOIN downloads d ON t.platform=d.platform AND t.id=d.id;
        CREATE VIEW IF NOT EXISTS pending_tracks AS
          SELECT t.* FROM track_inventory t WHERE t.download_status != 'present'
          AND t.album_id=(SELECT MIN(s.album_id) FROM tracks s WHERE s.platform=t.platform AND s.id=t.id);
        CREATE VIEW IF NOT EXISTS duplicate_downloads AS
          SELECT d.* FROM downloads d WHERE d.status='present'
          AND d.sha256 IN (SELECT sha256 FROM downloads WHERE status='present'
                          GROUP BY sha256 HAVING COUNT(*)>1);
        ''')

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.db.close()

    def save_album(self, album):
        now = time.time()
        with self.db:
            self.db.execute('''INSERT INTO albums VALUES (?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(platform,id) DO UPDATE SET url=excluded.url,title=excluded.title,
              author=excluded.author,description=excluded.description,total=excluded.total,
              visible_count=excluded.visible_count,complete=excluded.complete,last_seen=excluded.last_seen''',
                            (album.platform, album.id, album.url, album.title, album.author,
                             album.description, album.total, len(album.tracks), album.complete, now, now))
            for t in album.tracks:
                self.db.execute('''INSERT INTO tracks VALUES (?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(platform,album_id,id) DO UPDATE SET title=excluded.title,url=excluded.url,
                  duration=COALESCE(excluded.duration,tracks.duration),
                  published=COALESCE(excluded.published,tracks.published),last_seen=excluded.last_seen''',
                                (album.platform, t.id, album.id, t.title, t.url, t.duration, t.published, now, now))
            self.db.execute('INSERT INTO observations VALUES (?,?,?,?,?)',
                            (album.url, now, 'album', len(album.tracks), album.total))
        self.record(album.url, 'ok', f'{len(album.tracks)}/{album.total or "?"}')

    def save_candidates(self, source, rows):
        now = time.time()
        with self.db:
            for row in rows:
                self.db.execute('''INSERT INTO candidates VALUES (?,?,?,?,?)
                  ON CONFLICT(source_url,url) DO UPDATE SET title=excluded.title,last_seen=excluded.last_seen''',
                                (source, row['url'], row['title'], now, now))
            self.db.execute('INSERT INTO observations VALUES (?,?,?,?,?)', (source, now, 'discovery', len(rows), None))
        self.record(source, 'ok', str(len(rows)))

    def record(self, url, status, detail):
        now = time.time()
        with self.db:
            self.db.execute('''INSERT INTO pages VALUES (?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET
              status=excluded.status, detail=excluded.detail, checked_at=excluded.checked_at,
              last_success=COALESCE(excluded.last_success,pages.last_success)''',
                            (url, status, detail, now, now if status == 'ok' else None))

    def fresh(self, url, days):
        row = self.db.execute('SELECT last_success FROM pages WHERE url=?', (url,)).fetchone()
        return bool(row and row[0] and time.time() - row[0] < days * 86400)

    def host(self, host):
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO hosts(host) VALUES (?)', (host,))
        return self.db.execute('SELECT * FROM hosts WHERE host=?', (host,)).fetchone()

    def requested(self, host):
        self.host(host)
        with self.db:
            self.db.execute('UPDATE hosts SET last_request=? WHERE host=?', (time.time(), host))

    def pause(self, host, reason, resume_after=0):
        self.host(host)
        with self.db:
            self.db.execute('UPDATE hosts SET paused=1,reason=?,resume_after=? WHERE host=?',
                            (reason, resume_after, host))

    def resume(self, host):
        row = self.host(host)
        if row['resume_after'] > time.time():
            raise ValueError('仍在 Retry-After 冷却期，不能解除暂停')
        with self.db:
            self.db.execute('UPDATE hosts SET paused=0,reason=\'\',resume_after=0 WHERE host=?', (host,))

    def export(self):
        self.verify_downloads()
        for table in ('albums', 'tracks', 'candidates', 'pages', 'observations', 'hosts',
                      'downloads', 'pending_tracks', 'duplicate_downloads'):
            source = 'track_inventory' if table == 'tracks' else table
            cursor = self.db.execute(f'SELECT * FROM {source} ORDER BY 1,2')
            temporary = self.directory / f'{table}.csv.tmp'
            with temporary.open('w', encoding='utf-8-sig', newline='') as handle:
                writer = csv.writer(handle)
                writer.writerow([c[0] for c in cursor.description])
                for row in cursor:
                    writer.writerow([self.csv_value(v) for v in row])
            temporary.replace(self.directory / f'{table}.csv')

    def audio_path(self, file):
        root = (self.directory / 'audio').resolve()
        resolved = file.resolve()
        if not resolved.is_relative_to(root):
            raise ValueError('音频必须位于数据目录的 audio/ 内，路径随 NAS 数据卷迁移')
        if resolved.suffix.lower() not in {'.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus'}:
            raise ValueError('不支持此音频扩展名，不能登记临时或分片文件')
        return resolved, resolved.relative_to(root).as_posix()

    @staticmethod
    def fingerprint(file):
        with file.open('rb') as handle:
            before = os.fstat(handle.fileno())
            if before.st_size == 0:
                raise ValueError('空文件不能登记为已下载')
            digest = hashlib.file_digest(handle, 'sha256').hexdigest()
            after = os.fstat(handle.fileno())
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise ValueError('文件正在变化，请写入完成后再登记')
        return digest, after.st_size

    def register_download(self, platform, track_id, file):
        if platform not in {'qingting', 'ximalaya'} or not str(track_id).isascii() or not str(track_id).isdigit():
            raise ValueError('需要有效的平台与数字单集 ID')
        file, relative = self.audio_path(file)
        digest, size = self.fingerprint(file)
        now = time.time()
        with self.db:
            self.db.execute('''INSERT INTO downloads VALUES (?,?,?,?,?,?,?,?)
              ON CONFLICT(platform,id) DO UPDATE SET relative_path=excluded.relative_path,
              sha256=excluded.sha256,size_bytes=excluded.size_bytes,status=excluded.status,
              registered_at=excluded.registered_at,verified_at=excluded.verified_at''',
                            (platform, str(track_id), relative, digest, size, 'present', now, now))
        return digest

    def verify_downloads(self):
        """Reconcile registered files without trusting stale downloaded flags."""
        for row in self.db.execute('SELECT * FROM downloads').fetchall():
            try:
                file, _ = self.audio_path(self.directory / 'audio' / row['relative_path'])
                digest, size = self.fingerprint(file)
                status = 'present' if (digest, size) == (row['sha256'], row['size_bytes']) else 'changed'
            except FileNotFoundError:
                status = 'missing'
            except ValueError:
                status = 'changed'
            except OSError:
                status = 'unreadable'
            with self.db:
                self.db.execute('UPDATE downloads SET status=?,verified_at=? WHERE platform=? AND id=?',
                                (status, time.time(), row['platform'], row['id']))

    @staticmethod
    def csv_value(value):
        if isinstance(value, str) and value.lstrip().startswith(('=', '+', '-', '@')):
            return "'" + value
        return value
