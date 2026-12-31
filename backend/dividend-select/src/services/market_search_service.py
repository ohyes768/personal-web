"""
全 A 股检索服务
聚合本地 PE 快照（代码/名称/PE/PB）与申万行业映射（行业）构建只读检索目录，
供池外自选股添加入口做代码前缀 / 名称子串联想。
"""
import re
from typing import Optional

import pandas as pd

from src.api.helpers.aux_data import find_latest_aux_file
from src.services.versioned_snapshot import VersionedSnapshot, file_signature
from src.utils.helpers import (
    get_exchange,
    is_main_board,
    unsupported_reason as _unsupported_reason,
)
from src.utils.logger import setup_logger

logger = setup_logger(__name__)


def unsupported_reason(code: str) -> str:
    """非主板代码的不支持原因（统一文案见 helpers.unsupported_reason）"""
    return _unsupported_reason(code)


class MarketSearchService:
    """
    全 A 股只读检索目录（单例）

    目录源：PE数据.csv（月度目录，含代码/名称/PE/PB）为主，
    个股申万行业映射.csv（季度 aux 文件）补行业列，缺失不阻断。
    目录按源文件签名缓存（VersionedSnapshot），文件更新后自动重建。
    """

    def __init__(self):
        self._catalog = VersionedSnapshot("全主板检索目录", self._build_catalog)

    def _catalog_signature(self):
        from src.services.pe_service import PEDataService
        sig = file_signature(PEDataService().PE_CSV_FILE)
        sw_file = find_latest_aux_file("个股申万行业映射")
        return (sig, file_signature(sw_file))

    def _build_catalog(self) -> pd.DataFrame:
        """构建 {股票代码, 股票名称, PE, PB, 行业} 目录。失败抛异常，不发布缓存。"""
        from src.services.pe_service import PEDataService
        pe_path = PEDataService().PE_CSV_FILE
        if not pe_path.exists():
            raise FileNotFoundError(f"PE 快照不存在，无法构建检索目录: {pe_path}")

        df = pd.read_csv(pe_path, encoding="utf-8-sig", dtype={"股票代码": str})
        df["股票代码"] = df["股票代码"].astype(str).str.zfill(6)
        catalog = df[["股票代码", "股票名称", "PE", "PB"]].copy()
        catalog["股票名称"] = catalog["股票名称"].astype(str)

        # 行业列：申万映射可选，加载失败置空不阻断检索
        try:
            sw_file = find_latest_aux_file("个股申万行业映射")
            if sw_file is not None and sw_file.exists():
                sw = pd.read_csv(sw_file, encoding="utf-8-sig", dtype={"股票代码": str})
                sw["股票代码"] = (
                    sw["股票代码"].astype(str)
                    .str.replace(r"\.(SZ|SH)$", "", regex=True)
                    .str.zfill(6)
                )
                sw_map = (
                    sw.drop_duplicates("股票代码")
                    .set_index("股票代码")["一级行业"]
                )
                catalog["行业"] = catalog["股票代码"].map(sw_map)
            else:
                catalog["行业"] = None
        except Exception as e:
            logger.warning("申万行业映射加载失败，行业列置空: %s", e)
            catalog["行业"] = None

        logger.info(f"全主板检索目录构建完成: {len(catalog)} 条 from {pe_path.name}")
        return catalog

    def search(self, query: str, limit: int = 15) -> list[dict]:
        """
        检索全 A 股目录

        纯数字输入按代码前缀匹配；否则按名称子串匹配。
        本地目录查无且输入为合法 6 位主板代码时，兜底调单股接口解析名称。

        Returns:
            [{"code", "name", "exchange", "industry", "pe", "pb",
              "supported", "unsupported_reason"}]，supported=false 的非主板项排最后
        """
        query = (query or "").strip()
        if not query:
            return []

        rows: list[dict] = []
        matched_df = pd.DataFrame()
        try:
            catalog = self._catalog.get(self._catalog_signature)
        except Exception as e:
            logger.error("检索目录加载失败: %s", e)
            catalog = None

        if catalog is not None and not catalog.empty:
            if query.isdigit() and len(query) <= 6:
                matched_df = catalog[catalog["股票代码"].str.startswith(query)]
            else:
                matched_df = catalog[catalog["股票名称"].str.contains(query, regex=False)]

            # 精确代码命中置顶，其余按代码升序
            if not matched_df.empty:
                exact = matched_df["股票代码"] == (query.zfill(6) if query.isdigit() else "")
                matched_df = pd.concat(
                    [matched_df[exact], matched_df[~exact].sort_values("股票代码")],
                    ignore_index=True,
                ).head(limit)

        # 兜底：目录查无 + 合法主板 6 位代码 → 单股接口解析（避免刚上市/快照滞后股票搜不到）
        if matched_df.empty and query.isdigit() and len(query) == 6 and is_main_board(query):
            fallback = self._fetch_single_stock(query)
            if fallback is not None:
                rows.append(fallback)

        for _, row in matched_df.iterrows():
            code = str(row["股票代码"]).zfill(6)
            pe = row.get("PE")
            pb = row.get("PB")
            industry = row.get("行业")
            rows.append({
                "code": code,
                "name": str(row.get("股票名称") or ""),
                "exchange": get_exchange(code),
                "industry": str(industry) if industry is not None and pd.notna(industry) else None,
                "pe": float(pe) if pd.notna(pe) else None,
                "pb": float(pb) if pd.notna(pb) else None,
                "supported": is_main_board(code),
                "unsupported_reason": None if is_main_board(code) else unsupported_reason(code),
            })

        # 非主板排最后（主板项优先展示）
        rows.sort(key=lambda r: (not r["supported"], r["code"]))
        return rows[:limit]

    def _fetch_single_stock(self, code: str) -> Optional[dict]:
        """单股兜底查询（akshare 东财个股信息），失败返回骨架行不抛错。"""
        try:
            import akshare as ak
            info = ak.stock_individual_info_em(symbol=code)
            if info is None or info.empty:
                return None
            kv = dict(zip(info["item"].astype(str), info["value"]))
            name = str(kv.get("股票简称") or "")
            industry = str(kv.get("行业")) if kv.get("行业") is not None else None
            return {
                "code": code,
                "name": name,
                "exchange": get_exchange(code),
                "industry": industry,
                "pe": None,
                "pb": None,
                "supported": True,
                "unsupported_reason": None,
            }
        except Exception as e:
            logger.warning(f"{code}: 单股兜底查询失败: {e}")
            return None


# 全局单例
_market_search_service: MarketSearchService | None = None


def get_market_search_service() -> MarketSearchService:
    """获取检索服务单例"""
    global _market_search_service
    if _market_search_service is None:
        _market_search_service = MarketSearchService()
    return _market_search_service
