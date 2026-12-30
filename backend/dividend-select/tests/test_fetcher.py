"""
IndexHoldingsFetcher 单元测试

覆盖 fhps prefilter 行为（方案 A）：
- excludes_no_dividend_codes: 持仓含 600123, fhps 索引不含 → 600123 被排除
- includes_dividend_codes: 持仓含 601318, fhps 索引含 → 601318 保留
- skipped_when_fhps_none: fhps_fetcher=None → stock_list 与原逻辑一致
- preserves_min_dividend_count: prefilter 跟 min_dividend_count 是 AND，不互相覆盖
"""
import sys
from unittest.mock import patch, MagicMock

import pandas as pd
import pytest

# 阻止 src 包下 __init__.py 触发 akshare 拉取（main 包 __init__ 行为）
# sys.path 在 conftest 缺失的情况下，需要在 import 前设置
sys.path.insert(0, "src")

from src.data.fetcher import IndexHoldingsFetcher, _tiered_dividend_threshold  # noqa: E402


class FakeFHPSFetcher:
    """最小可用的 FHPSFetcher 替身：只暴露 _indexed 字典"""

    def __init__(self, codes: list[str]):
        # 索引 key 用 zfill(6) str，跟 FHPSFetcher._build_index 行为一致
        self._indexed = {code: pd.DataFrame() for code in codes}


@pytest.fixture
def holdings_df():
    """3 只主板股票：600123/601318/000001"""
    return pd.DataFrame({
        "股票代码": ["600123", "601318", "000001"],
        "股票名称": ["兰花科创", "中国平安", "平安银行"],
        "交易所": ["SH", "SH", "SZ"],
        "来源指数": ["中证红利", "中证红利", "中证红利"],
    })


@pytest.fixture
def dividend_df():
    """3 只股票，分红次数都 > 5
    真实生产 dividend_df 由 fetcher.py Step 2 构造，包含"股票名称/交易所/来源指数/上市日期"列
    （用于最后构造 StockBasicInfo + 分层阈值）。mock 路径要复现这个 schema。
    上市日期：600123 十年老股、601318 老股、000001 次新股（≤5年）
    """
    return pd.DataFrame({
        "股票代码": ["600123", "601318", "000001"],
        "股票名称": ["兰花科创", "中国平安", "平安银行"],
        "交易所": ["SH", "SH", "SZ"],
        "来源指数": ["中证红利", "中证红利", "中证红利"],
        "分红次数": [10, 15, 12],
        "上市日期": ["2015-06-01", "1991-04-03", "2022-08-15"],
    })


@pytest.fixture
def mock_csv(holdings_df, dividend_df):
    """mock load_csv_data 按调用顺序返回：先 holdings, 再 dividend"""
    # 按调用顺序返回：fetcher.py 实际只调 load_csv_data 两次（持仓/分红次数），
    # 用 side_effect 列表比字符串匹配更稳
    with patch("src.data.fetcher.load_csv_data") as mock_load, \
         patch("src.data.fetcher.save_csv_data", return_value=True):
        mock_load.side_effect = [holdings_df, dividend_df]
        yield mock_load


class TestIndexHoldingsFetcherPrefilter:
    """IndexHoldingsFetcher prefilter 行为测试"""

    def test_prefilter_excludes_no_dividend_codes(self, mock_csv, caplog):
        """持仓含 600123, fhps 索引不含 → 600123 被排除"""
        # fhps 索引只含 601318/000001，600123 不在
        fake_fhps = FakeFHPSFetcher(codes=["601318", "000001"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        result = fetcher.get_stock_list(min_dividend_count=5, date_str="2026-06")

        codes = [s.code for s in result]
        assert "600123" not in codes, f"600123 (无 2025 分红) 应被 prefilter 排除，实际 codes={codes}"
        assert "601318" in codes
        assert "000001" in codes
        assert len(result) == 2

    def test_prefilter_includes_dividend_codes(self, mock_csv):
        """持仓含 601318, fhps 索引含 → 601318 保留"""
        fake_fhps = FakeFHPSFetcher(codes=["601318"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        result = fetcher.get_stock_list(min_dividend_count=5, date_str="2026-06")

        codes = [s.code for s in result]
        assert "601318" in codes, f"601318 应被保留，实际 codes={codes}"
        assert "600123" not in codes
        assert "000001" not in codes
        assert len(result) == 1

    def test_prefilter_skipped_when_fhps_none(self, mock_csv):
        """fhps_fetcher=None → 跳过 prefilter, 返回原 stock_list"""
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=None)

        result = fetcher.get_stock_list(min_dividend_count=5, date_str="2026-06")

        # 全部 3 只都保留（不预筛）
        codes = [s.code for s in result]
        assert "600123" in codes
        assert "601318" in codes
        assert "000001" in codes
        assert len(result) == 3

    def test_prefilter_preserves_min_dividend_count(self, mock_csv):
        """prefilter 跟分层阈值是 AND，不互相覆盖（base_threshold 控制老股票档）"""
        # 600123(>10年) 分红次数=10, 601318(>10年) 分红次数=15, 000001(≤5年) 分红次数=12
        # base_threshold=11 → 600123 被排除（10 ≤ 11），601318 保留
        # 000001 是次新股走 ≤5年档阈值 4，12 > 4 → 保留（不受 base_threshold=11 影响）
        fake_fhps = FakeFHPSFetcher(codes=["600123", "601318", "000001"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        result = fetcher.get_stock_list(min_dividend_count=11, date_str="2026-06")

        codes = [s.code for s in result]
        # 600123 >10年档 阈值=11，分红次数=10 ≤ 11 → 排除
        assert "600123" not in codes, f"600123 分红次数=10 应被 base_threshold=11 排除"
        # 000001 ≤5年档 阈值=4，分红次数=12 → 保留
        assert "000001" in codes
        # 601318 >10年档 阈值=11，分红次数=15 → 保留
        assert "601318" in codes
        assert len(result) == 2


class TestTieredDividendThreshold:
    """分层阈值：累计分红次数对次新股不公平，按上市年限归一化

    ≤5年 → ≥4次；5~10年 → ≥8次；>10年/日期缺失 → base_threshold
    （动机：中国海油上市3年累计7次、中国移动8次，原统一阈值10把它们刷掉）
    """


    def test_young_stock_low_threshold(self):
        assert _tiered_dividend_threshold(3.2, 10) == 4

    def test_mid_stock_mid_threshold(self):
        assert _tiered_dividend_threshold(7.0, 10) == 8

    def test_senior_stock_base_threshold(self):
        assert _tiered_dividend_threshold(15.0, 10) == 10

    def test_boundary_5_years(self):
        # 恰好 5 年归次新档，10 年归中档
        assert _tiered_dividend_threshold(5.0, 10) == 4
        assert _tiered_dividend_threshold(10.0, 10) == 8

    def test_missing_listing_date_falls_back_to_base(self):
        # NaN（上市日期缺失）→ 老标准兜底，偏严不偏松
        assert _tiered_dividend_threshold(float("nan"), 10) == 10

    def test_base_threshold_respected_for_senior(self):
        assert _tiered_dividend_threshold(20.0, 15) == 15


class TestTieredFilterIntegration:
    """分层阈值在 get_stock_list 中的集成行为"""

    def test_young_stock_with_few_dividends_passes(
        self, holdings_df
    ):
        """次新股（≤5年）分红 7 次：老标准 >10 会刷掉，分层后保留（复现中国海油案例）"""
        dividend_df = pd.DataFrame({
            "股票代码": ["600938"],
            "股票名称": ["中国海油"],
            "交易所": ["SH"],
            "来源指数": ["中证红利"],
            "分红次数": [7],
            "上市日期": ["2022-04-21"],
        })
        fake_fhps = FakeFHPSFetcher(codes=["600938"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        with patch("src.data.fetcher.load_csv_data") as mock_load, \
             patch("src.data.fetcher.save_csv_data", return_value=True):
            mock_load.side_effect = [holdings_df, dividend_df]
            result = fetcher.get_stock_list(min_dividend_count=10, date_str="2026-12")

        codes = [s.code for s in result]
        assert "600938" in codes, "次新股分红7次应被 ≤5年档阈值4 保留"

    def test_young_stock_with_too_few_dividends_excluded(
        self, holdings_df
    ):
        """次新股分红 3 次：低于 ≤5年档阈值 4 → 排除"""
        dividend_df = pd.DataFrame({
            "股票代码": ["601083"],
            "股票名称": ["锦江航运"],
            "交易所": ["SH"],
            "来源指数": ["中证红利"],
            "分红次数": [3],
            "上市日期": ["2023-08-03"],
        })
        fake_fhps = FakeFHPSFetcher(codes=["601083"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        with patch("src.data.fetcher.load_csv_data") as mock_load, \
             patch("src.data.fetcher.save_csv_data", return_value=True):
            mock_load.side_effect = [holdings_df, dividend_df]
            result = fetcher.get_stock_list(min_dividend_count=10, date_str="2026-12")

        codes = [s.code for s in result]
        assert "601083" not in codes, "次新股分红3次应被 ≤5年档阈值4 排除"

    def test_missing_listing_date_column_uses_base_threshold(
        self, holdings_df
    ):
        """旧版 CSV 无上市日期列 → 全部按 base_threshold 兜底（向后兼容）"""
        dividend_df = pd.DataFrame({
            "股票代码": ["600123"],
            "股票名称": ["兰花科创"],
            "交易所": ["SH"],
            "来源指数": ["中证红利"],
            "分红次数": [10],
        })
        fake_fhps = FakeFHPSFetcher(codes=["600123"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        with patch("src.data.fetcher.load_csv_data") as mock_load, \
             patch("src.data.fetcher.save_csv_data", return_value=True):
            mock_load.side_effect = [holdings_df, dividend_df]
            # base=10 → 10 > 10 为 False → 排除（与老行为一致）
            result = fetcher.get_stock_list(min_dividend_count=10, date_str="2026-12")
        assert len(result) == 0
        # base=9 → 10 > 9 → 保留
        with patch("src.data.fetcher.load_csv_data") as mock_load, \
             patch("src.data.fetcher.save_csv_data", return_value=True):
            mock_load.side_effect = [holdings_df, dividend_df]
            result = fetcher.get_stock_list(min_dividend_count=9, date_str="2026-12")
        assert len(result) == 1


class TestDividendCountAlwaysFresh:
    """修"本地 dividend_count cache 只有 133 条就漏股票"的 bug

    use_local=False（生产默认）：永远从 akshare 拉全市场 dividend_count，
    写盘覆盖本地 cache；无论本地 CSV 存在与否。
    """

    def test_normal_mode_calls_akshare_even_when_local_cache_exists(
        self, holdings_df, dividend_df
    ):
        """production：use_local=False 调 akshare 拉全市场 dividend_count，
        即使本地 dividend_count CSV 已存在也不读它"""
        fake_fhps = FakeFHPSFetcher(codes=["600123", "601318", "000001"])
        fetcher = IndexHoldingsFetcher(use_local=False, fhps_fetcher=fake_fhps)

        with patch("src.data.fetcher.load_csv_data", side_effect=[holdings_df, dividend_df]) as mock_load, \
             patch("src.data.fetcher.save_csv_data") as mock_save, \
             patch.object(fetcher, "fetch_all_dividend_counts") as mock_fetch:
            # akshare 返回全市场 3 只都高分红
            mock_fetch.return_value = {"600123": 100, "601318": 100, "000001": 100}
            result = fetcher.get_stock_list(min_dividend_count=5, date_str="2026-06")

            # 关键契约：use_local=False 模式必调 akshare（即使本地 cache 存在）
            mock_fetch.assert_called_once()
            # akshare 拉全市场，写盘覆盖本地 CSV
            mock_save.assert_called_once()
            # 返回全部 3 只（akshare 全市场覆盖）
            assert len(result) == 3
            # 注意：load_csv_data 被调 1 次（只读 holdings），dividend_df 是 step 2 不读本地 cache 的证明

    def test_use_local_true_still_skips_akshare(self, mock_csv):
        """回归保护：use_local=True 模式仍 trust 本地 cache 不调 akshare"""
        fake_fhps = FakeFHPSFetcher(codes=["600123", "601318", "000001"])
        fetcher = IndexHoldingsFetcher(use_local=True, fhps_fetcher=fake_fhps)

        with patch.object(fetcher, "fetch_all_dividend_counts") as mock_fetch:
            result = fetcher.get_stock_list(min_dividend_count=5, date_str="2026-06")

            # use_local=True：不调 akshare
            mock_fetch.assert_not_called()
            # 返回 dividend_df 里的 3 只（mock_csv fixture 提供的本地数据）
            assert len(result) == 3


class TestIndexConfigAndMultiIndexMerge:
    """红利指数配置准确性、多指数聚合保留完整来源、单指数刷新与精确筛选测试"""

    def test_dividend_index_codes_and_names(self):
        from src.data.fetcher import DIVIDEND_INDEXES, ALT_API_INDEXES

        # 修正后的名称 & 补入的真正红利低波与国企红利
        assert DIVIDEND_INDEXES["000824"] == "中证国企红利"
        assert DIVIDEND_INDEXES["000825"] == "中证央企红利"
        assert DIVIDEND_INDEXES["H30269"] == "红利低波"
        assert DIVIDEND_INDEXES["930955"] == "红利低波100"
        assert DIVIDEND_INDEXES["H30089"] == "红利潜力"
        # 深证红利留在 ALT_API_INDEXES
        assert ALT_API_INDEXES == {"399324": "深证红利"}

    def test_fetch_all_holdings_preserves_all_source_indexes(self):
        """同一股票属于多个红利指数时，来源指数与来源指数代码完整拼接保留"""
        fetcher = IndexHoldingsFetcher(use_local=False)

        fake_by_index = {
            "000922": pd.DataFrame({"股票代码": ["601088", "600036"], "股票名称": ["中国神华", "招商银行"]}),
            "H30269": pd.DataFrame({"股票代码": ["601088", "601988"], "股票名称": ["中国神华", "中国银行"]}),
            "930955": pd.DataFrame({"股票代码": ["601088"], "股票名称": ["中国神华"]}),
        }

        with patch.object(fetcher, "fetch_index_holdings", side_effect=lambda code: fake_by_index.get(code)), \
             patch("src.data.fetcher.time.sleep"):
            result = fetcher.fetch_all_holdings()

        shenhua = result[result["股票代码"] == "601088"].iloc[0]
        assert shenhua["纳入指数数量"] == 3
        assert shenhua["来源指数"] == "中证红利, 红利低波, 红利低波100"
        assert shenhua["来源指数代码"] == "000922,H30269,930955"

        cmb = result[result["股票代码"] == "600036"].iloc[0]
        assert cmb["纳入指数数量"] == 1
        assert cmb["来源指数"] == "中证红利"
        assert cmb["来源指数代码"] == "000922"

    def test_replace_one_holdings_preserves_other_indexes(self):
        """单指数刷新时，保留同一股票在其他指数的归属，只更新目标指数"""
        fetcher = IndexHoldingsFetcher(use_local=False)

        existing = pd.DataFrame([
            {
                "交易所": "沪市主板",
                "股票代码": "601088",
                "股票名称": "中国神华",
                "来源指数": "中证红利, 红利低波",
                "来源指数代码": "000922,H30269",
                "纳入指数数量": 2,
            },
            {
                "交易所": "沪市主板",
                "股票代码": "600036",
                "股票名称": "招商银行",
                "来源指数": "中证红利",
                "来源指数代码": "000922",
                "纳入指数数量": 1,
            },
        ])
        # 重刷 000922：中国神华移出 000922，招商银行保留，新增中国银行 601988
        refreshed_000922 = pd.DataFrame({
            "股票代码": ["600036", "601988"],
            "股票名称": ["招商银行", "中国银行"],
        })

        saved_holder = {}

        def fake_save(df, filename, date_str=None):
            saved_holder["df"] = df.copy()
            return True

        with patch.object(fetcher, "fetch_index_holdings", return_value=refreshed_000922), \
             patch("src.utils.helpers.load_csv_data", return_value=existing), \
             patch("src.utils.helpers.save_csv_data", side_effect=fake_save):
            res = fetcher.replace_one_holdings("000922", date_str="2026-12")

        assert res["success"] is True
        saved = saved_holder["df"].set_index("股票代码")
        # 601088 移出 000922 后仍保留 H30269
        assert saved.loc["601088", "来源指数"] == "红利低波"
        assert saved.loc["601088", "来源指数代码"] == "H30269"
        assert saved.loc["601088", "纳入指数数量"] == 1
        # 600036 和 601988 在 000922 中
        assert saved.loc["600036", "来源指数代码"] == "000922"
        assert saved.loc["601988", "来源指数代码"] == "000922"

    def test_filter_by_index_exact_token_match(self):
        """按指数筛选时按逗号精确匹配，避免 '红利低波' 误命中 '红利低波100'"""
        from src.services.filter_service import FilterService

        df = pd.DataFrame([
            {"股票代码": "601088", "来源指数": "中证红利, 红利低波"},
            {"股票代码": "600036", "来源指数": "红利低波100"},
            {"股票代码": "000333", "来源指数": "中证红利质量"},
            {"股票代码": "000651", "来源指数": "红利质量, 红利潜力"},
        ])
        svc = FilterService()

        low_vol = svc.filter_by_index(df, "红利低波")
        assert low_vol["股票代码"].tolist() == ["601088"]

        low_vol_100 = svc.filter_by_index(df, "红利低波100")
        assert low_vol_100["股票代码"].tolist() == ["600036"]

        quality = svc.filter_by_index(df, "红利质量")
        assert quality["股票代码"].tolist() == ["000651"]


class TestDynamicFhpsYearEnd:
    """fhps 动态财年计算：跨年与年报披露季边界"""

    def test_month_before_may_uses_year_minus_two(self, monkeypatch):
        from datetime import date
        from src.data.fhps_fetcher import default_fhps_year_end

        monkeypatch.delenv("FHPS_YEAR_END", raising=False)
        assert default_fhps_year_end(date(2027, 1, 15)) == "20251231"
        assert default_fhps_year_end(date(2027, 4, 30)) == "20251231"

    def test_month_may_onwards_uses_year_minus_one(self, monkeypatch):
        from datetime import date
        from src.data.fhps_fetcher import default_fhps_year_end

        monkeypatch.delenv("FHPS_YEAR_END", raising=False)
        assert default_fhps_year_end(date(2026, 5, 1)) == "20251231"
        assert default_fhps_year_end(date(2026, 12, 30)) == "20251231"
        assert default_fhps_year_end(date(2027, 5, 1)) == "20261231"

    def test_env_override_takes_precedence(self, monkeypatch):
        from datetime import date
        from src.data.fhps_fetcher import default_fhps_year_end, FHPSFetcher

        monkeypatch.setenv("FHPS_YEAR_END", "20261231")
        assert default_fhps_year_end(date(2027, 3, 1)) == "20261231"
        fetcher = FHPSFetcher()
        assert fetcher.year_end == "20261231"
        assert fetcher.cache_path.name == "fhps_20261231.csv"

