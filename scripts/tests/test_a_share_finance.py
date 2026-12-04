"""Offline contract tests; live checks are an explicit CLI opt-in."""

import contextlib
import csv
import importlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))


def raw(code="000001.SZ", **changes):
    row = dict(SECUCODE=code, SECURITY_NAME_ABBR="测试股票", SECURITY_TYPE_CODE="058001001",
               REPORT_DATE="2025-09-30 00:00:00", NOTICE_DATE="2025-10-28 00:00:00",
               DEDUCT_PARENT_NETPROFIT=60000000, DPN_RATIO=101,
               TOTAL_OPERATE_INCOME=300000000, TOI_RATIO=31)
    row.update(changes)
    return row


def response(rows, count=None, pages=1):
    return dict(success=True, code=0, result=dict(
        data=rows, count=len(rows) if count is None else count, pages=pages))


class FinanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.m = importlib.import_module("a_share_finance")
        except ModuleNotFoundError:
            cls.m = None

    def setUp(self):
        self.assertIsNotNone(self.m, "A股筛选脚本尚未实现")
        self.config = self.m.Config(period="20250930", as_of="2025-11-05")

    def test_config_normalizes_dates_and_builds_strict_server_filter(self):
        self.assertEqual(self.config.period, "2025-09-30")
        query = parse_qs(urlsplit(self.m.query_url(self.config, 1, screened=True)).query)
        self.assertEqual(query["reportName"], ["RPT_DMSK_FN_INCOME"])
        for expected in ["(REPORT_DATE='2025-09-30')", "(NOTICE_DATE<='2025-11-05')",
                         '(SECURITY_TYPE_CODE="058001001")', "(DPN_RATIO>100)",
                         "(TOI_RATIO>30)", "(DEDUCT_PARENT_NETPROFIT>50000000)"]:
            self.assertIn(expected, query["filter"][0])
        self.assertNotIn("DPN_RATIO>", parse_qs(urlsplit(
            self.m.query_url(self.config, 1, screened=False)).query)["filter"][0])
        precise = self.m.Config(period="20250930", as_of="2025-11-05", min_deduct_yoy=101.123456789)
        self.assertIn("(DPN_RATIO>101.123456789)", parse_qs(urlsplit(
            self.m.query_url(precise, 1, screened=True)).query)["filter"][0])

    def test_invalid_config_rejected_before_network(self):
        for changes in [dict(period="20250230"), dict(period="20250929"),
                        dict(period="20250930')"), dict(as_of="2025-09-29"),
                        dict(page_size=0), dict(page_size=501), dict(min_profit=float("nan")),
                        dict(min_revenue_yoy=float("inf")), dict(min_profit=-1)]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.m.Config(**(dict(period="20250930", as_of="2025-11-05") | changes))

    def test_strict_thresholds_and_missing_values_do_not_pass(self):
        self.assertTrue(self.m.matches(self.m.normalize_row(raw(), self.config), self.config))
        for changes in [dict(DEDUCT_PARENT_NETPROFIT=50000000), dict(DPN_RATIO=100),
                        dict(TOI_RATIO=30), dict(DPN_RATIO=None), dict(TOI_RATIO="--"),
                        dict(DEDUCT_PARENT_NETPROFIT=None)]:
            with self.subTest(changes=changes):
                self.assertFalse(self.m.matches(self.m.normalize_row(
                    raw(**changes), self.config), self.config))

    def test_strings_are_numeric_and_amount_is_yuan(self):
        row = self.m.normalize_row(raw(DEDUCT_PARENT_NETPROFIT="60000000", DPN_RATIO="101"), self.config)
        self.assertEqual(row["deduct_netprofit_yuan"], 60000000)
        self.assertEqual(row["deduct_yoy_pct"], 101)
        self.assertTrue(self.m.matches(row, self.config))

    def test_malformed_schema_or_wrong_period_is_error(self):
        absent = raw()
        absent.pop("DPN_RATIO")
        cases = [absent, raw(DPN_RATIO="garbage"), raw(DPN_RATIO=float("inf")),
                 raw(DPN_RATIO=True), raw(SECUCODE="bad"), raw(REPORT_DATE="2025-06-30"),
                 raw(NOTICE_DATE="2025-11-06"), raw(SECURITY_TYPE_CODE="058001008")]
        for item in cases:
            with self.subTest(row=item), self.assertRaises(self.m.DataError):
                self.m.normalize_row(item, self.config)

    def test_fetches_all_pages_once_and_checks_count(self):
        cfg = self.m.Config(period="20250930", as_of="2025-11-05", page_size=1)
        visited = []
        def get(url):
            n = int(parse_qs(urlsplit(url).query)["pageNumber"][0])
            visited.append(n)
            return response([raw(f"{n:06d}.SZ")], count=2, pages=2)
        rows = self.m.fetch_rows(cfg, get_json=get)
        self.assertEqual(visited, [1, 2])
        self.assertEqual(len(rows), 2)

    def test_incomplete_drifting_or_duplicate_pages_fail_closed(self):
        cfg = self.m.Config(period="20250930", as_of="2025-11-05", page_size=1)
        for second in [response([], count=2, pages=2), response([raw()], count=3, pages=3),
                       response([raw()], count=2, pages=2)]:
            replies = iter([response([raw()], count=2, pages=2), second])
            with self.subTest(second=second), self.assertRaises(self.m.DataError):
                self.m.fetch_rows(cfg, get_json=lambda _: next(replies))

    def test_only_documented_empty_response_counts_as_zero(self):
        empty = dict(success=False, result=None, code=9201, message="返回数据为空")
        self.assertEqual(self.m.fetch_rows(self.config, get_json=lambda _: empty), [])
        self.assertEqual(self.m.fetch_rows(self.config, get_json=lambda _: response([], pages=0)), [])
        for result in [dict(success=False, result=None, code=500, message="服务错误"),
                       dict(success=True, result=None), {}, response([raw()], count=True),
                       response([raw(DPN_RATIO=99)])]:
            with self.subTest(result=result), self.assertRaises(self.m.DataError):
                self.m.fetch_rows(self.config, get_json=lambda _: result)

    def test_full_fetch_allows_nonmatching_and_missing_rows(self):
        rows = self.m.fetch_rows(self.config, screened=False,
                                get_json=lambda _: response([raw(DPN_RATIO=None)]))
        self.assertEqual(len(rows), 1)
        self.assertFalse(self.m.matches(rows[0], self.config))

    def test_verification_compares_full_universe_and_f10(self):
        selected = [self.m.normalize_row(raw(), self.config)]
        calls = []
        def get(url):
            calls.append(url)
            if "RPT_F10_FINANCE_MAINFINADATA" in url:
                self.assertIn('(SECUCODE="000001.SZ")', parse_qs(urlsplit(url).query)["filter"][0])
                return response([dict(SECUCODE="000001.SZ", REPORT_DATE="2025-09-30 00:00:00",
                                      NOTICE_DATE="2025-10-28 00:00:00", KCFJCXSYJLR=60000000,
                                      KCFJCXSYJLRTZ=101, TOTALOPERATEREVE=300000000,
                                      TOTALOPERATEREVETZ=31)])
            return response([raw(), raw("000002.SZ", DPN_RATIO=99)])
        report = self.m.verify_rows(self.config, selected, samples=3, get_json=get)
        self.assertEqual(report["full_universe_count"], 2)
        self.assertEqual(report["f10_checked_codes"], ["000001.SZ"])
        self.assertEqual(report["status"], "passed")
        self.assertEqual(len(calls), 2)

    def test_verification_detects_missing_candidate_or_value_drift(self):
        selected = [self.m.normalize_row(raw(), self.config)]
        for source in [[raw(), raw("000002.SZ")], [raw(DPN_RATIO=105)]]:
            with self.subTest(source=source), self.assertRaises(self.m.DataError):
                self.m.verify_rows(self.config, selected, samples=0,
                                   get_json=lambda _: response(source))

    def test_f10_mismatch_is_not_reported_as_verified(self):
        selected = [self.m.normalize_row(raw(), self.config)]
        def get(url):
            if "RPT_F10_FINANCE_MAINFINADATA" not in url:
                return response([raw()])
            return response([dict(SECUCODE="000001.SZ", REPORT_DATE="2025-09-30",
                                  NOTICE_DATE="2025-10-28", KCFJCXSYJLR=61000000,
                                  KCFJCXSYJLRTZ=101, TOTALOPERATEREVE=300000000,
                                  TOTALOPERATEREVETZ=31)])
        with self.assertRaises(self.m.DataError):
            self.m.verify_rows(self.config, selected, get_json=get)

    def test_http_retries_transient_error_but_not_forbidden_or_bad_json(self):
        good = io.BytesIO(b'{"success":true}')
        with patch.object(self.m, "urlopen", side_effect=[URLError("timeout"), good]) as op, \
                patch.object(self.m.time, "sleep") as sleep:
            self.assertEqual(self.m.request_json("https://example.test", attempts=2), {"success": True})
            self.assertEqual(op.call_count, 2)
            sleep.assert_called_once()
        for error in [HTTPError("https://example.test", 403, "Forbidden", {}, None),
                      HTTPError("https://example.test", 429, "Rate limited", {}, None)]:
            try:
                with patch.object(self.m, "urlopen", side_effect=error) as op, \
                        patch.object(error, "close", wraps=error.close) as close:
                    with self.assertRaises(self.m.DataError):
                        self.m.request_json("https://example.test", attempts=3)
                    close.assert_called_once()
                self.assertEqual(op.call_count, 1)
            finally:
                error.close()
        with patch.object(self.m, "urlopen", side_effect=URLError("timeout")) as op, \
                patch.object(self.m.time, "sleep"), self.assertRaises(self.m.DataError):
            self.m.request_json("https://example.test", attempts=2)
        self.assertEqual(op.call_count, 2)
        with patch.object(self.m, "urlopen", return_value=io.BytesIO(b'<html>bad</html>')), \
                self.assertRaises(self.m.DataError):
            self.m.request_json("https://example.test")

    def test_export_records_basis_and_csv_units_without_overwriting(self):
        base = ROOT / ".tmp" / "finance-tests"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            rows = [self.m.normalize_row(raw(SECURITY_NAME_ABBR="=danger"), self.config)]
            folder = self.m.export_result(Path(temp), self.config, rows, {"status": "not_run"})
            result = json.loads((folder / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(result["count"], 1)
            self.assertEqual(result["basis"]["revenue"], "营业总收入")
            self.assertEqual(result["rows"][0]["deduct_netprofit_yuan"], 60000000)
            self.assertFalse(result["verification"]["independent_announcement_audit"])
            b = (folder / "stocks.csv").read_bytes()
            self.assertTrue(b.startswith(b"\xef\xbb\xbf"))
            with (folder / "stocks.csv").open(encoding="utf-8-sig", newline="") as handle:
                data = list(csv.DictReader(handle))
            self.assertEqual(data[0]["扣非归母净利润(元)"], "60000000.0")
            self.assertEqual(data[0]["名称"], "'=danger")
            other = self.m.export_result(Path(temp), self.config, [], {"status": "not_run"})
            self.assertNotEqual(folder, other)
            self.assertTrue((folder / "stocks.csv").exists())

    def test_cli_failure_does_not_publish_and_success_writes_summary(self):
        with patch.object(self.m, "fetch_rows", side_effect=self.m.DataError("source failed")), \
                patch.object(self.m, "export_result") as export, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.m.main(["--period", "20250930", "--as-of", "2025-11-05"]), 1)
            export.assert_not_called()
        rows = [self.m.normalize_row(raw(), self.config)]
        out = io.StringIO()
        with patch.object(self.m, "fetch_rows", return_value=rows), \
                patch.object(self.m, "verify_rows", return_value={"status": "passed"}) as verify, \
                patch.object(self.m, "export_result", return_value=Path("test-output")), \
                contextlib.redirect_stdout(out):
            self.assertEqual(self.m.main(["--period", "20250930", "--as-of", "2025-11-05", "--verify"]), 0)
            verify.assert_called_once()
        self.assertIn("test-output", out.getvalue())

    def test_summary_write_or_flush_failure_reports_already_published(self):
        rows = [self.m.normalize_row(raw(), self.config)]
        for method in ("write", "flush"):
            err = io.StringIO()
            with self.subTest(method=method), \
                    patch.object(self.m, "fetch_rows", return_value=rows), \
                    patch.object(self.m, "export_result", return_value=Path("published-output")) as export, \
                    contextlib.redirect_stdout(io.StringIO()) as out, \
                    contextlib.redirect_stderr(err), \
                    patch.object(out, method, side_effect=BrokenPipeError("closed pipe")):
                code = self.m.main(["--period", "20250930", "--as-of", "2025-11-05"])
            export.assert_called_once()
            self.assertEqual(code, 3)
            self.assertIn("结果已发布", err.getvalue())
            self.assertIn("published-output", err.getvalue())
            self.assertNotIn("未发布", err.getvalue())

    def test_zero_matches_verified_against_nonempty_report(self):
        report = self.m.verify_rows(self.config, [], get_json=lambda _: response([raw(DPN_RATIO=50)]))
        self.assertEqual(report["local_selected_count"], 0)
        self.assertEqual(report["f10_checked_codes"], [])
        empty = dict(success=False, result=None, code=9201)
        with self.assertRaises(self.m.DataError):
            self.m.verify_rows(self.config, [], get_json=lambda _: empty)
        with patch.object(self.m, "fetch_rows", return_value=[]), \
                patch.object(self.m, "verify_rows", side_effect=self.m.DataError("无财报")) as verify, \
                patch.object(self.m, "export_result") as export, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.m.main(["--period", "20250930", "--as-of", "2025-11-05"]), 1)
            verify.assert_called_once()
            export.assert_not_called()

    def test_verification_failure_does_not_export(self):
        rows = [self.m.normalize_row(raw(), self.config)]
        with patch.object(self.m, "fetch_rows", return_value=rows), \
                patch.object(self.m, "verify_rows", side_effect=self.m.DataError("核对差异")), \
                patch.object(self.m, "export_result") as export, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.m.main(["--period", "20250930", "--as-of", "2025-11-05", "--verify"]), 1)
            export.assert_not_called()

    def test_export_write_failure_cleans_unpublished_directory(self):
        base = ROOT / ".tmp" / "finance-tests"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            with patch.object(Path, "write_text", side_effect=OSError("disk full")), \
                    self.assertRaises(OSError):
                self.m.export_result(Path(temp), self.config, [], {"status": "not_run"})
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_single_exchange_suffix_preserved_and_null_dates_fail(self):
        for code in ["600000.SH", "920001.BJ", "000001.SZ"]:
            self.assertEqual(self.m.normalize_row(raw(code), self.config)["code"], code)
        with self.assertRaises(self.m.DataError):
            self.m.normalize_row(raw(NOTICE_DATE=None), self.config)

    def test_cli_help_and_missing_period(self):
        script = ROOT / "scripts/a_share_finance.py"
        p = subprocess.run([sys.executable, str(script), "--help"], capture_output=True, timeout=10)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn(b"--verify", p.stdout)
        p = subprocess.run([sys.executable, str(script)], capture_output=True, timeout=10)
        self.assertEqual(p.returncode, 2)


if __name__ == "__main__":
    unittest.main()
