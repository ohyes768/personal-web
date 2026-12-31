"""
池外自选股四步增量采集编排

按股执行：股息率 → M120 → 实时价 → 财务指标 → 板块映射，逐步记账
（经 note_step 写入 job['steps']），单步失败不阻断同股后续步骤与其他股票，
可按失败 codes 一键重试补采。

- 股息率步使用 DividendCalculator(strict_dividend_years=False)：
  零分红/缺年分红的主板股正常落盘，来源指数记「自选」，原子 upsert 当月汇总 CSV。
- 财务步直接调 FinancialFetcher.fetch_batch，天然绕过 /financial/refresh 的 90 天节流。
- PE/PB、申万行业、股东户数本来就是全 A 股表，按代码关联自动生效，无需重拉。
"""
import time
from typing import Callable

import pandas as pd

from src.api.helpers.aux_data import aux_file_path
from src.data.models import StockBasicInfo
from src.utils.atomic_file import atomic_csv
from src.utils.helpers import (
    CODE_DTYPE,
    get_current_date_dir,
    get_csv_write_lock,
    get_exchange,
    upsert_csv_row,
)
from src.utils.logger import setup_logger

logger = setup_logger(__name__)

# job['steps'][code] 的步骤键（顺序即执行顺序）
STEP_KEYS = ("dividend", "m120", "realtime", "financial", "board")

DIVIDEND_CSV = "近3年股息率汇总.csv"
FINANCIAL_AUX = "财务指标汇总"


class CustomIngestService:
    """自选股增量采集编排器（无状态，逐次调用）"""

    def run_batch(
        self,
        codes: list[str],
        job_id: str,
        note_step: Callable[[str, str, str], None],
        progress: Callable[[str, bool], None],
        on_data_changed: Callable[[], None],
    ) -> None:
        """
        逐股执行四步采集（供 RefreshJobManager 的 worker 线程调用）

        Args:
            codes: 6 位股票代码列表
            job_id: 关联的刷新任务 ID（分步状态写入 job['steps']）
            note_step: (code, step, state) 记账回调
            progress: (code, success) 每股结束回调；success = 全部步骤成功
            on_data_changed: 当月汇总 CSV 更新后的缓存失效回调
        """
        from src.core import DividendCalculator
        from src.data.board_fetcher import BoardMappingFetcher
        from src.data.financial_fetcher import FinancialFetcher
        from src.services.custom_stocks_service import CustomStocksService
        from src.services.m120_service import M120Service

        date_str = get_current_date_dir()
        calculator = DividendCalculator(fhps_fetcher=None)
        m120 = M120Service()
        board_fetcher = BoardMappingFetcher()
        financial_fetcher = FinancialFetcher()
        custom_svc = CustomStocksService.get_instance()

        total = len(codes)
        for idx, raw_code in enumerate(codes, start=1):
            code = str(raw_code).zfill(6)
            item = custom_svc.item(code) or {}
            logger.info(
                f"[custom_ingest {idx}/{total}] 开始采集 {code} "
                f"{item.get('name') or ''}"
            )

            step_results: dict[str, bool] = {}
            for step in STEP_KEYS:
                note_step(code, step, "running")
                try:
                    if step == "dividend":
                        ok = self._step_dividend(
                            code, date_str, calculator, custom_svc, on_data_changed
                        )
                    elif step == "m120":
                        ok = m120.update_m120_data([code], show_progress=False) > 0
                    elif step == "realtime":
                        ok = m120.update_realtime_prices([code], show_progress=False) > 0
                    elif step == "financial":
                        ok = self._step_financial(code, financial_fetcher)
                    elif step == "board":
                        ok = bool(board_fetcher.update_by_codes([code], show_progress=False))
                    else:  # pragma: no cover - STEP_KEYS 已穷举
                        ok = False
                except Exception as e:
                    logger.exception(f"[custom_ingest] {code} 步骤 {step} 异常: {e}")
                    ok = False
                note_step(code, step, "succeeded" if ok else "failed")
                step_results[step] = ok

            # 单步失败不阻断其他步骤与其他股票；具体缺失步骤已写进 job['steps'][code]
            progress(code, all(step_results.values()))
            if idx < total:
                time.sleep(1.0)  # 股间节流，避免行情/财报接口限流

    # ========== 单步实现 ==========

    def _step_dividend(
        self,
        code: str,
        date_str: str,
        calculator,
        custom_svc,
        on_data_changed: Callable[[], None],
    ) -> bool:
        """股息率步：宽松模式计算并原子 upsert 当月汇总 CSV。"""
        item = custom_svc.item(code) or {}
        stock = StockBasicInfo(
            code=code,
            name=str(item.get("name") or ""),
            exchange=get_exchange(code),
            source_index="自选",
            dividend_count=0,
        )
        result = calculator.calculate_stock(stock, strict_dividend_years=False)
        if result is None:
            logger.warning(f"[custom_ingest] {code}: 股息率计算失败（行情不可得）")
            return False
        if upsert_csv_row(result.to_dict(), DIVIDEND_CSV, date_str):
            on_data_changed()
            return True
        logger.warning(f"[custom_ingest] {code}: 汇总 CSV upsert 失败")
        return False

    def _step_financial(self, code: str, fetcher) -> bool:
        """财务指标步：单股拉取并合并写回季度 aux 文件（绕过 90 天节流）。"""
        write_path = aux_file_path(FINANCIAL_AUX)
        existing = (
            pd.read_csv(write_path, encoding="utf-8-sig", dtype=CODE_DTYPE)
            if write_path.exists()
            else pd.DataFrame()
        )

        def on_batch(df_batch: pd.DataFrame):
            nonlocal existing
            new_codes = set(df_batch["股票代码"].astype(str).str.zfill(6))
            if not existing.empty and "股票代码" in existing.columns:
                existing = existing[
                    ~existing["股票代码"].astype(str).str.zfill(6).isin(new_codes)
                ]
            merged = pd.concat([existing, df_batch], ignore_index=True)
            merged["股票代码"] = merged["股票代码"].astype(str).str.zfill(6)
            merged = merged.drop_duplicates("股票代码", keep="last")
            with get_csv_write_lock(FINANCIAL_AUX + ".csv"):
                atomic_csv(merged, write_path)
            existing = merged

        result_df = fetcher.fetch_batch(
            [code], delay=0.3, show_progress=False, batch_size=1, on_batch=on_batch
        )
        if result_df is None or result_df.empty:
            return False
        got = code in result_df["股票代码"].astype(str).str.zfill(6).tolist()
        if not got:
            logger.warning(f"[custom_ingest] {code}: 财务指标拉取返回空")
        return got
