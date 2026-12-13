"""SQLite 运行状态库（design 3.2）。

保存发布审计、回滚快照、运行状态与登记真源（registry_skill 表）。
SQLite 是唯一登记真源：源库自研 skill 目录经 `sync_local()` 对账自动
登记，github skill 经 API 登记；skill-manager 不读写源库任何登记文件。

连接管理采用"每次操作短连接"：SQLite 本地文件连接创建开销极低，短连接
不跨线程共享，天然规避 FastAPI 线程池下的并发问题，因此无需
`check_same_thread=False` 与额外的锁；若未来成为瓶颈，可在不改变本类
接口的前提下切换 WAL + 每请求连接。
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from src.config import Settings
from src.models import CreateExportTarget, ExportTarget, RegistrySkill, UpdateExportTarget

DEFAULT_DB_FILENAME = "skill-manager.sqlite3"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS install_target (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'hermes',
    profile_name TEXT NOT NULL, name TEXT NOT NULL, last_root TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS target_config_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL,
    action TEXT NOT NULL, previous TEXT NOT NULL, current TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state_migration (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS export_target (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    install_path TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS deployment (
    skill_id            TEXT NOT NULL,
    target              TEXT NOT NULL,
    source_revision     TEXT NOT NULL DEFAULT '',
    source_path         TEXT NOT NULL,
    current_link_target TEXT NOT NULL,
    status              TEXT NOT NULL,
    published_at        TEXT NOT NULL,
    content_hash        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (skill_id, target)
);

CREATE TABLE IF NOT EXISTS deployment_history (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    skill_id             TEXT NOT NULL,
    target               TEXT NOT NULL,
    action               TEXT NOT NULL,
    result               TEXT NOT NULL,
    previous_link_target TEXT,
    new_link_target      TEXT,
    source_revision      TEXT,
    error                TEXT,
    created_at           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_history_skill_target
    ON deployment_history (skill_id, target, id);

CREATE TABLE IF NOT EXISTS github_check (
    skill_id        TEXT PRIMARY KEY,
    repository      TEXT NOT NULL,
    remote_revision TEXT NOT NULL DEFAULT '',
    remote_tags     TEXT NOT NULL DEFAULT '',
    cached_revision TEXT NOT NULL DEFAULT '',
    result          TEXT NOT NULL,
    error           TEXT,
    checked_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS registry_skill (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('local','github')),
    path        TEXT NOT NULL,
    repository  TEXT,
    tags        TEXT NOT NULL DEFAULT '[]',
    summary     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','deprecated')),
    depends_on  TEXT NOT NULL DEFAULT '[]',
    shared_paths TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
"""

# 列级迁移（2026-09-30 批量登记任务）：CREATE TABLE IF NOT EXISTS 不会给
# 旧库补新列，启动时按 PRAGMA 检测缺列则 ALTER TABLE ADD COLUMN（幂等）
_COLUMN_MIGRATIONS: dict[str, list[str]] = {
    "install_target": [
        "ALTER TABLE install_target ADD COLUMN managed INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE install_target ADD COLUMN removed_at TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE install_target ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1",
    ],
    "deployment": [
        "ALTER TABLE deployment ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''",
    ],
    "registry_skill": [
        "ALTER TABLE registry_skill ADD COLUMN shared_paths TEXT NOT NULL DEFAULT '[]'",
    ],
}


@dataclass(frozen=True)
class DeploymentRecord:
    """`deployment` 行：某 skill 在某 target 的当前部署状态。"""

    skill_id: str
    target: str
    source_revision: str
    source_path: str
    current_link_target: str
    status: str
    published_at: str
    content_hash: str = ""


@dataclass(frozen=True)
class HistoryEntry:
    """`deployment_history` 行：一次发布/下架的审计记录（只追加）。"""

    skill_id: str
    target: str
    action: str
    result: str
    previous_link_target: str | None
    new_link_target: str | None
    source_revision: str | None
    error: str | None
    created_at: str


@dataclass(frozen=True)
class GithubCheckRecord:
    """`github_check` 行：某 GitHub Skill 最近一次手动更新检查结果。"""

    skill_id: str
    repository: str
    remote_revision: str
    remote_tags: str
    cached_revision: str
    result: str
    error: str | None
    checked_at: str


class SkillStateStore:
    """deployment / deployment_history / github_check 的唯一读写入口。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as conn, conn:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment'").fetchone() and not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='install_target'").fetchone():
                backup = self.db_path.with_name(self.db_path.name + '.before-hermes-profiles')
                if backup.exists():
                    raise RuntimeError('Profile migration backup already exists; inspect before retrying')
                with sqlite3.connect(backup) as destination:
                    conn.backup(destination)
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(install_target)")}
            if columns and 'managed' not in columns:
                backup = self.db_path.with_name(self.db_path.name + '.before-target-ui')
                if backup.exists():
                    raise RuntimeError('Target UI backup already exists; inspect before retrying')
                with sqlite3.connect(backup) as destination:
                    conn.backup(destination)
            conn.executescript(_SCHEMA)
            _apply_column_migrations(conn)
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM state_migration WHERE id = 'export_targets_v1'").fetchone():
                conn.executemany(
                    "INSERT OR IGNORE INTO export_target (id,name,install_path) VALUES (?,?,?)",
                    [("windows-codex", "Windows Codex", "~/.codex/skills"),
                     ("windows-claude", "Windows Claude Code", "~/.claude/skills")],
                )
                conn.execute("INSERT INTO state_migration VALUES ('export_targets_v1')")
        self.retire_openclaw()

    def sync_install_targets(self, targets, legacy_root=None) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            self._sync_install_targets(conn,targets,legacy_root)

    @staticmethod
    def _sync_install_targets(conn,targets,legacy_root):
        for target in targets:
            root = str(target.skills_root.resolve())
            previous = conn.execute("SELECT last_root FROM install_target WHERE id=?", (target.id,)).fetchone()
            if not previous and target.id == 'hermes' and conn.execute("SELECT 1 FROM deployment WHERE target='hermes' AND status='active'").fetchone():
                if legacy_root is None or str(legacy_root.resolve()) != root:
                    raise ValueError("legacy hermes has active installations; retain its original HERMES_SKILLS_ROOT")
            if previous and previous["last_root"] != root and conn.execute("SELECT 1 FROM deployment WHERE target=? AND status='active'", (target.id,)).fetchone():
                raise ValueError(f"target {target.id} has active installations at {previous['last_root']}; restore its original root")
            conn.execute("INSERT INTO install_target (id,profile_name,name,last_root) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET profile_name=excluded.profile_name,name=excluded.name,last_root=excluded.last_root", (target.id, target.profile_name, target.name, root))


    def list_install_targets(self):
        with closing(self._connect()) as conn:
            return [dict(row) for row in conn.execute("SELECT * FROM install_target ORDER BY id")]

    def get_install_target(self, target):
        return next((row for row in self.list_install_targets() if row['id'] == target), None)

    def initialize_install_targets(self, targets, authorized_ids, legacy_root):
        with closing(self._connect()) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            if conn.execute("SELECT 1 FROM state_migration WHERE id='install_targets_ui_v1'").fetchone():
                return
            self._sync_install_targets(conn,targets,legacy_root)
            for target in authorized_ids:
                conn.execute('UPDATE install_target SET managed=1 WHERE id=?', (target,))
            conn.execute("INSERT INTO state_migration VALUES ('install_targets_ui_v1')")

    def initialize_dsh_target(self, root, name='NAS DSH') -> None:
        """一次性 seed 固定 DSH 目标（迁移 id `dsh_target_v1`）。

        env `SKILL_MANAGER_DSH_SKILLS_ROOT` 只在首次迁移时生效：之后以
        install_target 行为授权真源，二次启动不重种、不覆盖显示名、不
        复活软删除（与 install_targets_ui_v1 同口径）。已存在同 id 行且
        last_root 不同时保持原行并记审计，绝不静默改授权。
        """
        with closing(self._connect()) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            if conn.execute("SELECT 1 FROM state_migration WHERE id='dsh_target_v1'").fetchone():
                return
            resolved = str(Path(root).resolve())
            previous = conn.execute("SELECT * FROM install_target WHERE id='dsh'").fetchone()
            previous = dict(previous) if previous else None
            if previous is None:
                conn.execute(
                    "INSERT INTO install_target (id,provider,profile_name,name,last_root,managed) VALUES ('dsh','dsh','default',?,?,1)",
                    (name, resolved),
                )
                current = dict(conn.execute("SELECT * FROM install_target WHERE id='dsh'").fetchone())
                self._target_audit(conn, 'dsh', 'create', None, current)
            else:
                if previous['last_root'] != resolved:
                    # 保留原行与原授权，不跟随 env 漂移；审计留痕供人工处理
                    self._target_audit(conn, 'dsh', 'seed-root-conflict', previous, {'env_root': resolved})
                    conn.execute("INSERT INTO state_migration VALUES ('dsh_target_v1')")
                    return
                conn.execute(
                    "UPDATE install_target SET managed=1,provider='dsh',profile_name='default' WHERE id='dsh' AND (managed=0 OR provider<>'dsh' OR profile_name<>'default')",
                )
                current = dict(conn.execute("SELECT * FROM install_target WHERE id='dsh'").fetchone())
                if current != previous:
                    self._target_audit(conn, 'dsh', 'restore', previous, current)
            conn.execute("INSERT INTO state_migration VALUES ('dsh_target_v1')")

    @staticmethod
    def _target_audit(conn, target, action, previous, current):
        conn.execute('INSERT INTO target_config_history (target,action,previous,current,created_at) VALUES (?,?,?,?,?)',
            (target, action, json.dumps(previous, ensure_ascii=False), json.dumps(current, ensure_ascii=False), datetime.now(UTC).isoformat()))

    def create_install_target(self, target, profile_name, name, root):
        with closing(self._connect()) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            previous = conn.execute('SELECT * FROM install_target WHERE profile_name=? OR last_root=? OR id=?', (profile_name, root, target)).fetchone()
            if previous:
                previous = dict(previous)
                if previous['last_root'] != root or previous['profile_name'] != profile_name:
                    raise ValueError('target_identity_conflict')
                if previous['managed'] and not previous['removed_at']:
                    raise ValueError('target_exists')
                if conn.execute("SELECT 1 FROM deployment WHERE target=? AND status='active'", (previous['id'],)).fetchone():
                    raise ValueError('target_in_use')
                target = previous['id']
                conn.execute("UPDATE install_target SET managed=1,removed_at='',name=?,config_revision=config_revision+1 WHERE id=?", (name, target))
            else:
                conn.execute('INSERT INTO install_target (id,profile_name,name,last_root,managed) VALUES (?,?,?,?,1)', (target,profile_name,name,root))
            current = dict(conn.execute('SELECT * FROM install_target WHERE id=?', (target,)).fetchone())
            self._target_audit(conn,target,'restore' if previous else 'create',previous,current)
            return current

    def mutate_install_target(self, target, revision, name=None):
        with closing(self._connect()) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute('SELECT * FROM install_target WHERE id=?', (target,)).fetchone()
            if not row or not row['managed'] or row['removed_at']:
                raise ValueError('target_not_found')
            previous = dict(row)
            if row['config_revision'] != revision:
                raise ValueError('target_changed')
            if name is None:
                if conn.execute("SELECT 1 FROM deployment WHERE target=? AND status='active'", (target,)).fetchone():
                    raise ValueError('target_in_use')
                conn.execute('UPDATE install_target SET removed_at=?,config_revision=config_revision+1 WHERE id=?', (datetime.now(UTC).isoformat(),target))
            else:
                conn.execute('UPDATE install_target SET name=?,config_revision=config_revision+1 WHERE id=?', (name,target))
            current = dict(conn.execute('SELECT * FROM install_target WHERE id=?', (target,)).fetchone())
            self._target_audit(conn,target,'delete' if name is None else 'rename',previous,current)
            return current

    def retire_openclaw(self) -> None:
        """Archive retired target rows before any typed deployment reads."""
        with closing(self._connect()) as conn:
            if conn.execute("SELECT 1 FROM state_migration WHERE id='hermes_only_v1'").fetchone():
                return
            has_rows = conn.execute("SELECT 1 FROM deployment WHERE target='openclaw'").fetchone() or conn.execute("SELECT 1 FROM deployment_history WHERE target='openclaw'").fetchone()
            if has_rows:
                backup = self.db_path.with_name(self.db_path.name + '.before-hermes-only')
                if backup.exists():
                    raise RuntimeError('Migration backup already exists; inspect before retrying')
                with sqlite3.connect(backup) as destination:
                    conn.backup(destination)
            with conn:
                conn.execute('BEGIN IMMEDIATE')
                conn.execute("CREATE TABLE IF NOT EXISTS retired_deployment AS SELECT * FROM deployment WHERE 0")
                conn.execute("CREATE TABLE IF NOT EXISTS retired_deployment_history AS SELECT * FROM deployment_history WHERE 0")
                conn.execute("INSERT INTO retired_deployment SELECT * FROM deployment WHERE target='openclaw'")
                conn.execute("INSERT INTO retired_deployment_history SELECT * FROM deployment_history WHERE target='openclaw'")
                conn.execute("DELETE FROM deployment WHERE target='openclaw'")
                conn.execute("DELETE FROM deployment_history WHERE target='openclaw'")
                conn.execute("DELETE FROM export_target WHERE id='openclaw'")
                conn.execute("INSERT INTO state_migration VALUES ('hermes_only_v1')")

    # Configuration writes and export recording use the same SQLite write lock:
    # a deleted or disabled target cannot receive a late export deployment.
    def list_export_targets(self) -> list[ExportTarget]:
        with closing(self._connect()) as conn:
            rows = conn.execute("""SELECT t.*, COUNT(d.target) AS deployment_count
                FROM export_target t LEFT JOIN deployment d ON d.target=t.id
                GROUP BY t.id ORDER BY t.rowid""").fetchall()
        return [ExportTarget(**dict(row)) for row in rows]

    def get_export_target(self, target_id: str) -> ExportTarget | None:
        return next((target for target in self.list_export_targets() if target.id == target_id), None)

    def create_export_target(self, target: CreateExportTarget) -> ExportTarget:
        with closing(self._connect()) as conn, conn:
            conn.execute("INSERT INTO export_target (id,name,install_path,notes,enabled) VALUES (?,?,?,?,?)",
                         (target.id, target.name, target.install_path, target.notes, target.enabled))
        return ExportTarget(**target.model_dump())

    def update_export_target(self, target_id: str, patch: UpdateExportTarget) -> ExportTarget | None:
        fields = patch.model_dump(exclude_unset=True)
        with closing(self._connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM export_target WHERE id=?", (target_id,)).fetchone():
                return None
            if fields:
                conn.execute("UPDATE export_target SET " + ",".join(f"{key}=?" for key in fields) + " WHERE id=?",
                             (*fields.values(), target_id))
            row = conn.execute("""SELECT t.*, (SELECT COUNT(*) FROM deployment WHERE target=t.id) AS deployment_count
                FROM export_target t WHERE t.id=?""", (target_id,)).fetchone()
            return ExportTarget(**dict(row))

    def delete_export_target(self, target_id: str) -> bool:
        with closing(self._connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM export_target WHERE id=?", (target_id,)).fetchone():
                return False
            if conn.execute("SELECT 1 FROM deployment WHERE target=?", (target_id,)).fetchone():
                raise ValueError("target_in_use")
            conn.execute("DELETE FROM export_target WHERE id=?", (target_id,))
        return True

    def record_export(self, record: DeploymentRecord, entry: HistoryEntry) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            target = conn.execute("SELECT enabled FROM export_target WHERE id=?", (record.target,)).fetchone()
            if target is None:
                raise ValueError("invalid_target")
            if not target["enabled"]:
                raise ValueError("target_disabled")
            conn.execute("""INSERT OR REPLACE INTO deployment
                (skill_id,target,source_revision,source_path,current_link_target,status,published_at,content_hash)
                VALUES (?,?,?,?,?,?,?,?)""", (record.skill_id, record.target, record.source_revision,
                    record.source_path, record.current_link_target, record.status, record.published_at, record.content_hash))
            conn.execute("""INSERT INTO deployment_history
                (skill_id,target,action,result,previous_link_target,new_link_target,source_revision,error,created_at)
                VALUES (?,?,?,?,?,?,?,?,?)""", (entry.skill_id, entry.target, entry.action, entry.result,
                    entry.previous_link_target, entry.new_link_target, entry.source_revision, entry.error, entry.created_at))

    @classmethod
    def from_settings(cls, settings: Settings) -> "SkillStateStore":
        """生产入口：数据库文件路径由 Settings.state_dir 派生。"""
        return cls(settings.state_dir / DEFAULT_DB_FILENAME)

    # ---------- deployment ----------

    def upsert_deployment(self, record: DeploymentRecord) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO deployment
                    (skill_id, target, source_revision, source_path,
                     current_link_target, status, published_at, content_hash)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record.skill_id,
                    record.target,
                    record.source_revision,
                    record.source_path,
                    record.current_link_target,
                    record.status,
                    record.published_at,
                    record.content_hash,
                ),
            )

    def get_deployment(self, skill_id: str, target: str) -> DeploymentRecord | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM deployment WHERE skill_id = ? AND target = ?",
                (skill_id, target),
            ).fetchone()
        return _row_to_deployment(row) if row is not None else None

    def delete_deployments(self, skill_id: str, target: str | None = None) -> None:
        query = "DELETE FROM deployment WHERE skill_id = ?"
        params = [skill_id]
        if target is not None:
            query += " AND target = ?"
            params.append(target)
        with closing(self._connect()) as conn, conn:
            conn.execute(query, params)

    def list_deployments(self) -> list[DeploymentRecord]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM deployment ORDER BY skill_id, target"
            ).fetchall()
        return [_row_to_deployment(row) for row in rows]

    # ---------- deployment_history（只追加） ----------

    def append_history(self, entry: HistoryEntry) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                """
                INSERT INTO deployment_history
                    (skill_id, target, action, result, previous_link_target,
                     new_link_target, source_revision, error, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry.skill_id,
                    entry.target,
                    entry.action,
                    entry.result,
                    entry.previous_link_target,
                    entry.new_link_target,
                    entry.source_revision,
                    entry.error,
                    entry.created_at,
                ),
            )

    def list_history(
        self,
        skill_id: str | None = None,
        target: str | None = None,
        limit: int = 200,
    ) -> list[HistoryEntry]:
        query = "SELECT * FROM deployment_history"
        conditions: list[str] = []
        params: list[Any] = []
        if skill_id is not None:
            conditions.append("skill_id = ?")
            params.append(skill_id)
        if target is not None:
            conditions.append("target = ?")
            params.append(target)
        if conditions:
            query += " WHERE " + " AND ".join(conditions)
        query += " ORDER BY id LIMIT ?"
        params.append(limit)
        with closing(self._connect()) as conn:
            rows = conn.execute(query, params).fetchall()
        return [_row_to_history(row) for row in rows]

    # ---------- github_check ----------

    def upsert_github_check(self, record: GithubCheckRecord) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO github_check
                    (skill_id, repository, remote_revision, remote_tags,
                     cached_revision, result, error, checked_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record.skill_id,
                    record.repository,
                    record.remote_revision,
                    record.remote_tags,
                    record.cached_revision,
                    record.result,
                    record.error,
                    record.checked_at,
                ),
            )

    def get_github_check(self, skill_id: str) -> GithubCheckRecord | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM github_check WHERE skill_id = ?", (skill_id,)
            ).fetchone()
        return _row_to_github_check(row) if row is not None else None

    def latest_repository_check(self, repository: str) -> GithubCheckRecord | None:
        """同仓库共享缓存，也共享最近一次成功获取的远端版本。"""
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM github_check WHERE repository = ? AND result = 'ok' "
                "ORDER BY checked_at DESC LIMIT 1", (repository,),
            ).fetchone()
        return _row_to_github_check(row) if row is not None else None

    def delete_github_check(self, skill_id: str) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "DELETE FROM github_check WHERE skill_id = ?", (skill_id,)
            )

    # ---------- registry_skill（登记真源） ----------

    def list_registry_skills(self) -> list[RegistrySkill]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM registry_skill ORDER BY id"
            ).fetchall()
        return [_row_to_registry_skill(row) for row in rows]

    def get_registry_skill(self, skill_id: str) -> RegistrySkill | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM registry_skill WHERE id = ?", (skill_id,)
            ).fetchone()
        return _row_to_registry_skill(row) if row is not None else None

    def upsert_registry_skill(self, skill: RegistrySkill) -> None:
        """同 id 替换；created_at 保留首次写入值，updated_at 每次刷新。"""
        now = _utcnow_iso()
        with closing(self._connect()) as conn, conn:
            row = conn.execute(
                "SELECT created_at FROM registry_skill WHERE id = ?", (skill.id,)
            ).fetchone()
            created_at = row["created_at"] if row is not None else now
            conn.execute(
                """
                INSERT OR REPLACE INTO registry_skill
                    (id, name, source, path, repository, tags, summary, status,
                     depends_on, shared_paths, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    skill.id,
                    skill.name,
                    skill.source.value,
                    skill.path,
                    str(skill.repository) if skill.repository else None,
                    json.dumps(skill.tags, ensure_ascii=False),
                    skill.summary,
                    skill.status,
                    json.dumps(skill.depends_on, ensure_ascii=False),
                    json.dumps(skill.shared_paths, ensure_ascii=False),
                    created_at,
                    now,
                ),
            )

    def delete_registry_skill(self, skill_id: str) -> bool:
        """删除登记条目，返回该 id 是否原本存在。"""
        with closing(self._connect()) as conn, conn:
            cursor = conn.execute(
                "DELETE FROM registry_skill WHERE id = ?", (skill_id,)
            )
        return cursor.rowcount > 0

    def count_registry_skills(self) -> int:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM registry_skill"
            ).fetchone()
        return int(row["n"])

    # ---------- 内部 ----------

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn


def _apply_column_migrations(conn: sqlite3.Connection) -> None:
    """对旧库补齐缺列（幂等）：PRAGMA table_info 检测，缺列则 ALTER TABLE。"""
    for table, statements in _COLUMN_MIGRATIONS.items():
        existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        for statement in statements:
            # 语句形如 "ALTER TABLE <t> ADD COLUMN <col> ..."：取列名判存在性
            column = statement.split("ADD COLUMN", 1)[1].split()[0]
            if column not in existing:
                conn.execute(statement)


def _row_to_deployment(row: sqlite3.Row) -> DeploymentRecord:
    return DeploymentRecord(
        skill_id=row["skill_id"],
        target=row["target"],
        source_revision=row["source_revision"],
        source_path=row["source_path"],
        current_link_target=row["current_link_target"],
        status=row["status"],
        published_at=row["published_at"],
        content_hash=row["content_hash"],
    )


def _row_to_history(row: sqlite3.Row) -> HistoryEntry:
    return HistoryEntry(
        skill_id=row["skill_id"],
        target=row["target"],
        action=row["action"],
        result=row["result"],
        previous_link_target=row["previous_link_target"],
        new_link_target=row["new_link_target"],
        source_revision=row["source_revision"],
        error=row["error"],
        created_at=row["created_at"],
    )


def _row_to_github_check(row: sqlite3.Row) -> GithubCheckRecord:
    return GithubCheckRecord(
        skill_id=row["skill_id"],
        repository=row["repository"],
        remote_revision=row["remote_revision"],
        remote_tags=row["remote_tags"],
        cached_revision=row["cached_revision"],
        result=row["result"],
        error=row["error"],
        checked_at=row["checked_at"],
    )


def _row_to_registry_skill(row: sqlite3.Row) -> RegistrySkill:
    return RegistrySkill(
        id=row["id"],
        name=row["name"],
        source=row["source"],
        path=row["path"],
        repository=row["repository"],
        tags=json.loads(row["tags"]),
        summary=row["summary"],
        status=row["status"],
        depends_on=json.loads(row["depends_on"]),
        shared_paths=json.loads(row["shared_paths"]),
    )


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat()
