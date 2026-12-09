"""分析执行通道设置（hermes | queue），持久化 + API 共用（2026-12-09）。"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Optional

from src.utils.atomic_file import atomic_write

logger = logging.getLogger(__name__)

VALID_EXECUTORS = ("hermes", "queue")


class ExecutorSettings:
    """analysis_executor.json 单键开关；损坏或缺失回落 hermes。"""

    def __init__(self, path: Path):
        self._path = path

    def get(self) -> str:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            executor = str(data.get("executor") or "")
        except (OSError, ValueError):
            return "hermes"
        return executor if executor in VALID_EXECUTORS else "hermes"

    def set(self, executor: str) -> None:
        if executor not in VALID_EXECUTORS:
            raise ValueError(f"executor 非法: {executor!r}（可选 {VALID_EXECUTORS}）")
        payload = json.dumps({"executor": executor, "updated_at": _now()},
                             ensure_ascii=False)
        try:
            atomic_write(self._path, lambda p: p.write_text(payload, encoding="utf-8"))
        except OSError as exc:
            logger.exception("执行通道开关落盘失败")
            raise ValueError(f"开关保存失败: {exc}")

    def pending_file(self) -> Path:
        """52 队列在途任务登记（重启取消用），与开关同目录。"""
        return self._path.parent / "taskweb_pending.json"


def _now() -> str:
    from datetime import datetime
    return datetime.now().isoformat(timespec="seconds")


class PendingRegistry:
    """52 队列在途任务登记（taskweb_pending.json）。

    入队时登记 task-web run_id，终态时移除；服务重启时扫描残留项做 best-effort
    取消，避免 52 空跑。文件损坏按空处理。"""

    def __init__(self, path: Path):
        self._path = path

    def _load(self) -> dict:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def register(self, run_id: str, meta: dict) -> None:
        entries = self._load()
        entries[run_id] = meta
        self._save(entries)

    def unregister(self, run_id: str) -> None:
        entries = self._load()
        if run_id in entries:
            entries.pop(run_id, None)
            self._save(entries)

    def all_ids(self) -> list[str]:
        return list(self._load().keys())

    def _save(self, entries: dict) -> None:
        try:
            encoded = json.dumps(entries, ensure_ascii=False)
            atomic_write(self._path, lambda p: p.write_text(encoded, encoding="utf-8"))
        except OSError:
            logger.exception("52 队列在途登记落盘失败")
