"""
MarketSearchService 单元测试
覆盖：目录构建、代码前缀/名称匹配、主板判定与不支持原因、单股兜底
"""
import pandas as pd
import pytest

import src.services.pe_service as pe_service_mod
from src.services import market_search_service as mss


@pytest.fixture
def pe_csv(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """patch PEDataService 的快照路径为 tmp CSV"""
    p = tmp_path / "PE数据.csv"
    df = pd.DataFrame({
        "日期": ["2026-12"] * 5,
        "股票代码": ["600519", "000858", "300750", "688981", "601318"],
        "股票名称": ["贵州茅台", "五粮液", "宁德时代", "中芯国际", "中国平安"],
        "PE": [20.0, 15.0, 30.0, None, 10.0],
        "PB": [5.0, 3.0, 8.0, None, 1.5],
        "总市值": [1.0] * 5,
    })
    df.to_csv(p, index=False, encoding="utf-8-sig")

    class FakePE:
        PE_CSV_FILE = p

    monkeypatch.setattr(pe_service_mod, "PEDataService", lambda date_str=None: FakePE())
    return p


@pytest.fixture
def sw_csv(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """patch 申万映射 aux 文件路径"""
    p = tmp_path / "个股申万行业映射_2026Q4.csv"
    df = pd.DataFrame({
        "股票代码": ["600519.SH", "000858.SZ"],
        "一级行业": ["食品饮料", "食品饮料"],
    })
    df.to_csv(p, index=False, encoding="utf-8-sig")
    monkeypatch.setattr(
        mss, "find_latest_aux_file",
        lambda name: p if name == "个股申万行业映射" else None,
    )
    return p


class TestSearch:
    def test_code_prefix_matches_multiple(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        items = svc.search("60")
        codes = [i["code"] for i in items]
        assert "600519" in codes and "601318" in codes

    def test_exact_code_ranked_first(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        items = svc.search("600519")
        assert items[0]["code"] == "600519"
        assert items[0]["name"] == "贵州茅台"
        assert items[0]["pe"] == 20.0

    def test_name_substring_search(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        items = svc.search("茅台")
        assert len(items) == 1
        assert items[0]["code"] == "600519"
        assert items[0]["industry"] == "食品饮料"

    def test_short_prefix_and_leading_zero(self, pe_csv, sw_csv):
        """深市前导零：输入 "0008" 前缀命中 000858"""
        svc = mss.MarketSearchService()
        items = svc.search("0008")
        assert [i["code"] for i in items] == ["000858"]

    def test_no_result_returns_empty(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        assert svc.search("不存在的股票名") == []
        assert svc.search("") == []


class TestMainBoardFlag:
    def test_supported_flags(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        by_code: dict = {}
        for items in (svc.search("0", limit=50), svc.search("3", limit=50), svc.search("6", limit=50)):
            by_code.update({i["code"]: i for i in items})
        assert by_code["600519"]["supported"] is True
        assert by_code["600519"]["unsupported_reason"] is None
        assert by_code["000858"]["supported"] is True
        assert by_code["300750"]["supported"] is False
        assert "创业板" in by_code["300750"]["unsupported_reason"]
        assert by_code["688981"]["supported"] is False
        assert "科创板" in by_code["688981"]["unsupported_reason"]

    def test_non_main_board_sorted_last(self, pe_csv, sw_csv):
        svc = mss.MarketSearchService()
        items = svc.search("6", limit=50)
        supported_flags = [i["supported"] for i in items]
        assert supported_flags == sorted(supported_flags, reverse=True)


class TestFallback:
    def test_main_board_code_fallback_to_single_stock(self, pe_csv, sw_csv, monkeypatch):
        """目录查无 + 合法主板 6 位代码 → 单股兜底解析名称"""
        svc = mss.MarketSearchService()

        def fake_fetch(code):
            return {
                "code": code, "name": "平安银行", "exchange": "深市主板",
                "industry": None, "pe": None, "pb": None,
                "supported": True, "unsupported_reason": None,
            }

        monkeypatch.setattr(svc, "_fetch_single_stock", fake_fetch)
        items = svc.search("000001")
        assert len(items) == 1
        assert items[0]["code"] == "000001"
        assert items[0]["name"] == "平安银行"
        assert items[0]["supported"] is True

    def test_non_main_board_code_no_fallback(self, pe_csv, sw_csv, monkeypatch):
        """非主板代码不做单股兜底（避免为创业板代码发外呼）"""
        svc = mss.MarketSearchService()
        monkeypatch.setattr(
            svc, "_fetch_single_stock",
            lambda code: pytest.fail("不应触发单股兜底"),
        )
        assert svc.search("300001") == []
