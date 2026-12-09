"""
SQLite 访问层（标准库 sqlite3，无 ORM）
表：tasks / task_schedules / runs / scheduler_heartbeat
"""
from __future__ import annotations

import sqlite3
import threading
from datetime import datetime
from pathlib import Path

from .config import get_db_path

_local = threading.local()

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    command TEXT NOT NULL,
    cwd TEXT DEFAULT '',
    default_cron TEXT DEFAULT '',
    default_timeout INTEGER DEFAULT 600,
    engine TEXT DEFAULT 'shell',
    image TEXT,
    env_file TEXT,
    env TEXT,
    volumes TEXT,
    network TEXT,
    run_user TEXT,
    group_name TEXT DEFAULT 'script',
    targets TEXT,
    skills TEXT,
    prompt TEXT,
    fallback TEXT,
    deliver TEXT
);

CREATE TABLE IF NOT EXISTS task_schedules (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    cron TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    timeout_seconds INTEGER
);

-- 用户级覆盖设置：tasks.yaml 每次同步都会 upsert tasks 表，因此可编辑项
-- （cron/启停/超时在 task_schedules，profile 覆盖在此）必须分表存放。
CREATE TABLE IF NOT EXISTS task_overrides (
    task_id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    scheduled_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    duration_ms INTEGER,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    log_path TEXT,
    missed_schedule_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS scheduler_heartbeat (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    updated_at TEXT NOT NULL
);

-- 52 拉取队列：fallback 转投的 AI 任务，由 52 机器主动 claim（见 queue.py）
CREATE TABLE IF NOT EXISTS worker_queue (
    run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
    task_id TEXT NOT NULL,
    claimed_at TEXT,
    deadline TEXT,
    result TEXT
);
"""

RUN_ACTIVE_STATUSES = ("waiting", "running")


def get_conn() -> sqlite3.Connection:
    """线程本地连接；APScheduler 线程池与 API 线程各自持有。"""
    conn = getattr(_local, "conn", None)
    if conn is None:
        db_path: Path = get_db_path()
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path), timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=30000")
        _local.conn = conn
    return conn


def init_db() -> None:
    conn = get_conn()
    conn.executescript(SCHEMA)
    # 旧卷无损升级：tasks 表补 docker 引擎列（2026-11-06 方案 B）
    cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
    for name, ddl in (
        ("engine", "TEXT DEFAULT 'shell'"),
        ("image", "TEXT"),
        ("env_file", "TEXT"),
        ("env", "TEXT"),
        ("volumes", "TEXT"),
        ("network", "TEXT"),
        ("run_user", "TEXT"),
        ("group_name", "TEXT DEFAULT 'script'"),
        ("targets", "TEXT"),
        ("skills", "TEXT"),
        ("prompt", "TEXT"),
        ("fallback", "TEXT"),
        ("deliver", "TEXT"),
    ):
        if name not in cols:
            conn.execute(f"ALTER TABLE tasks ADD COLUMN {name} {ddl}")
    # 旧卷无损升级：runs 表补 output 列（worker52 回传 final_response 落库）
    rcols = {r[1] for r in conn.execute("PRAGMA table_info(runs)").fetchall()}
    if "output" not in rcols:
        conn.execute("ALTER TABLE runs ADD COLUMN output TEXT")
    # 旧卷无损升级：runs 表补 delivery_status（2026-12-07 统一推送 initiative）
    if "delivery_status" not in rcols:
        conn.execute("ALTER TABLE runs ADD COLUMN delivery_status TEXT")
    # 旧卷无损升级：runs 表补 usage（2026-12-07 pi token 统计）
    if "usage" not in rcols:
        conn.execute("ALTER TABLE runs ADD COLUMN usage TEXT")
    # 旧卷无损升级：runs 表补 source（2026-12-09 外部任务来源，取消后仍可对账）
    if "source" not in rcols:
        conn.execute("ALTER TABLE runs ADD COLUMN source TEXT")
    # 旧卷无损升级：worker_queue 补外部任务列（2026-12-09 dividend 通道开关）：
    # prompt 逐条携带（NULL=用登记任务 prompt）；source/external_id 标识调用方
    # 任务（NULL=登记任务/转投）；label 页面展示。
    qcols = {r[1] for r in conn.execute("PRAGMA table_info(worker_queue)").fetchall()}
    for name, ddl in (
        ("prompt", "TEXT"),
        ("source", "TEXT"),
        ("external_id", "TEXT"),
        ("label", "TEXT"),
    ):
        if name not in qcols:
            conn.execute(f"ALTER TABLE worker_queue ADD COLUMN {name} {ddl}")
    conn.commit()


def now_str() -> str:
    return datetime.now().isoformat(timespec="seconds")


def naive_local(ts: str | None) -> str | None:
    """统一时间戳为 naive 本地串。APScheduler 触发点 isoformat 带 +08:00，
    库内其余（now_str / executor 写入）均为 naive；比较前必须先归一。"""
    if not ts:
        return ts
    dt = datetime.fromisoformat(ts)
    if dt.tzinfo is not None:
        dt = dt.replace(tzinfo=None)
    return dt.isoformat(timespec="seconds")


def new_run_id(task_id: str) -> str:
    return f"{task_id}-{datetime.now().strftime('%Y%m%d-%H%M%S')}-{os_unique()}"


def os_unique() -> str:
    import uuid

    return uuid.uuid4().hex[:6]


# ---------------------------------------------------------------------------
# tasks / schedules
# ---------------------------------------------------------------------------

def upsert_task(row: dict) -> None:
    get_conn().execute(
        """INSERT INTO tasks (id, name, description, command, cwd, default_cron, default_timeout,
             engine, image, env_file, env, volumes, network, run_user, group_name, targets, skills,
             prompt, fallback, deliver)
           VALUES (:id, :name, :description, :command, :cwd, :default_cron, :default_timeout,
             :engine, :image, :env_file, :env, :volumes, :network, :run_user, :group_name, :targets,
             :skills, :prompt, :fallback, :deliver)
           ON CONFLICT(id) DO UPDATE SET
             name=excluded.name, description=excluded.description,
             command=excluded.command, cwd=excluded.cwd,
             default_cron=excluded.default_cron, default_timeout=excluded.default_timeout,
             engine=excluded.engine, image=excluded.image,
             env_file=excluded.env_file, env=excluded.env,
             volumes=excluded.volumes, network=excluded.network, run_user=excluded.run_user,
             group_name=excluded.group_name, targets=excluded.targets, skills=excluded.skills,
             prompt=excluded.prompt, fallback=excluded.fallback, deliver=excluded.deliver""",
        {
            "engine": "shell", "image": None, "env_file": None, "env": None,
            "volumes": None, "network": None, "run_user": None,
            "group_name": "script", "targets": None, "skills": None, "prompt": None,
            "fallback": None, "deliver": None, **row,
        },
    )
    get_conn().commit()


def ensure_schedule(task_id: str, cron: str, timeout: int | None) -> None:
    """登记制：任务首次出现时创建 schedule（默认禁用，cron 取登记默认值）。"""
    get_conn().execute(
        """INSERT INTO task_schedules (task_id, cron, enabled, timeout_seconds)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(task_id) DO NOTHING""",
        (task_id, cron, timeout),
    )
    get_conn().commit()


def delete_task(task_id: str) -> None:
    """登记修剪：删除任务与其调度；runs 历史保留（无外键约束）。"""
    get_conn().execute("DELETE FROM task_schedules WHERE task_id=?", (task_id,))
    get_conn().execute("DELETE FROM task_overrides WHERE task_id=?", (task_id,))
    get_conn().execute("DELETE FROM tasks WHERE id=?", (task_id,))
    get_conn().commit()


def list_tasks() -> list[dict]:
    rows = get_conn().execute(
        """SELECT t.*, s.cron, s.enabled, s.timeout_seconds
           FROM tasks t LEFT JOIN task_schedules s ON s.task_id = t.id
           ORDER BY t.id"""
    ).fetchall()
    return [dict(r) for r in rows]


def get_task(task_id: str) -> dict | None:
    row = get_conn().execute(
        """SELECT t.*, s.cron, s.enabled, s.timeout_seconds
           FROM tasks t LEFT JOIN task_schedules s ON s.task_id = t.id
           WHERE t.id = ?""",
        (task_id,),
    ).fetchone()
    return dict(row) if row else None


def update_schedule(task_id: str, cron: str | None = None, enabled: bool | None = None,
                    timeout_seconds: int | None = None) -> None:
    sets, args = [], []
    if cron is not None:
        sets.append("cron=?")
        args.append(cron)
    if enabled is not None:
        sets.append("enabled=?")
        args.append(1 if enabled else 0)
    if timeout_seconds is not None:
        sets.append("timeout_seconds=?")
        args.append(timeout_seconds)
    if not sets:
        return
    args.append(task_id)
    get_conn().execute(f"UPDATE task_schedules SET {', '.join(sets)} WHERE task_id=?", args)
    get_conn().commit()


# ---------------------------------------------------------------------------
# task_overrides（用户覆盖设置：生效 Hermes profile）
# ---------------------------------------------------------------------------

def get_profile_override(task_id: str) -> str | None:
    row = get_conn().execute(
        "SELECT profile FROM task_overrides WHERE task_id=?", (task_id,)
    ).fetchone()
    return row["profile"] if row else None


def list_profile_overrides() -> dict[str, str]:
    rows = get_conn().execute("SELECT task_id, profile FROM task_overrides").fetchall()
    return {r["task_id"]: r["profile"] for r in rows}


def set_profile_override(task_id: str, profile: str | None) -> None:
    """profile=None 表示清除覆盖，回到 tasks.yaml 登记推导值。"""
    if profile is None:
        get_conn().execute("DELETE FROM task_overrides WHERE task_id=?", (task_id,))
    else:
        get_conn().execute(
            """INSERT INTO task_overrides (task_id, profile, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(task_id) DO UPDATE SET
                 profile=excluded.profile, updated_at=excluded.updated_at""",
            (task_id, profile, now_str()),
        )
    get_conn().commit()


# ---------------------------------------------------------------------------
# runs
# ---------------------------------------------------------------------------

def insert_run(run: dict) -> None:
    params = dict(run)
    params.setdefault("source", None)  # 外部任务来源（2026-12-09）；登记任务/转投为 NULL
    get_conn().execute(
        """INSERT INTO runs (run_id, task_id, scheduled_at, started_at, finished_at,
             duration_ms, trigger, status, exit_code, log_path, missed_schedule_at,
             source)
           VALUES (:run_id, :task_id, :scheduled_at, :started_at, :finished_at,
             :duration_ms, :trigger, :status, :exit_code, :log_path, :missed_schedule_at,
             :source)""",
        params,
    )
    get_conn().commit()


def update_run(run_id: str, **fields) -> None:
    if not fields:
        return
    sets = ", ".join(f"{k}=?" for k in fields)
    get_conn().execute(f"UPDATE runs SET {sets} WHERE run_id=?",
                       (*fields.values(), run_id))
    get_conn().commit()


def get_run(run_id: str) -> dict | None:
    row = get_conn().execute("SELECT * FROM runs WHERE run_id=?", (run_id,)).fetchone()
    return dict(row) if row else None


def list_runs(task_id: str | None = None, status: str | None = None,
              start_from: str | None = None, start_to: str | None = None,
              limit: int = 100) -> list[dict]:
    sql = "SELECT * FROM runs WHERE 1=1"
    args: list = []
    if task_id:
        sql += " AND task_id=?"
        args.append(task_id)
    if status:
        sql += " AND status=?"
        args.append(status)
    if start_from:
        sql += " AND COALESCE(started_at, scheduled_at) >= ?"
        args.append(start_from)
    if start_to:
        sql += " AND COALESCE(started_at, scheduled_at) <= ?"
        args.append(start_to)
    sql += " ORDER BY COALESCE(started_at, scheduled_at) DESC, run_id DESC LIMIT ?"
    args.append(limit)
    return [dict(r) for r in get_conn().execute(sql, args).fetchall()]


def summary_rows(from_str: str, to_str: str):
    """排期日历：按天 + 状态聚合（计划日口径：scheduled 按计划日、manual 按开始日、
    漏执行补记按 missed_schedule_at，见 schedule 服务）。"""
    return get_conn().execute(
        """SELECT substr(COALESCE(scheduled_at, started_at, missed_schedule_at), 1, 10) AS d,
                  status, COUNT(*) AS n,
                  SUM(CASE WHEN status='interrupted' AND missed_schedule_at IS NOT NULL
                           THEN 1 ELSE 0 END) AS missed
           FROM runs
           WHERE COALESCE(scheduled_at, started_at, missed_schedule_at) BETWEEN ? AND ?
           GROUP BY d, status""",
        (from_str, to_str),
    ).fetchall()


def day_runs(day_start: str, day_end: str) -> list[dict]:
    """排期日历：单日全部 runs（计划日口径同上）。"""
    return [dict(r) for r in get_conn().execute(
        """SELECT * FROM runs
           WHERE COALESCE(scheduled_at, started_at, missed_schedule_at) BETWEEN ? AND ?
           ORDER BY COALESCE(scheduled_at, started_at, missed_schedule_at), run_id""",
        (day_start, day_end),
    ).fetchall()]


def last_run_of_task(task_id: str) -> dict | None:
    row = get_conn().execute(
        """SELECT * FROM runs WHERE task_id=? AND status NOT IN ('waiting')
           ORDER BY COALESCE(started_at, scheduled_at) DESC, run_id DESC LIMIT 1""",
        (task_id,),
    ).fetchone()
    return dict(row) if row else None


def active_run_of_task(task_id: str) -> dict | None:
    row = get_conn().execute(
        f"""SELECT * FROM runs WHERE task_id=? AND status IN {RUN_ACTIVE_STATUSES!r}
            ORDER BY run_id DESC LIMIT 1""",
        (task_id,),
    ).fetchone()
    return dict(row) if row else None


def mark_running_as_interrupted() -> int:
    """重启恢复：把遗留的 waiting/running 标记为 interrupted。"""
    cur = get_conn().execute(
        f"""UPDATE runs SET status='interrupted', finished_at=?
            WHERE status IN {RUN_ACTIVE_STATUSES!r}""",
        (now_str(),),
    )
    get_conn().commit()
    return cur.rowcount


# ---------------------------------------------------------------------------
# heartbeat
# ---------------------------------------------------------------------------

def set_heartbeat(ts: str | None = None) -> None:
    get_conn().execute(
        """INSERT INTO scheduler_heartbeat (id, updated_at) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at""",
        (ts or now_str(),),
    )
    get_conn().commit()


def get_heartbeat() -> str | None:
    row = get_conn().execute("SELECT updated_at FROM scheduler_heartbeat WHERE id=1").fetchone()
    return row["updated_at"] if row else None
