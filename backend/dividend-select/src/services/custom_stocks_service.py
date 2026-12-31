"""
池外自选股服务
管理用户手动加入采集池的沪深主板 A 股名单（豁免红利指数三层硬过滤）

数据存储: data/custom_stocks.json（与 favorites.json 同级，位于月度目录之外，跨月持久化）
线程安全: threading.Lock (intra-process, 单 uvicorn worker 足够)
写入策略: 原子写（tmp + os.replace），防崩溃损坏
"""
import copy
import json
import os
import threading
from datetime import datetime
from pathlib import Path
from typing import Optional

from src.utils.helpers import is_main_board, unsupported_reason
from src.utils.logger import setup_logger

logger = setup_logger(__name__)


class CustomStocksService:
    """
    池外自选股服务（单例）

    JSON schema (v1):
    {
        "version": 1,
        "updated_at": "2026-12-30T16:15:00+08:00",
        "codes": ["600519", "000858"],
        "items": [
            {
                "code": "600519",
                "name": "贵州茅台",
                "exchange": "沪市主板",
                "added_at": "2026-12-30T16:15:00+08:00",
                "note": null
            }
        ]
    }
    """

    # 单例
    _instance: Optional["CustomStocksService"] = None
    _instance_lock = threading.Lock()

    # JSON schema 版本号（升级时 +1）
    SCHEMA_VERSION = 1

    def __init__(self, file_path: Optional[Path] = None):
        """
        Args:
            file_path: 自选股文件路径，None 则用 backend/dividend-select/data/custom_stocks.json
        """
        if file_path is None:
            # src/services/custom_stocks_service.py → 上 3 级 → backend/dividend-select/data/
            self.file_path = Path(__file__).parent.parent.parent / "data" / "custom_stocks.json"
        else:
            self.file_path = file_path
        self._lock = threading.Lock()
        self._data: dict = {}
        self._ensure_loaded()

    @classmethod
    def get_instance(cls) -> "CustomStocksService":
        """进程级单例（thread-safe）"""
        if cls._instance is None:
            with cls._instance_lock:
                if cls._instance is None:
                    cls._instance = cls()
        return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        """重置单例（仅用于测试）"""
        with cls._instance_lock:
            cls._instance = None

    # ========== 公共 API（路由层调用） ==========

    def get_all(self) -> dict:
        """获取完整自选股数据（深拷贝返回，避免外部修改内部状态）"""
        with self._lock:
            return copy.deepcopy(self._data)

    def codes(self) -> list[str]:
        """获取全部自选股代码（顺序 = 添加顺序）"""
        with self._lock:
            return list(self._data.get("codes", []))

    def has(self, code: str) -> bool:
        """检查 code 是否在自选股名单中（O(1)）"""
        code = self._normalize_code(code)
        with self._lock:
            return code in self._data.get("codes", [])

    def item(self, code: str) -> Optional[dict]:
        """获取单只自选股的 item 元数据，不存在返回 None"""
        code = self._normalize_code(code)
        with self._lock:
            if code not in self._data.get("codes", []):
                return None
            for it in self._data["items"]:
                if it["code"] == code:
                    return copy.deepcopy(it)
        return None

    def add_batch(self, entries: list[dict]) -> tuple[list[dict], dict]:
        """
        批量添加自选股（幂等：已存在不重复加）

        Args:
            entries: [{"code": "600519", "name": "贵州茅台", "exchange": "沪市主板"}]
                     code 必填；name/exchange 可空串

        Returns:
            (逐条结果, 更新后的完整数据)
            逐条结果: {"code": 原始输入, "status": "added"|"already_exists"|"failed",
                      "error": 失败原因（仅 failed）}
        """
        results: list[dict] = []
        seen: set[str] = set()
        with self._lock:
            before = copy.deepcopy(self._data)
            now_iso = datetime.now().isoformat()
            for entry in entries:
                raw_code = str(entry.get("code", "")).strip()
                try:
                    code = self._normalize_code(raw_code)
                    if len(raw_code) != 6 or not raw_code.isascii():
                        raise ValueError("股票代码必须为六位数字字符串")
                    if not is_main_board(code):
                        raise ValueError(unsupported_reason(code))
                except ValueError as exc:
                    results.append({"code": raw_code, "status": "failed", "error": str(exc)})
                    continue
                if code in seen:
                    continue
                seen.add(code)
                if code in self._data["codes"]:
                    results.append({"code": code, "status": "already_exists"})
                    continue
                self._data["codes"].append(code)
                self._data["items"].append({
                    "code": code,
                    "name": str(entry.get("name") or ""),
                    "exchange": str(entry.get("exchange") or ""),
                    "added_at": now_iso,
                    "note": None,
                })
                results.append({"code": code, "status": "added"})
            if any(r["status"] == "added" for r in results):
                self._data["updated_at"] = now_iso
                try:
                    self._save()
                except Exception:
                    logger.exception("批量自选股保存失败")
                    self._data = before
                    for r in results:
                        if r["status"] == "added":
                            r.update(status="failed", error="自选股保存失败，请重试")
            return results, copy.deepcopy(self._data)

    def update_meta(self, code: str, name: Optional[str] = None, exchange: Optional[str] = None) -> None:
        """
        更新单条自选股的元数据（名称/交易所），不存在时静默忽略

        用途：添加入口只带了代码时，落盘后回填名称供列表与采集器使用。
        """
        code = self._normalize_code(code)
        with self._lock:
            if code not in self._data["codes"]:
                return
            for it in self._data["items"]:
                if it["code"] == code:
                    if name is not None:
                        it["name"] = name
                    if exchange is not None:
                        it["exchange"] = exchange
                    break
            self._data["updated_at"] = datetime.now().isoformat()
            self._save()

    def remove(self, code: str) -> bool:
        """
        从自选股名单移除（幂等：不存在也返回 False 表示无变化）

        Returns:
            是否确实移除了一项
        """
        code = self._normalize_code(code)
        with self._lock:
            if code not in self._data["codes"]:
                return False
            self._data["codes"] = [c for c in self._data["codes"] if c != code]
            self._data["items"] = [it for it in self._data["items"] if it["code"] != code]
            self._data["updated_at"] = datetime.now().isoformat()
            self._save()
            return True

    # ========== 内部方法 ==========

    @staticmethod
    def _normalize_code(code: str) -> str:
        """
        规范化股票代码：转 str、补齐 6 位、校验纯数字

        Raises:
            ValueError: code 为空、非数字或超过 6 位
        """
        if code is None:
            raise ValueError("code 不能为空")
        code_str = str(code).strip()
        if not code_str or not code_str.isdigit() or len(code_str) > 6:
            raise ValueError(f"股票代码格式错误: {code_str}")
        return code_str.zfill(6)

    def _ensure_loaded(self) -> None:
        """启动时加载文件到内存（含损坏恢复、版本校验、字段补齐）"""
        if not self.file_path.exists():
            logger.info(f"自选股文件不存在，初始化空结构: {self.file_path}")
            self._data = self._default_data()
            self._save()
            return

        try:
            with open(self.file_path, "r", encoding="utf-8") as f:
                self._data = json.load(f)
        except json.JSONDecodeError as e:
            # 损坏：备份 + 重新初始化
            timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            backup_path = self.file_path.with_name(f".custom_stocks.json.corrupt-{timestamp}")
            try:
                self.file_path.rename(backup_path)
                logger.error(
                    f"自选股文件 JSON 损坏，已备份至 {backup_path}: {e}",
                    exc_info=True,
                )
            except OSError as rename_err:
                logger.error(
                    f"自选股文件损坏且备份失败: rename_err={rename_err}, original_err={e}",
                    exc_info=True,
                )
            self._data = self._default_data()
            self._save()
            return

        # 版本校验（不静默回退）
        file_version = self._data.get("version")
        if file_version != self.SCHEMA_VERSION:
            raise RuntimeError(
                f"自选股文件 schema 版本 {file_version} 不被支持，"
                f"需要 {self.SCHEMA_VERSION}。请手动升级或删除文件后重启。"
            )

        # 字段补齐（兼容缺字段）
        self._data.setdefault("updated_at", datetime.now().isoformat())
        self._data.setdefault("codes", [])
        self._data.setdefault("items", [])

    def _default_data(self) -> dict:
        """v1 默认空结构"""
        return {
            "version": self.SCHEMA_VERSION,
            "updated_at": datetime.now().isoformat(),
            "codes": [],
            "items": [],
        }

    def _save(self) -> None:
        """原子写：tmp 文件 + os.replace（防崩溃损坏）"""
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.file_path.with_name(self.file_path.name + ".tmp")
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(self._data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, self.file_path)
