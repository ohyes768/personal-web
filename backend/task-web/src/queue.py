"""
52 拉取队列（worker52 fallback）。

设计（docs/task-web-52-worker-plan.md 定稿）：
- 52 是 Hermes 的降级算力：AI 任务先走 hermes_trigger，仅限流/配额类失败
  （HTTP 429 / 用量上限 / rate limit / quota）且登记了 fallback: worker52 时，
  才把任务转投本队列，由 52 主动 claim。
- 52 → NAS 单向出站：claim / result / heartbeat 三个接口（api/worker.py）。
- 回传契约：{final_response, artifacts:[{name, content}]}，deliver 按
  tasks.yaml deliver 段在 NAS 本地处理。
"""
from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path

from . import db
from .config import get_log_dir, get_workspace_root

logger = logging.getLogger("task-web.queue")

# 仅限流/配额类失败才转投（2026-12-07 定稿）；其他失败维持 failed 不掩盖
RATE_LIMIT_PATTERNS = (
    "HTTP 429",
    "已达到 Token Plan 用量上限",
    "rate limit",
    "rate_limit",
    "quota",
)
QUEUE_GRACE_SECONDS = 300  # claim 后 timeout+300s 未回传未心跳 → failed


def is_rate_limit_failure(err_text: str) -> bool:
    lowered = err_text.lower()
    return any(p.lower() in lowered for p in RATE_LIMIT_PATTERNS)


def read_run_logs(run_id: str) -> str:
    """聚合 run 的 out/err 日志尾部（限流判定与转投原因留证用）。"""
    parts: list[str] = []
    for ext in ("err", "out"):
        p: Path = get_log_dir() / f"{run_id}.{ext}"
        if p.exists():
            try:
                parts.append(p.read_text(encoding="utf-8", errors="replace")[-4000:])
            except OSError:
                pass
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# 转投（executor 在 hermes 失败后调用）
# ---------------------------------------------------------------------------

def enqueue_fallback(run_id: str, task: dict, reason: str) -> str | None:
    """把失败的 hermes run 转投队列：新开一条 worker52 run（status=queued）。

    原 run 状态改写为 fallback（终态，页面可见"已转投"），新 run 的 err 日志
    记录转投原因与原 run_id。返回新 run_id；已存在同 run 转投时返回 None。
    """
    if db.get_run(run_id) is None:
        return None
    if db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE task_id=? AND run_id!=?",
        (task["id"], run_id),
    ).fetchone():
        # 已有同任务排队中的转投，避免叠加（互斥与 start_run 同口径）
        logger.info("任务 %s 已有排队中的 worker52 run，跳过重复转投", task["id"])
        return None

    new_run_id = f"{db.new_run_id(task['id'])}-w52"
    timeout = task.get("timeout_seconds") or task.get("default_timeout") or 600
    deadline = db.now_str()  # 实际 deadline 在 claim 时按 timeout 重算
    db.insert_run({
        "run_id": new_run_id, "task_id": task["id"],
        "scheduled_at": db.get_run(run_id).get("scheduled_at"),
        "started_at": None, "finished_at": None, "duration_ms": None,
        "trigger": "worker52", "status": "queued", "exit_code": None,
        "log_path": str(get_log_dir() / f"{new_run_id}.err"),
        "missed_schedule_at": None,
    })
    db.get_conn().execute(
        """INSERT INTO worker_queue (run_id, task_id, claimed_at, deadline, result)
           VALUES (?, ?, NULL, ?, NULL)""",
        (new_run_id, task["id"], deadline),
    )
    db.get_conn().commit()
    db.update_run(run_id, status="fallback")
    _, fh_err = _append_log(new_run_id)
    fh_err.write(
        f"[task-web] hermes 失败转投 worker52：原 run {run_id}\n"
        f"[task-web] 转投原因（限流判定命中）：{reason[:500]}\n".encode()
    )
    fh_err.close()
    logger.warning("任务 %s 转投 worker52（原 run %s → 新 run %s）",
                   task["id"], run_id, new_run_id)
    return new_run_id


def enqueue_manual(task: dict) -> str | None:
    """「立即执行」选 worker52 通道：直接投递一条 queued run，不经 hermes。

    互斥口径与 enqueue_fallback 一致：同任务已有排队中的 run 就不再叠加，
    返回 None（调用方转 409）。返回新 run_id。
    """
    if db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE task_id=?",
        (task["id"],),
    ).fetchone():
        logger.info("任务 %s 已有排队中的 worker52 run，跳过手动投递", task["id"])
        return None

    new_run_id = f"{db.new_run_id(task['id'])}-w52"
    deadline = db.now_str()  # 实际 deadline 在 claim 时按 timeout 重算
    db.insert_run({
        "run_id": new_run_id, "task_id": task["id"],
        "scheduled_at": db.now_str(),
        "started_at": None, "finished_at": None, "duration_ms": None,
        "trigger": "worker52", "status": "queued", "exit_code": None,
        "log_path": str(get_log_dir() / f"{new_run_id}.err"),
        "missed_schedule_at": None,
    })
    db.get_conn().execute(
        """INSERT INTO worker_queue (run_id, task_id, claimed_at, deadline, result)
           VALUES (?, ?, NULL, ?, NULL)""",
        (new_run_id, task["id"], deadline),
    )
    db.get_conn().commit()
    _, fh_err = _append_log(new_run_id)
    fh_err.write("[task-web] 手动执行直投 worker52 队列（页面「立即执行」选择）\n".encode())
    fh_err.close()
    logger.warning("任务 %s 手动直投 worker52（run %s）", task["id"], new_run_id)
    return new_run_id


def enqueue_external(task_id: str, prompt: str, source: str, external_id: str,
                     label: str = "") -> str | None:
    """服务间通用入队（2026-12-09 dividend 通道开关）：prompt 逐条携带。

    互斥口径：source 非空按 (source, external_id) 判重；与登记任务的
    「同 task_id 一条」互不影响。返回新 run_id；重复返回 None（调用方转 409）。
    """
    import re as _re
    if not _re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._\-]{0,63}", source or ""):
        raise ValueError(f"source 非法: {source!r}")
    if not _re.fullmatch(r"[A-Za-z0-9._\-]{1,128}", external_id or ""):
        raise ValueError(f"external_id 非法: {external_id!r}")
    if not (prompt or "").strip():
        raise ValueError("prompt 不能为空")
    if len(prompt) > 200_000:
        raise ValueError("prompt 超长（上限 200k 字符）")
    task = db.get_task(task_id)
    if task is None:
        raise ValueError(f"task_id 未登记: {task_id!r}")
    if db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE source=? AND external_id=?",
        (source, external_id),
    ).fetchone():
        logger.info("外部任务 %s/%s 已排队，跳过重复入队", source, external_id)
        return None

    new_run_id = f"{db.new_run_id(task_id)}-w52-{source[:12]}"
    deadline = db.now_str()  # 实际 deadline 在 claim 时按 timeout 重算
    db.insert_run({
        "run_id": new_run_id, "task_id": task_id,
        "scheduled_at": db.now_str(),
        "started_at": None, "finished_at": None, "duration_ms": None,
        "trigger": "worker52", "status": "queued", "exit_code": None,
        "log_path": str(get_log_dir() / f"{new_run_id}.err"),
        "missed_schedule_at": None,
        "source": source,
    })
    db.get_conn().execute(
        """INSERT INTO worker_queue
           (run_id, task_id, claimed_at, deadline, result,
            prompt, source, external_id, label)
           VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?)""",
        (new_run_id, task_id, deadline, prompt, source, external_id,
         (label or "")[:120]),
    )
    db.get_conn().commit()
    _, fh_err = _append_log(new_run_id)
    fh_err.write(
        f"[task-web] 外部任务入队：source={source} external_id={external_id}"
        f" label={label[:120]}\n".encode()
    )
    fh_err.close()
    logger.warning("外部任务入队 %s（%s/%s，run %s）", task_id, source,
                   external_id, new_run_id)
    return new_run_id


def _append_log(run_id: str):
    log_dir = get_log_dir()
    log_dir.mkdir(parents=True, exist_ok=True)
    fh = open(log_dir / f"{run_id}.err", "ab")
    return None, fh


# ---------------------------------------------------------------------------
# claim / result / heartbeat / sweep（api/worker.py 调用）
# ---------------------------------------------------------------------------

def claim() -> dict | None:
    """领取最早入队的一条：run → running，queue 行写 claimed_at/deadline。"""
    conn = db.get_conn()
    row = conn.execute(
        """SELECT q.run_id, q.task_id, q.prompt AS qprompt,
                  q.source AS qsource, q.external_id AS qext, q.label AS qlabel
           FROM worker_queue q
           JOIN runs r ON r.run_id = q.run_id
           WHERE r.status='queued'
           ORDER BY q.rowid LIMIT 1"""
    ).fetchone()
    if row is None:
        return None
    run = db.get_run(row["run_id"])
    task = db.get_task(row["task_id"])
    if run is None or task is None:
        return None
    timeout = int(task.get("timeout_seconds") or task.get("default_timeout") or 600)
    from datetime import datetime, timedelta
    deadline = (datetime.now() + timedelta(seconds=timeout + QUEUE_GRACE_SECONDS)
                ).isoformat(timespec="seconds")
    conn.execute(
        "UPDATE worker_queue SET claimed_at=?, deadline=? WHERE run_id=?",
        (db.now_str(), deadline, row["run_id"]),
    )
    db.update_run(row["run_id"], started_at=db.now_str(), status="running")
    conn.commit()
    _, fh = _append_log(row["run_id"])
    fh.write(f"[task-web] 已被 52 领取（deadline {deadline}）\n".encode())
    fh.close()
    return {
        "run_id": row["run_id"],
        "task_id": task["id"],
        "name": task.get("name"),
        # 逐条 prompt 优先（外部任务）；登记任务/转投仍用 tasks.yaml 的 prompt
        "prompt": row["qprompt"] or task.get("prompt"),
        "source": row["qsource"],
        "external_id": row["qext"],
        "label": row["qlabel"],
        "timeout": timeout,
        "deadline": deadline,
    }


def heartbeat(run_id: str, extend_seconds: int = 300) -> str | None:
    row = db.get_conn().execute(
        "SELECT claimed_at FROM worker_queue WHERE run_id=?", (run_id,)
    ).fetchone()
    if row is None or row["claimed_at"] is None:
        return None
    from datetime import datetime, timedelta
    deadline = (datetime.now() + timedelta(seconds=extend_seconds)).isoformat(timespec="seconds")
    db.get_conn().execute(
        "UPDATE worker_queue SET deadline=? WHERE run_id=?", (deadline, run_id))
    db.get_conn().commit()
    return deadline


def complete(run_id: str, final_response: str,
             artifacts: list[dict], success: bool,
             usage: dict | None = None) -> dict:
    """回传落库：run 终态 + 产物存档 + deliver 分发 + 队列行清除。"""
    finished = db.now_str()
    started = (db.get_run(run_id) or {}).get("started_at") or finished
    status = "success" if success else "failed"
    fields = dict(finished_at=finished,
                  duration_ms=_diff_ms(started, finished),
                  status=status,
                  exit_code=0 if success else 1,
                  output=final_response)
    if usage:
        fields["usage"] = json.dumps(usage, ensure_ascii=False)
    db.update_run(run_id, **fields)
    _, fh = _append_log(run_id)
    fh.write(f"[task-web] worker52 回传：status={status}\n".encode())
    if usage:
        fh.write(f"[usage] {json.dumps(usage, ensure_ascii=False)}\n".encode())
    if final_response:
        fh.write(f"[final_response]\n{final_response}\n".encode())
    saved: list[str] = []
    task = db.get_task((db.get_run(run_id) or {}).get("task_id", "")) or {}
    deliver = _deliver_cfg(task)
    # 外部任务（source 非空）不触发 deliver：结果留给调用方取，推送是登记任务的语义
    _run_row = db.get_run(run_id) or {}
    if _run_row.get("source"):
        deliver = None
        fh.write(f"[deliver] 外部任务（source={_run_row['source']}）跳过推送\n".encode())
    for art in artifacts or []:
        name = str(art.get("name") or "artifact.txt")
        safe = re.sub(r"[^A-Za-z0-9._\-]", "_", name)
        path = _save_artifact(run_id, task.get("id", "unknown"), safe,
                              str(art.get("content") or ""))
        saved.append(str(path))
        fh.write(f"[artifact] {path}\n".encode())
    _steps = deliver if isinstance(deliver, list) else [deliver]
    _kinds = ",".join(str(s.get("kind")) for s in _steps if isinstance(s, dict))
    fh.write(f"[deliver] kinds={_kinds} artifacts={saved}\n".encode())
    fh.close()
    queue_result = json.dumps({
        "final_response": final_response, "artifacts": saved,
    }, ensure_ascii=False)
    db.get_conn().execute("DELETE FROM worker_queue WHERE run_id=?", (run_id,))
    db.get_conn().commit()
    if deliver:
        _run_deliver_and_record(deliver, final_response, saved, run_id)
    logger.info("run %s worker52 完成: %s artifacts=%d", run_id, status, len(saved))
    return {"status": status, "artifacts": saved}


def _run_deliver_and_record(cfg: dict | list, final_response: str,
                            artifacts: list[str], run_id: str) -> None:
    """执行 deliver（dict 或步骤列表）并把聚合结果写入 runs.delivery_status。

    聚合口径（2026-12-08 多步）：全 ok（sent/duplicate/done）→ sent；部分 ok →
    partial；有 unknown 无 ok → unknown；否则 failed；无任何推送动作 → 不落。"""
    steps = cfg if isinstance(cfg, list) else [cfg]
    statuses = []
    for step in steps:
        s = _run_deliver(step, final_response, artifacts, run_id)
        if s and s != "skipped":  # skipped（无正文/无匹配文件）为中性，不参与聚合
            statuses.append(s)
    if not statuses:
        return
    ok = sum(1 for s in statuses if s in ("sent", "duplicate", "done"))
    unknown = sum(1 for s in statuses if s == "unknown")
    if ok == len(statuses):
        final = "sent"
    elif ok:
        final = "partial"
    elif unknown:
        final = "unknown"
    else:
        final = "failed"
    db.update_run(run_id, delivery_status=final)


# ---------------------------------------------------------------------------
# deliver.multi：一次 run 推多条（如 hk-ipo 每股一篇报告）
# ---------------------------------------------------------------------------

def _deliver_multi_files(cfg: dict, artifacts: list[str]) -> list[Path]:
    """汇总待推文件：payload 路径 glob（NAS 本地）+ 同名模式匹配的回传产物。

    按文件名去重（2026-12-08）：NAS/52 跨机兜底时同名文件（含日期，同日必同名）
    只推一份，本地 path_glob 命中的优先——防止 hermes 已产出主卡片后转投 52
    再生成一份随机选股不同的卡片造成双推。
    """
    from . import notify
    files: dict[str, Path] = {}
    multi = cfg.get("multi") or {}
    path_glob = str(multi.get("path_glob") or "").strip()
    if path_glob:
        rendered = notify.render_payload_path(path_glob)
        base = rendered.parent
        for p in sorted(base.glob(rendered.name)):
            if p.is_file():
                files[p.name] = p
    artifact_glob = str(multi.get("artifact_glob") or "").strip()
    if artifact_glob:
        import fnmatch
        for art in artifacts or []:
            p = Path(art)
            if p.is_file() and fnmatch.fnmatch(p.name, artifact_glob):
                files.setdefault(p.name, p)
    return list(files.values())


def _deliver_title_from_content(text: str, path: Path,
                                title_regex: str) -> str:
    """条目标题：title_regex 首个捕获组 > 首个 markdown 一级标题 > 文件名。"""
    import re as _re
    if title_regex:
        m = _re.search(title_regex, text, _re.M)
        if m:
            return (m.group(1) if m.groups() else m.group(0)).strip()
    for line in text.splitlines():
        if line.startswith("# "):
            return line[2:].strip()
    return path.stem


def _run_deliver_multi(kind: str, cfg: dict, final_response: str,
                       artifacts: list[str], run_id: str) -> str:
    """多条推送：逐文件调 notify，返回聚合 delivery_status。

    单条失败不影响其他条；聚合口径：全 ok → sent；部分 ok → partial；
    全不 ok → unknown（有 unknown）否则 failed；无匹配文件 → skipped。"""
    from . import notify
    channel = (cfg.get("channel") or "").strip()
    multi = cfg.get("multi") or {}
    title_regex = str(multi.get("title_regex") or "").strip()
    files = _deliver_multi_files(cfg, artifacts)
    _, fh = _append_log(run_id)
    if not files:
        fh.write(f"[deliver] multi/{channel} 无匹配文件，跳过\n".encode())
        fh.close()
        logger.info("run %s deliver multi/%s 无匹配文件，跳过", run_id, channel)
        return "skipped"
    ok, unknown, failed = 0, 0, 0
    for path in files:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError as e:
            failed += 1
            fh.write(f"[deliver] multi {path.name} 读取失败 {e}\n".encode())
            continue
        title = _deliver_title_from_content(text, path, title_regex)
        status, detail = notify.push(kind, channel, title, text,
                                     source=(cfg.get("source") or "").strip() or None,
                                     insecure=bool(cfg.get("insecure")))
        if status in (notify.STATUS_SENT, notify.STATUS_DUPLICATE):
            ok += 1
        elif status == notify.STATUS_UNKNOWN:
            unknown += 1
        else:
            failed += 1
        fh.write(f"[deliver] multi[{path.name}] 「{title}」-> {status} {detail}\n".encode())
        logger.info("run %s deliver multi %s: %s", run_id, path.name, status)
    fh.close()
    total = len(files)
    if ok == total:
        return notify.STATUS_SENT
    if ok:
        return "partial"
    return notify.STATUS_UNKNOWN if unknown else notify.STATUS_FAILED


def sweep_expired() -> int:
    """claim 后超 deadline 未回传 → run failed（52 掉线防悬挂）。"""
    conn = db.get_conn()
    rows = conn.execute(
        """SELECT q.run_id FROM worker_queue q
           JOIN runs r ON r.run_id = q.run_id
           WHERE q.claimed_at IS NOT NULL AND q.deadline IS NOT NULL
             AND q.deadline < ? AND r.status IN ('running','queued')""",
        (db.now_str(),),
    ).fetchall()
    for r in rows:
        run_id = r["run_id"]
        finished = db.now_str()
        db.update_run(run_id, finished_at=finished, status="failed", exit_code=None)
        _, fh = _append_log(run_id)
        fh.write("[task-web] 领取超时未回传，标记 failed\n".encode())
        fh.close()
        conn.execute("DELETE FROM worker_queue WHERE run_id=?", (run_id,))
        logger.warning("worker52 run %s 领取超时，标记 failed", run_id)
    # run 已是终态但队列行残留（重启 interrupted / abandon 等路径漏清）→ 补清
    stale = conn.execute(
        """SELECT q.run_id FROM worker_queue q
           JOIN runs r ON r.run_id = q.run_id
           WHERE r.status NOT IN ('running','queued','waiting')""").fetchall()
    for r2 in stale:
        conn.execute("DELETE FROM worker_queue WHERE run_id=?", (r2["run_id"],))
        logger.info("清理终态残留队列行: %s (status=%s)", r2["run_id"], r2["status"])
    if rows or stale:
        conn.commit()
    return len(rows)


# ---------------------------------------------------------------------------
# deliver（NAS 侧回传后处理）
# ---------------------------------------------------------------------------

def _diff_ms(started: str, finished: str) -> int | None:
    from datetime import datetime
    try:
        fmt = "%Y-%m-%dT%H:%M:%S"
        d = datetime.strptime(finished, fmt) - datetime.strptime(started, fmt)
        return int(d.total_seconds() * 1000)
    except Exception:
        return None


def requeue(run_id: str) -> bool:
    """页面管理动作：重投——queued/running 重置排队，终态（interrupted/failed/
    timeout）也重新排队等 52 再领（这正是「重投」按钮的用途）。
    success 不允许重投（已完成的事不重跑，要重跑用「立即执行」）。
    """
    row = db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE run_id=?", (run_id,)).fetchone()
    run = db.get_run(run_id)
    if row is None or run is None or run["status"] not in (
            "running", "queued", "interrupted", "failed", "timeout"):
        return False
    db.get_conn().execute(
        "UPDATE worker_queue SET claimed_at=NULL, deadline=NULL WHERE run_id=?", (run_id,))
    db.update_run(run_id, status="queued", started_at=None, finished_at=None)
    db.get_conn().commit()
    _, fh = _append_log(run_id)
    fh.write("[task-web] 页面操作：重投（重置为 queued）\n".encode())
    fh.close()
    return True


def abandon(run_id: str, reason: str = "") -> bool:
    """页面管理动作：放弃该转投（run 置 failed，队列行清除）。"""
    # interrupted（如重启恢复遗留）也允许放弃：页面队列区还显示该行，拒绝会让
    # 「放弃」按钮点了没反应；对终态只补清队列行，不改 run 状态。
    row = db.get_conn().execute(
        "SELECT 1 FROM worker_queue WHERE run_id=?", (run_id,)).fetchone()
    run = db.get_run(run_id)
    if row is None or run is None or run["status"] not in (
            "running", "queued", "interrupted"):
        return False
    if run["status"] in ("running", "queued"):
        finished = db.now_str()
        started = run.get("started_at") or finished
        db.update_run(run_id, finished_at=finished,
                      duration_ms=_diff_ms(started, finished),
                      status="failed", exit_code=None)
    db.get_conn().execute("DELETE FROM worker_queue WHERE run_id=?", (run_id,))
    db.get_conn().commit()
    _, fh = _append_log(run_id)
    fh.write(f"[task-web] 页面操作：放弃该转投 {reason}\n".encode())
    fh.close()
    return True


def cancel_external(run_id: str, source: str) -> str | None:
    """服务间取消（外部任务）：queued/running → cancelled + 删队列行（52 再回传
    拿 404，结果不被写入，无孤儿）。非本来源返回 None；已终态返回现状态。"""
    run = db.get_run(run_id)
    if run is None or run.get("source") != source:
        return None
    if run["status"] not in ("queued", "running"):
        return run["status"]  # 已终态：如实返回，调用方视为幂等成功
    finished = db.now_str()
    started = run.get("started_at") or finished
    db.update_run(run_id, finished_at=finished,
                  duration_ms=_diff_ms(started, finished),
                  status="cancelled", exit_code=None)
    db.get_conn().execute("DELETE FROM worker_queue WHERE run_id=?", (run_id,))
    db.get_conn().commit()
    _, fh = _append_log(run_id)
    fh.write(f"[task-web] 外部任务取消（source={source}）\n".encode())
    fh.close()
    return "cancelled"


def external_run_status(run_id: str, source: str) -> dict | None:
    """服务间查结果：run 基本态 + 输出 + 日志尾部。非本来源返回 None。"""
    conn = db.get_conn()
    row = conn.execute(
        """SELECT r.run_id, r.task_id, r.status, r.output,
                  r.started_at, r.finished_at, r.duration_ms, r.usage,
                  r.source, q.external_id, q.label
           FROM runs r
           LEFT JOIN worker_queue q ON q.run_id = r.run_id
           WHERE r.run_id=?""", (run_id,)).fetchone()
    if row is None or row["source"] != source:
        return None
    import json as _json
    out = dict(row)
    if out.get("usage"):
        try:
            out["usage"] = _json.loads(out["usage"])
        except ValueError:
            pass
    out["log_tail"] = read_run_logs(run_id)[-4000:]
    return out


def list_queue() -> list[dict]:
    """队列区数据：worker_queue join runs（含 deadline/claimed_at，页面算倒计时）。"""
    rows = db.get_conn().execute(
        """SELECT q.run_id, q.task_id, q.claimed_at, q.deadline,
                  q.source, q.external_id, q.label,
                  r.status, r.started_at, r.finished_at, r.scheduled_at, t.name
           FROM worker_queue q
           JOIN runs r ON r.run_id = q.run_id
           LEFT JOIN tasks t ON t.id = q.task_id
           ORDER BY q.rowid"""
    ).fetchall()
    return [dict(r) for r in rows]


def list_history(limit: int = 50) -> list[dict]:
    """历史区：转投相关 run（worker52 触发或 fallback 终态），含原 hermes run 链。"""
    runs = db.list_runs(limit=500)
    out: list[dict] = []
    for r in runs:
        if r["trigger"] != "worker52" and r["status"] != "fallback":
            continue
        orig = None
        if r["trigger"] == "worker52":
            # 找同任务紧邻的前一条非 worker52 run（转投来源）
            for x in runs:
                if (x["task_id"] == r["task_id"] and x["run_id"] != r["run_id"]
                        and x["trigger"] != "worker52"
                        and (x.get("finished_at") or "") <= (r.get("scheduled_at") or r["run_id"])):
                    orig = {"run_id": x["run_id"], "status": x["status"],
                            "finished_at": x.get("finished_at")}
                    break
        out.append({"run": r, "origin": orig})
        if len(out) >= limit:
            break
    return out


def list_artifacts(run_id: str) -> list[dict]:
    """run 的 deliver 产物清单（workspace/deliver/<task>/<run>/）。"""
    run = db.get_run(run_id)
    if run is None:
        return []
    d = _artifact_dir(run_id, run["task_id"])
    if not d.exists():
        return []
    return [{"name": p.name, "size": p.stat().st_size} for p in sorted(d.iterdir()) if p.is_file()]


def read_artifact(run_id: str, name: str) -> str | None:
    run = db.get_run(run_id)
    if run is None:
        return None
    safe = re.sub(r"[^A-Za-z0-9._\-]", "_", name)
    p = _artifact_dir(run_id, run["task_id"]) / safe
    if not p.is_file():
        return None
    return p.read_text(encoding="utf-8", errors="replace")


def _artifact_dir(run_id: str, task_id: str) -> Path:
    # 2026-12-07 修复：产物原先放 /workspace/deliver（容器可写层，不在任何卷里），
    # 容器重建即丢失（16:42 hk-ipo run 的报告即此因）。挪到 /app/data 持久卷。
    return get_log_dir().parent / "deliver" / task_id / run_id


def _deliver_cfg(task: dict) -> dict | list:
    raw = task.get("deliver")
    if not raw:
        return {"kind": "archive"}
    try:
        cfg = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return {"kind": "archive"}
    if isinstance(cfg, list):
        return cfg or {"kind": "archive"}
    if not isinstance(cfg, dict) or not cfg.get("kind"):
        return {"kind": "archive"}
    return cfg


def _save_artifact(run_id: str, task_id: str, name: str, content: str) -> Path:
    root = get_workspace_root() or Path("/tmp")
    d = root / "deliver" / task_id / run_id
    d.mkdir(parents=True, exist_ok=True)
    p = d / name
    p.write_text(content, encoding="utf-8")
    return p


def _run_deliver(cfg: dict, final_response: str, artifacts: list[str],
                 run_id: str) -> str | None:
    """deliver 分发，返回 runs.delivery_status（None = 无推送动作）。

    v2（2026-12-07 统一推送 initiative）：内置 dingtalk/rss 渠道走 notify.py，
    凭证集中 task-web 环境按 channel 映射；shell 保留旧路径（产物路径经 env
    交给外部命令）。deliver 失败只记日志与 delivery_status，不影响 run 终态。
    """
    kind = cfg.get("kind")
    try:
        if kind in ("none", "archive", None):
            return None
        if kind in ("dingtalk", "rss"):
            from . import notify
            if isinstance(cfg.get("multi"), dict):
                return _run_deliver_multi(kind, cfg, final_response,
                                          artifacts, run_id)
            title = (cfg.get("title") or "").strip()
            if not title:
                run = db.get_run(run_id) or {}
                task = db.get_task(run.get("task_id", "")) or {}
                title = task.get("name") or run.get("task_id") or kind
            message, payload_note = _deliver_message(cfg, final_response,
                                                     artifacts, run_id)
            if not (message or "").strip():
                logger.info("run %s deliver 无正文可推，跳过（%s）",
                            run_id, payload_note)
                return "skipped"
            dedupe_key = (cfg.get("dedupe_key") or "").strip() or None
            status, detail = notify.push(kind, cfg.get("channel") or "",
                                         title, message, dedupe_key,
                                         source=(cfg.get("source") or "").strip() or None,
                                         insecure=bool(cfg.get("insecure")))
            _, fh = _append_log(run_id)
            fh.write(f"[deliver] {kind}/{cfg.get('channel')} -> {status}"
                     f" {detail}\n".encode())
            fh.close()
            logger.info("run %s deliver %s/%s: %s", run_id, kind,
                        cfg.get("channel"), status)
            return status
        if kind == "shell":
            command = cfg.get("command")
            if not command:
                return None
            from . import executor
            env = {
                "TASKWEB_RUN_ID": run_id,
                "TASKWEB_FINAL_RESPONSE": final_response or "",
                "TASKWEB_ARTIFACTS": "\n".join(artifacts),
            }
            exit_code = executor.execute_run(f"{run_id}-deliver", command,
                                             cfg.get("cwd") or None,
                                             int(cfg.get("timeout", 300)),
                                             env_extra=env)
            return "done" if exit_code == "success" else "failed"
        logger.warning("run %s deliver.kind=%s 未实现（支持 none/archive/shell/"
                       "dingtalk/rss）", run_id, kind)
    except Exception as e:
        logger.error("run %s deliver 失败（不影响 run 终态）: %s", run_id, e)
        return "failed"
    return None


def _deliver_message(cfg: dict, final_response: str, artifacts: list[str],
                     run_id: str) -> tuple[str, str]:
    """组装推送正文：payload_from(回传产物 JSON) / payload_from_path(本地文件)
    提供 payload 后经 template 渲染；无 template 时回退 final_response 或文件文本。
    返回 (正文, 数据来源说明)。"""
    payload: dict = {
        "run_id": run_id,
        "final_response": final_response or "",
    }
    source = "final_response"
    name = (cfg.get("payload_from") or "").strip()
    if name:
        safe = re.sub(r"[^A-Za-z0-9._\-]", "_", name)
        path = _artifact_dir(run_id, (db.get_run(run_id) or {}).get("task_id", "")) / safe
        if path.is_file():
            try:
                payload.update(json.loads(path.read_text(encoding="utf-8")))
                source = f"artifact:{name}"
            except ValueError:
                payload["artifact_text"] = path.read_text(encoding="utf-8",
                                                          errors="replace")
                source = f"artifact_text:{name}"
        else:
            source = f"artifact:{name} 缺失"
    path_tpl = (cfg.get("payload_from_path") or "").strip()
    if path_tpl:
        from . import notify
        path = notify.render_payload_path(path_tpl)
        if not path.is_file():
            # 52 兜底路径：sidecar 落在 52 本地，NAS 读不到；但 52 会把它作为
            # 产物回传（同名文件存进 artifacts）→ 优先用回传产物，拿到带图版正文
            base = path.name
            for art in artifacts or []:
                if os.path.basename(art) == base:
                    path = Path(art)
                    break
        if path.is_file():
            text = path.read_text(encoding="utf-8", errors="replace")
            if path.suffix.lower() == ".json":
                try:
                    payload.update(json.loads(text))
                    source = f"path_json:{path.name}"
                except ValueError:
                    payload["file_text"] = text
                    source = f"path_text:{path.name}"
            else:
                payload["file_text"] = text
                source = f"path_text:{path.name}"
        else:
            source = f"{source}; path:{path.name} 缺失"
    template = (cfg.get("template") or "").strip()
    if template:
        class _SafeDict(dict):
            def __missing__(self, key):  # 模板字段缺失不炸，留空提示
                return f"{{{key}=?}}"
        message = template.format_map(_SafeDict(payload))
        return message, source
    # 无模板：落盘正文（sidecar/产物，含图版）优先于 final_response（纯文字摘要）
    for key in ("file_text", "artifact_text"):
        if (payload.get(key) or "").strip():
            return payload[key], source
    if (final_response or "").strip():
        return final_response, source
    text = json.dumps(payload, ensure_ascii=False)
    return ("" if text.strip() in ("{}", "null") else text), source
