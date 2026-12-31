"""
GET /dividend/status 的 needs_update 行为测试

覆盖 FR-1：删 or not holdings_complete 后，主按钮 needs_update 不再受持仓覆盖度影响。
旧 commit 423d2fe 临时把 holdings_complete 加进 needs_update，本任务取消该绑定。
持仓覆盖度由 /dividend/index-holdings/refresh 单指数重试入口负责。
"""
import sys
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, "src")

from src.api import routes as routes_module
from src.data.fetcher import ALL_DIVIDEND_INDEXES
from src.utils import helpers


# 全部红利指数（与 fetcher.py 的 ALL_DIVIDEND_INDEXES 对齐）
ALL_INDEX_CODES = list(ALL_DIVIDEND_INDEXES.keys())
MISSING_INDEX = "931468"  # 模拟"单指数刷新挂了一只"
PRESENT_INDEXES = [c for c in ALL_INDEX_CODES if c != MISSING_INDEX]


@pytest.fixture
def fake_data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """把 DATA_DIR/LOGS_DIR 重定向到 tmp，避免触碰生产 data/"""
    project_root = tmp_path / "fake_project"
    project_root.mkdir()
    monkeypatch.setattr(helpers, "PROJECT_ROOT", project_root)
    fake_data = project_root / "data"
    fake_data.mkdir()
    monkeypatch.setattr(helpers, "DATA_DIR", fake_data)
    monkeypatch.setattr(helpers, "LOGS_DIR", project_root / "logs")
    # routes.py 顶部 from src.utils.helpers import save_csv_data, DATA_DIR, ...
    monkeypatch.setattr(routes_module, "DATA_DIR", fake_data)
    return fake_data


@pytest.fixture
def fixed_date_str(monkeypatch: pytest.MonkeyPatch) -> str:
    """固定 get_current_date_dir 返回 '2026-08'，避免受系统时间影响

    注意：routes.py::get_dividend_status 函数内 `from src.utils.helpers import ... get_current_date_dir`
    是函数级 import；这里 patch helpers 模块层的同名函数即可。
    """
    monkeypatch.setattr(helpers, "get_current_date_dir", lambda: "2026-08")
    return "2026-08"


@pytest.fixture
def client(fake_data_dir: Path, fixed_date_str: str, tmp_path: Path) -> TestClient:
    """TestClient 走 lifespan（lifespan 内各服务初始化都会失败 CSV 检查但不会抛错）

    CustomStocksService 同样先 reset 再注入 tmp 实例：
    避免懒加载单例读写真实 backend/dividend-select/data/custom_stocks.json。
    """
    from src.main import app
    from src.services.custom_stocks_service import CustomStocksService

    CustomStocksService._instance = None
    CustomStocksService._instance = CustomStocksService(file_path=tmp_path / "custom_stocks.json")

    with TestClient(app) as c:
        yield c

    CustomStocksService._instance = None


def _write_csv(path: Path, df: pd.DataFrame) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(path, index=False, encoding="utf-8-sig")


def _make_holdings_csv(present_indexes: list[str], stocks_per_index: int = 5) -> pd.DataFrame:
    """构造 holdings CSV：每个指数贡献 stocks_per_index 个 stock code"""
    rows = []
    for code in present_indexes:
        for i in range(stocks_per_index):
            stock_code = f"{100000 + i:06d}"
            rows.append({
                "交易所": "沪市主板",
                "股票代码": stock_code,
                "股票名称": f"测试股票{i}",
                "来源指数": f"指数{code}",
                "来源指数代码": code,
            })
    return pd.DataFrame(rows)


class TestNeedsUpdateNoHoldingsOverride:
    """FR-1 测试：completed == target 时，即使持仓覆盖度不全，needs_update 也应为 False"""

    def test_needs_update_false_when_completed_equals_target_but_one_index_missing(
        self, client: TestClient, fake_data_dir: Path, fixed_date_str: str
    ):
        """持仓缺一只指数（931468）+ completed == target 都满足

        旧逻辑：needs_update = completed < target or not holdings_complete
             = False or True = True  ❌
        新逻辑：needs_update = completed < target
             = False                ✅
        """
        # 1. 准备汇总 CSV：144 行
        yield_codes = [f"{100000 + i:06d}" for i in range(144)]
        dividend_df = pd.DataFrame({"股票代码": yield_codes})
        _write_csv(
            fake_data_dir / fixed_date_str / f"近3年股息率汇总_{fixed_date_str}.csv",
            dividend_df,
        )

        # 2. 准备 持仓 CSV：缺失 931468（7/8 指数）+ 一些 stock 列（行数不影响 completed_count）
        holdings_df = _make_holdings_csv(PRESENT_INDEXES, stocks_per_index=5)
        _write_csv(
            fake_data_dir / fixed_date_str / f"红利指数持仓汇总_{fixed_date_str}.csv",
            holdings_df,
        )

        # 3. 准备 prefilter CSV：144 行 = target_count
        prefilter_df = pd.DataFrame({"股票代码": yield_codes})
        _write_csv(
            fake_data_dir / fixed_date_str / f"prefilter_stock_list_{fixed_date_str}.csv",
            prefilter_df,
        )

        # 触发
        resp = client.get("/api/dividend/dividend/status")
        assert resp.status_code == 200, resp.text
        data = resp.json()

        # 核心验证：needs_update 由对比 1 决定，不受 holdings_complete 影响
        assert data["needs_update"] is False, (
            f"FR-1 修复后，completed={data['completed_count']} "
            f"target={data['target_count']}，持仓缺一只指数不影响 needs_update，"
            f"实际 {data['needs_update']}"
        )
        assert data["completed_count"] == data["target_count"] == 144

        # 持仓覆盖度仍正确报告（这是给 IndexStatusPopover 用的，不该失效）
        assert data["holdings_status"]["holdings_complete"] is False
        assert MISSING_INDEX in data["holdings_status"]["missing_index_codes"]

    def test_needs_update_true_when_completed_below_target_holdings_complete(
        self, client: TestClient, fake_data_dir: Path, fixed_date_str: str
    ):
        """completed < target + 持仓齐：needs_update 应为 True（基本对照）"""
        # 汇总 100 行，prefilter 144 行 → completed < target → needs_update=True
        yield_codes = [f"{100000 + i:06d}" for i in range(100)]
        _write_csv(
            fake_data_dir / fixed_date_str / f"近3年股息率汇总_{fixed_date_str}.csv",
            pd.DataFrame({"股票代码": yield_codes}),
        )

        # 持仓齐全（8/8）
        holdings_df = _make_holdings_csv(ALL_INDEX_CODES, stocks_per_index=5)
        _write_csv(
            fake_data_dir / fixed_date_str / f"红利指数持仓汇总_{fixed_date_str}.csv",
            holdings_df,
        )

        prefilter_df = pd.DataFrame({"股票代码": [f"{200000 + i:06d}" for i in range(144)]})
        _write_csv(
            fake_data_dir / fixed_date_str / f"prefilter_stock_list_{fixed_date_str}.csv",
            prefilter_df,
        )

        resp = client.get("/api/dividend/dividend/status")
        assert resp.status_code == 200
        data = resp.json()
        assert data["needs_update"] is True
        # 口径变更（池外自选股任务）：completed_count 只统计「目标内」已完成代码。
        # 本场景汇总 CSV 与 prefilter 代码完全不相交 → 目标内完成数 = 0；
        # needs_update=True 的主断言语义不变。
        assert data["completed_count"] == 0
        assert data["target_count"] == 144
        assert data["holdings_status"]["holdings_complete"] is True

    def test_holdings_status_parses_comma_joined_multi_index_codes(
        self, client: TestClient, fake_data_dir: Path, fixed_date_str: str
    ):
        """汇总 CSV 的「来源指数代码」为逗号拼接多值时，status 仍能准确识别所有已覆盖指数"""
        _write_csv(
            fake_data_dir / fixed_date_str / f"近3年股息率汇总_{fixed_date_str}.csv",
            pd.DataFrame({"股票代码": ["600000"]}),
        )
        # 一只股票同时归属全部指数（逗号拼接）
        holdings_df = pd.DataFrame([{
            "交易所": "沪市主板",
            "股票代码": "600000",
            "股票名称": "浦发银行",
            "来源指数": ", ".join(ALL_DIVIDEND_INDEXES.values()),
            "来源指数代码": ",".join(ALL_INDEX_CODES),
            "纳入指数数量": len(ALL_INDEX_CODES),
        }])
        _write_csv(
            fake_data_dir / fixed_date_str / f"红利指数持仓汇总_{fixed_date_str}.csv",
            holdings_df,
        )
        _write_csv(
            fake_data_dir / fixed_date_str / f"prefilter_stock_list_{fixed_date_str}.csv",
            pd.DataFrame({"股票代码": ["600000"]}),
        )

        resp = client.get("/api/dividend/dividend/status")
        assert resp.status_code == 200
        hs = resp.json()["holdings_status"]
        assert hs["holdings_complete"] is True
        assert hs["actual_index_count"] == len(ALL_INDEX_CODES)
        assert hs["missing_index_codes"] == []


class TestCustomStocksMergedIntoTarget:
    """池外自选股并入 target 口径：target = prefilter ∪ custom_stocks.json"""

    def _write_prefilter(self, fake_data_dir: Path, date_str: str, codes: list[str]) -> None:
        _write_csv(
            fake_data_dir / date_str / f"prefilter_stock_list_{date_str}.csv",
            pd.DataFrame({"股票代码": codes}),
        )

    def test_custom_codes_extend_target_and_pending(
        self, client: TestClient, fake_data_dir: Path, fixed_date_str: str, tmp_path: Path
    ):
        """自选股 600519（已落盘）+ 000858（未落盘）：

        target = prefilter(1) ∪ custom(2) = 3；
        completed 只统计目标内 → 2（prefilter 股 + 600519）；
        pending = 1（000858）→ needs_update=True。
        """
        _write_csv(
            fake_data_dir / fixed_date_str / f"近3年股息率汇总_{fixed_date_str}.csv",
            pd.DataFrame({"股票代码": ["600000", "600519"]}),
        )
        _write_csv(
            fake_data_dir / fixed_date_str / f"红利指数持仓汇总_{fixed_date_str}.csv",
            _make_holdings_csv(ALL_INDEX_CODES, stocks_per_index=1),
        )
        self._write_prefilter(fake_data_dir, fixed_date_str, ["600000"])

        from src.services.custom_stocks_service import CustomStocksService
        svc = CustomStocksService.get_instance()
        svc.add_batch([
            {"code": "600519", "name": "贵州茅台", "exchange": "沪市主板"},
            {"code": "000858", "name": "五粮液", "exchange": "深市主板"},
        ])

        resp = client.get("/api/dividend/dividend/status")
        assert resp.status_code == 200
        data = resp.json()
        assert data["needs_update"] is True
        assert data["target_count"] == 3
        assert data["completed_count"] == 2
        assert data["pending_count"] == 1

    def test_all_custom_completed_silences_update(
        self, client: TestClient, fake_data_dir: Path, fixed_date_str: str
    ):
        """自选股全部落盘后：target=completed → needs_update=False（不自选股误报）"""
        _write_csv(
            fake_data_dir / fixed_date_str / f"近3年股息率汇总_{fixed_date_str}.csv",
            pd.DataFrame({"股票代码": ["600000", "600519"]}),
        )
        _write_csv(
            fake_data_dir / fixed_date_str / f"红利指数持仓汇总_{fixed_date_str}.csv",
            _make_holdings_csv(ALL_INDEX_CODES, stocks_per_index=1),
        )
        self._write_prefilter(fake_data_dir, fixed_date_str, ["600000"])

        from src.services.custom_stocks_service import CustomStocksService
        CustomStocksService.get_instance().add_batch([
            {"code": "600519", "name": "贵州茅台", "exchange": "沪市主板"},
        ])

        resp = client.get("/api/dividend/dividend/status")
        assert resp.status_code == 200
        data = resp.json()
        assert data["needs_update"] is False
        assert data["target_count"] == 2
        assert data["completed_count"] == 2
