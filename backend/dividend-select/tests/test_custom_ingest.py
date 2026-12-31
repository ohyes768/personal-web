"""
CustomIngestService 单元测试
覆盖：四步增量流水线、零分红主板股落盘、单步失败不阻断且可聚合失败、
      来源指数记「自选」、绕过财务 90 天节流（直接调 fetch_batch）
"""
import pandas as pd
import pytest

import src.core as core_mod
import src.data.board_fetcher as board_mod
import src.data.financial_fetcher as financial_mod
import src.services.m120_service as m120_mod
from pathlib import Path

from src.data.models import StockResult, YearlyDividendData
from src.services import custom_ingest_service as cis
from src.services.custom_stocks_service import CustomStocksService
from src.utils import helpers


@pytest.fixture
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """重定向 DATA_DIR 与当前月，隔离真实 data/"""
    fake_data = tmp_path / "data"
    fake_data.mkdir()
    monkeypatch.setattr(helpers, "DATA_DIR", fake_data)
    monkeypatch.setattr(helpers, "get_current_date_dir", lambda: "2026-08")
    # custom_ingest_service 顶部已绑定原引用，需同步 patch 其命名空间
    monkeypatch.setattr(cis, "get_current_date_dir", lambda: "2026-08")
    return fake_data


@pytest.fixture
def custom_svc(tmp_path: Path) -> CustomStocksService:
    CustomStocksService._instance = None
    svc = CustomStocksService(file_path=tmp_path / "custom_stocks.json")
    CustomStocksService._instance = svc
    yield svc
    CustomStocksService._instance = None


def _make_result(code: str, dividend: float = 0.0) -> StockResult:
    """构造宽松模式结果：零分红也产出完整年度行"""
    r = StockResult(code=code, name="测试股", exchange="沪市主板", source_index="自选")
    for y in (2023, 2024, 2025):
        r.yearly_data[y] = YearlyDividendData(
            year=y, avg_price=10.0, dividend=dividend, dividend_times=0, dividend_yield=0.0
        )
    r.avg_price_3y = 10.0
    r.avg_yield_3y = 0.0
    return r


class FakeCalculator:
    """替身计算器：默认成功产出零分红结果；可按 code 强制失败"""

    fail_codes: set[str] = set()

    def __init__(self, fhps_fetcher=None):
        pass

    def calculate_stock(self, stock, strict_dividend_years: bool = True):
        if stock.code in self.fail_codes:
            return None
        assert strict_dividend_years is False, "自选股必须走宽松模式"
        assert stock.source_index == "自选"
        return _make_result(stock.code)


class FakeM120:
    m120_fail: set[str] = set()
    rt_fail: set[str] = set()

    def __init__(self, date_str=None):
        self.calls: list[tuple[str, list[str]]] = []

    def update_m120_data(self, codes, show_progress=True, on_progress=None):
        self.calls.append(("m120", codes))
        return 0 if codes[0] in self.m120_fail else 1

    def update_realtime_prices(self, codes, show_progress=True):
        self.calls.append(("realtime", codes))
        return 0 if codes[0] in self.rt_fail else 1


class FakeFinancialFetcher:
    fail: set[str] = set()

    def fetch_batch(self, codes, delay=0.5, show_progress=True, batch_size=10,
                    on_batch=None, on_progress=None):
        code = codes[0]
        if code in self.fail:
            return pd.DataFrame()
        df = pd.DataFrame([{"股票代码": code, "ROE": 10.0}])
        if on_batch:
            on_batch(df)
        return df


class FakeBoardFetcher:
    fail: set[str] = set()

    def __init__(self):
        self.calls: list[list[str]] = []

    def update_by_codes(self, codes, show_progress=True):
        self.calls.append(codes)
        return codes[0] not in self.fail


@pytest.fixture
def patched_collectors(monkeypatch: pytest.MonkeyPatch):
    """patch 四个采集器为替身"""
    monkeypatch.setattr(core_mod, "DividendCalculator", FakeCalculator)
    monkeypatch.setattr(m120_mod, "M120Service", FakeM120)
    monkeypatch.setattr(financial_mod, "FinancialFetcher", FakeFinancialFetcher)
    monkeypatch.setattr(board_mod, "BoardMappingFetcher", FakeBoardFetcher)
    # 财务 aux 写盘路径 → tmp
    monkeypatch.setattr(
        cis, "aux_file_path", lambda prefix: helpers.DATA_DIR / f"{prefix}_fake.csv"
    )


def _run(svc, codes, data_dir: Path):
    steps: dict[str, dict[str, str]] = {}
    progress_events: list[tuple[str, bool]] = []
    data_changed: list[bool] = []
    svc.run_batch(
        codes,
        job_id="test-job",
        note_step=lambda c, s, state: steps.setdefault(c, {}).__setitem__(s, state),
        progress=lambda c, ok: progress_events.append((c, ok)),
        on_data_changed=lambda: data_changed.append(True),
    )
    return steps, progress_events, data_changed


class TestRunBatch:
    def test_all_steps_succeed(self, data_dir, custom_svc, patched_collectors):
        custom_svc.add_batch([{"code": "600519", "name": "贵州茅台"}])
        svc = cis.CustomIngestService()

        steps, progress, data_changed = _run(svc, ["600519"], data_dir)

        assert progress == [("600519", True)]
        assert data_changed, "股息率 upsert 成功应触发缓存失效"
        assert set(steps["600519"].values()) == {"succeeded"}
        assert set(steps["600519"].keys()) == set(cis.STEP_KEYS)

        # 零分红主板股成功落盘（upsert 按来源指数=自选 写入当月 CSV）
        csv_file = data_dir / "2026-08" / "近3年股息率汇总_2026-08.csv"
        assert csv_file.exists()
        df = pd.read_csv(csv_file, dtype={"股票代码": str})
        row = df[df["股票代码"] == "600519"].iloc[0]
        assert row["来源指数"] == "自选"
        assert float(row["2025年分红(元/股)"]) == 0.0

    def test_single_step_failure_does_not_block_rest(self, data_dir, custom_svc, patched_collectors):
        """M120 步失败：后续 realtime/financial/board 仍执行，progress=False"""
        FakeM120.m120_fail = {"600519"}
        try:
            custom_svc.add_batch([{"code": "600519", "name": "贵州茅台"}])
            svc = cis.CustomIngestService()
            steps, progress, data_changed = _run(svc, ["600519"], data_dir)

            assert progress == [("600519", False)]
            assert steps["600519"]["m120"] == "failed"
            assert steps["600519"]["realtime"] == "succeeded"
            assert steps["600519"]["financial"] == "succeeded"
            assert steps["600519"]["board"] == "succeeded"
            # dividend 步照常落盘
            csv_file = data_dir / "2026-08" / "近3年股息率汇总_2026-08.csv"
            assert csv_file.exists()
        finally:
            FakeM120.m120_fail = set()

    def test_multi_stock_isolated_failures(self, data_dir, custom_svc, patched_collectors):
        """一只股 dividend 失败不影响另一只成功，进度逐股上报"""
        FakeCalculator.fail_codes = {"000858"}
        try:
            custom_svc.add_batch([
                {"code": "600519", "name": "贵州茅台"},
                {"code": "000858", "name": "五粮液"},
            ])
            svc = cis.CustomIngestService()
            steps, progress, _ = _run(svc, ["600519", "000858"], data_dir)

            by_code = dict(progress)
            assert by_code["600519"] is True
            assert by_code["000858"] is False
            assert steps["000858"]["dividend"] == "failed"
            # 失败股的其他步仍尝试（financial/board 有调用记录）
            assert steps["000858"]["board"] == "succeeded"
        finally:
            FakeCalculator.fail_codes = set()

    def test_financial_failure_recorded(self, data_dir, custom_svc, patched_collectors):
        FakeFinancialFetcher.fail = {"600519"}
        try:
            custom_svc.add_batch([{"code": "600519", "name": "贵州茅台"}])
            svc = cis.CustomIngestService()
            steps, progress, _ = _run(svc, ["600519"], data_dir)
            assert steps["600519"]["financial"] == "failed"
            assert steps["600519"]["board"] == "succeeded"
        finally:
            FakeFinancialFetcher.fail = set()
