"""SQLite 存储层（design §3）。

单文件 SQLite + WAL；每次操作短连接，事务边界显式。schema 版本写在
`runtime_state.schema_version`，未知的更高版本拒绝打开（design §9 回滚契约）。

人工台账表与观测表分开：
- 人工：services / service_components / component_overrides / endpoints /
  port_notes / release_sources / discovery_decisions
- 观测：docker_components / releases / release_sync / release_reads /
  check_results / refresh_jobs / runtime_state
"""

from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

_SCHEMA = """
CREATE TABLE IF NOT EXISTS services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    notes TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS service_components (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL UNIQUE,
    required INTEGER NOT NULL DEFAULT 1,
    label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_service_components_service
    ON service_components(service_id);

-- 人工补录/覆盖的部署信息，按 source_key 存：只补充显示，不改 Docker
CREATE TABLE IF NOT EXISTS component_overrides (
    source_key TEXT PRIMARY KEY,
    working_dir TEXT,
    config_files TEXT,
    data_paths TEXT,
    version_note TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS endpoints (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'external',
    url TEXT NOT NULL,
    probe_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    expected_status_ranges TEXT NOT NULL DEFAULT '[]',
    tls_check INTEGER NOT NULL DEFAULT 1,
    route_target TEXT,
    renewal_note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoints_service ON endpoints(service_id);

CREATE TABLE IF NOT EXISTS port_notes (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    host_ip TEXT NOT NULL DEFAULT '',
    host_port INTEGER NOT NULL,
    container_port INTEGER,
    protocol TEXT NOT NULL DEFAULT 'tcp',
    note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_port_notes_service ON port_notes(service_id);

CREATE TABLE IF NOT EXISTS release_sources (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL UNIQUE REFERENCES services(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    installed_tag_note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discovery_decisions (
    source_key TEXT PRIMARY KEY,
    ignored INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

-- ---- 观测 ----

CREATE TABLE IF NOT EXISTS docker_components (
    source_key TEXT PRIMARY KEY,
    project TEXT,
    service_name TEXT,
    container_id TEXT NOT NULL DEFAULT '',
    container_name TEXT NOT NULL DEFAULT '',
    image_ref TEXT NOT NULL DEFAULT '',
    image_id TEXT NOT NULL DEFAULT '',
    image_version TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'unknown',
    health TEXT NOT NULL DEFAULT 'unknown',
    network_mode TEXT NOT NULL DEFAULT 'bridge',
    ports TEXT NOT NULL DEFAULT '[]',
    mounts TEXT NOT NULL DEFAULT '[]',
    compose_working_dir TEXT,
    compose_files TEXT NOT NULL DEFAULT '[]',
    oneoff INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT NOT NULL,
    first_seen_at TEXT,
    scan_id INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS releases (
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    release_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    published_at TEXT,
    updated_at TEXT,
    body TEXT NOT NULL DEFAULT '',
    html_url TEXT NOT NULL DEFAULT '',
    prerelease INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, repo, release_id)
);

CREATE TABLE IF NOT EXISTS release_sync (
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    etag TEXT,
    latest_release_id INTEGER,
    truncated INTEGER NOT NULL DEFAULT 0,
    baseline_done INTEGER NOT NULL DEFAULT 0,
    last_checked_at TEXT,
    state TEXT NOT NULL DEFAULT 'unknown',
    error TEXT,
    PRIMARY KEY (owner, repo)
);

CREATE TABLE IF NOT EXISTS release_reads (
    release_source_id TEXT NOT NULL,
    release_id INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (release_source_id, release_id)
);

CREATE TABLE IF NOT EXISTS check_results (
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    check_kind TEXT NOT NULL,
    check_status TEXT NOT NULL DEFAULT 'never',
    current_state TEXT,
    last_attempt_at TEXT,
    last_success_at TEXT,
    last_success_payload TEXT,
    error_code TEXT,
    error_message TEXT,
    next_due_at TEXT,
    PRIMARY KEY (target_type, target_id, check_kind)
);

CREATE TABLE IF NOT EXISTS refresh_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target_id TEXT,
    state TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    counts TEXT NOT NULL DEFAULT '{}',
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_jobs_created ON refresh_jobs(created_at);

CREATE TABLE IF NOT EXISTS runtime_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- 容器资源采样（60s 一轮，滚动保留 N 天）。按 source_key 关联
-- docker_components（与组件展示一致）；cpu_percent 可空（首采无效）。
CREATE TABLE IF NOT EXISTS container_metrics (
    source_key TEXT NOT NULL,
    sampled_at TEXT NOT NULL,
    cpu_percent REAL,
    mem_usage_bytes INTEGER,
    mem_limit_bytes INTEGER
);
CREATE INDEX IF NOT EXISTS idx_container_metrics_key_time
    ON container_metrics(source_key, sampled_at);
CREATE INDEX IF NOT EXISTS idx_container_metrics_time
    ON container_metrics(sampled_at);
"""


class SchemaVersionError(RuntimeError):
    """数据库 schema 版本高于本进程支持范围：拒绝打开。"""


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _load_json(value: str | None, default: Any) -> Any:
    if not value:
        return default
    try:
        return json.loads(value)
    except json.JSONDecodeError:
        return default


class Store:
    """SQLite 门面。线程安全：每次操作打开独立连接。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self._lock = threading.RLock()
        self._initialized = False

    # -- 生命周期 --------------------------------------------------------

    @classmethod
    def from_settings(cls, settings: Any) -> "Store":
        data_dir: Path = settings.data_dir
        data_dir.mkdir(parents=True, exist_ok=True)
        store = cls(settings.db_path)
        store.initialize()
        return store

    def initialize(self) -> None:
        with self._lock:
            if self._initialized:
                return
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as conn:
                conn.executescript(_SCHEMA)
                # 归属字段退役：直接删列（语义已由标签承担，无需迁移数据）
                self._drop_column(conn, "services", "ownership")
                # 游离容器首见宽限期需要首见时间（追加列向后兼容，不升 schema 版本）
                self._ensure_column(conn, "docker_components", "first_seen_at", "TEXT")
                # 镜像 OCI 版本 label（「当前版本」第一来源，追加列向后兼容）
                self._ensure_column(
                    conn, "docker_components", "image_version", "TEXT NOT NULL DEFAULT ''"
                )
                stored = self._get_state(conn, "schema_version")
                if stored is None:
                    self._set_state(conn, "schema_version", str(SCHEMA_VERSION))
                    self._set_state(conn, "registry_revision", "0")
                elif int(stored) > SCHEMA_VERSION:
                    raise SchemaVersionError(
                        f"database schema {stored} is newer than supported "
                        f"{SCHEMA_VERSION}; refusing to open"
                    )
            self._initialized = True

    @staticmethod
    def _ensure_column(
        conn: sqlite3.Connection, table: str, column: str, declaration: str
    ) -> None:
        """给已有库补列（CREATE TABLE IF NOT EXISTS 不会改动已存在的表）。

        追加列是向后兼容的：旧二进制读这张表时忽略未知列，所以不升 schema 版本。
        """
        existing = {
            row["name"] for row in conn.execute(f"PRAGMA table_info({table})")
        }
        if column in existing:
            return
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {declaration}")

    @staticmethod
    def _drop_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
        """删掉一列（SQLite ≥ 3.35）。列不存在时什么都不做，返回是否真的删了。

        删列是**不可逆**的：值必须先搬到别处（见 registry 的分类退役迁移）。
        """
        existing = {
            row["name"] for row in conn.execute(f"PRAGMA table_info({table})")
        }
        if column not in existing:
            return False
        conn.execute(f"ALTER TABLE {table} DROP COLUMN {column}")
        return True

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock, self._connect() as conn:
            yield conn

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        with self._connect() as conn:
            yield conn

    # -- runtime_state ---------------------------------------------------

    @staticmethod
    def _get_state(conn: sqlite3.Connection, key: str) -> str | None:
        row = conn.execute("SELECT value FROM runtime_state WHERE key = ?", (key,)).fetchone()
        return None if row is None else str(row["value"])

    @staticmethod
    def _set_state(conn: sqlite3.Connection, key: str, value: str) -> None:
        conn.execute(
            "INSERT INTO runtime_state(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )

    def get_state(self, key: str) -> str | None:
        with self.read() as conn:
            return self._get_state(conn, key)

    def set_state(self, key: str, value: str) -> None:
        with self.transaction() as conn:
            self._set_state(conn, key, value)

    @property
    def registry_revision(self) -> int:
        with self.read() as conn:
            return int(self._get_state(conn, "registry_revision") or 0)

    @staticmethod
    def bump_registry_revision(conn: sqlite3.Connection) -> int:
        """人工台账 mutation 在事务内调用；与实体 revision 独立。"""
        current = int(Store._get_state(conn, "registry_revision") or 0) + 1
        Store._set_state(conn, "registry_revision", str(current))
        return current

    # -- 备份 ------------------------------------------------------------

    def backup_to(self, target: Path) -> Path:
        """使用 SQLite backup API 生成一致快照（恢复前本地备份，design §7）。"""
        target.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            src = sqlite3.connect(self.db_path, timeout=10.0)
            try:
                dst = sqlite3.connect(target)
                try:
                    src.backup(dst)
                finally:
                    dst.close()
            finally:
                src.close()
        return target

    # -- 维护 ------------------------------------------------------------

    def prune_jobs(self, keep_days: int = 7) -> int:
        cutoff = (
            datetime.now(timezone.utc) - timedelta(days=keep_days)
        ).isoformat(timespec="seconds")
        with self.transaction() as conn:
            cur = conn.execute(
                # 只保护仍在跑的任务；queued 超期同样清理（进程重启后它们
                # 已经由 mark_running_jobs_interrupted 标成 interrupted）
                "DELETE FROM refresh_jobs WHERE created_at < ? AND state != 'running'",
                (cutoff,),
            )
            return cur.rowcount

    def mark_running_jobs_interrupted(self) -> int:
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with self.transaction() as conn:
            cur = conn.execute(
                "UPDATE refresh_jobs SET state = 'interrupted', finished_at = ? "
                "WHERE state IN ('queued', 'running')",
                (now,),
            )
            return cur.rowcount

    # -- 容器资源采样 ------------------------------------------------------

    def insert_container_metrics(
        self, rows: list[dict[str, Any]]
    ) -> int:
        """批量写入一轮采样。cpu_percent=None 合法（首采无效）。"""
        if not rows:
            return 0
        with self.transaction() as conn:
            conn.executemany(
                "INSERT INTO container_metrics(source_key, sampled_at,"
                " cpu_percent, mem_usage_bytes, mem_limit_bytes)"
                " VALUES (:source_key, :sampled_at, :cpu_percent,"
                " :mem_usage_bytes, :mem_limit_bytes)",
                rows,
            )
        return len(rows)

    def prune_container_metrics(self, keep_days: int = 7) -> int:
        cutoff = (
            datetime.now(timezone.utc) - timedelta(days=keep_days)
        ).isoformat(timespec="seconds")
        with self.transaction() as conn:
            cur = conn.execute(
                "DELETE FROM container_metrics WHERE sampled_at < ?", (cutoff,)
            )
            return cur.rowcount

    def latest_container_metrics(
        self, *, window_minutes: int = 15
    ) -> dict[str, dict[str, Any]]:
        """按 source_key 聚合窗口内采样：内存 P95（线性插值法）、CPU 中位数。

        返回 {source_key: {sample_count, cpu_sample_count, cpu_median_percent,
        mem_p95_bytes, mem_latest_bytes, mem_limit_bytes, mem_p95_percent,
        last_sampled_at}}。
        只统计有内存值的行；cpu 忽略 None。P95 偏向暴露尖峰（用户选型）。

        CPU 用中位数而不是均值：采样串行、窗口内往往只有 6~7 个点
        （见 docker_reader.sample_stats），Docker 侧偶发返回的离群样本
        （实测见过 90% / 268% 的脏点）用算术平均会被单点放大几十倍——
        真实 0.2% 能被算成 15%。中位数对单点离群免疫。
        """
        cutoff = (
            datetime.now(timezone.utc) - timedelta(minutes=window_minutes)
        ).isoformat(timespec="seconds")
        out: dict[str, dict[str, Any]] = {}
        with self.read() as conn:
            rows = conn.execute(
                "SELECT source_key, sampled_at, cpu_percent, mem_usage_bytes,"
                " mem_limit_bytes FROM container_metrics WHERE sampled_at >= ?"
                " ORDER BY source_key, sampled_at",
                (cutoff,),
            ).fetchall()
        for row in rows:
            key = row["source_key"]
            entry = out.setdefault(
                key,
                {
                    "sample_count": 0,
                    "cpu_values": [],
                    "mem_values": [],
                    "mem_latest_bytes": None,
                    "mem_limit_bytes": None,
                    "last_sampled_at": None,
                },
            )
            entry["sample_count"] += 1
            entry["last_sampled_at"] = row["sampled_at"]
            if row["cpu_percent"] is not None:
                entry["cpu_values"].append(row["cpu_percent"])
            mem = row["mem_usage_bytes"]
            if mem is not None:
                entry["mem_values"].append(int(mem))
                entry["mem_latest_bytes"] = int(mem)
                if row["mem_limit_bytes"] is not None:
                    entry["mem_limit_bytes"] = int(row["mem_limit_bytes"])
        result: dict[str, dict[str, Any]] = {}
        for key, entry in out.items():
            mem_values = entry["mem_values"]
            mem_p95 = _percentile(mem_values, 0.95) if mem_values else None
            limit = entry["mem_limit_bytes"]
            cpu_clean, cpu_median = _robust_cpu(entry["cpu_values"])
            result[key] = {
                "sample_count": entry["sample_count"],
                "cpu_sample_count": len(cpu_clean),
                "cpu_median_percent": cpu_median,
                "mem_p95_bytes": mem_p95,
                "mem_p95_percent": (
                    round(mem_p95 / limit * 100, 1)
                    if mem_p95 is not None and limit
                    else None
                ),
                "mem_latest_bytes": entry["mem_latest_bytes"],
                "mem_limit_bytes": limit,
                "last_sampled_at": entry["last_sampled_at"],
            }
        return result


def _robust_cpu(values: list[float]) -> tuple[list[float], float | None]:
    """CPU 样本抗离群：先按中位数剔野点，再取中位数。

    Docker 侧偶发返回脏样本（实测线上见过 90% / 268% 的点，前后正常值
    0.1~0.3%）。窗口内只有 6~7 个点时，一个脏点就能把算术平均从
    0.2% 拉到 15%。这里的阈值取 max(4×中位数, 中位数+2)：

    - 真正的高负载（中位数本来就 50%）阈值是 200%，不会被误剔；
    - 低负载容器的偶发尖峰（中位数 0.2%）阈值只有 2%，脏点会被剔掉。
    """
    if not values:
        return [], None
    ordered = sorted(values)
    median = _percentile_float(ordered, 0.5)
    threshold = max(4.0 * median, median + 2.0)
    clean = [v for v in values if v <= threshold]
    if not clean:
        clean = values
    return clean, round(_percentile_float(sorted(clean), 0.5), 2)


def _percentile_float(ordered: list[float], q: float) -> float:
    """线性插值百分位（values 已排序，非空）。"""
    if len(ordered) == 1:
        return ordered[0]
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    frac = pos - lo
    return ordered[lo] * (1 - frac) + ordered[hi] * frac


def _percentile(values: list[int], q: float) -> int:
    """线性插值百分位（同 numpy default）；values 非空。"""
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    frac = pos - lo
    return int(round(ordered[lo] * (1 - frac) + ordered[hi] * frac))
