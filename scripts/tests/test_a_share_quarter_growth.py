"""Offline contract tests; live checks are an explicit CLI opt-in."""

import contextlib
import csv
import importlib
import io
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))


def frow(code="000001.SZ", name="平安银行", period="2026-09-30", rtype="三季报",
         notice="2026-10-24", rev=3.8, profit=0.16, deduct=1.14):
    return dict(SECUCODE=code, SECURITY_NAME_ABBR=name,
                REPORT_DATE=f"{period} 00:00:00", REPORT_TYPE=rtype,
                NOTICE_DATE=f"{notice} 00:00:00", DJD_TOI_YOY=rev,
                DJD_DPNP_YOY=profit, DJD_DEDUCTDPNP_YOY=deduct)


def resp(rows, count=None, pages=None):
    return dict(success=True, code=0, result=dict(
        data=rows, count=len(rows) if count is None else count,
        pages=1 if pages is None else pages))


class QuarterGrowthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.m = importlib.import_module("a_share_quarter_growth")
        except ModuleNotFoundError:
            cls.m = None

    def setUp(self):
        self.assertIsNotNone(self.m, "单季同比脚本尚未实现")
        self.cfg = self.m.Config(end_period="20260930", as_of="2026-11-05")

    def test_period_helpers_and_report_type(self):
        self.assertEqual(self.m.quarter_label("2026-09-30"), "2026Q3")
        self.assertEqual(self.m.quarter_label("2025-12-31"), "2025Q4")
        self.assertEqual(self.m.previous_quarter_end("2026-03-31"), "2025-12-31")
        self.assertEqual(self.m.derive_periods("20260930", 4),
                         ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31"])
        self.assertEqual(self.m.expected_report_type("2026-03-31"), "一季报")
        self.assertEqual(self.m.expected_report_type("2025-12-31"), "年报")
        for bad in ["20260929", "20260229", "20261331"]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.m.derive_periods(bad, 4)

    def test_config_validation(self):
        for changes in [dict(end_period="20261231"), dict(end_period="20260929"),
                        dict(as_of="2026-09-29"), dict(n_quarters=0), dict(n_quarters=9),
                        dict(samples=-1), dict(samples=6), dict(page_size=0),
                        dict(page_size=1001), dict(codes=("900901.SH",)),
                        dict(codes=("000001",))]:
            base = dict(end_period="20260930", as_of="2026-11-05")
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.m.Config(**(base | changes))
        self.assertEqual(self.m.Config(end_period="20260930", as_of="2026-11-05",
                                       codes=("920809.BJ",)).codes, ("920809.BJ",))

    def test_normalize_row(self):
        row = self.m.normalize_row(frow(), "2026-09-30", "2026-11-05")
        self.assertEqual(row["code"], "000001.SZ")
        self.assertEqual(row["rev_yoy"], 3.8)
        self.assertIsNone(self.m.normalize_row(frow(rev=None), "2026-09-30", "2026-11-05")["rev_yoy"])
        for item in [frow(period="2026-06-30"), frow(rtype="中报"), frow(notice="2026-11-06"),
                     frow(code="900901.SH"), frow(name=" "), frow(rev="garbage"),
                     dict(frow(), NOTICE_DATE=None)]:
            with self.subTest(item=item), self.assertRaises(self.m.DataError):
                self.m.normalize_row(item, "2026-09-30", "2026-11-05")

    def test_sweep_url_shape_and_length(self):
        codes = [f"{i:06d}.SZ" for i in range(1, 301)]
        url = self.m.sweep_url("2026-09-30", "2026-11-05", codes, page=1, page_size=500)
        self.assertLess(len(url), 7500)
        q = parse_qs(urlsplit(url).query)
        self.assertEqual(q["reportName"], ["RPT_F10_FINANCE_MAINFINADATA"])
        flt = q["filter"][0]
        for expected in ["(REPORT_DATE='2026-09-30')", "(NOTICE_DATE<='2026-11-05')",
                         '(SECUCODE in ("000001.SZ"', '"000300.SZ"']:
            self.assertIn(expected, flt)
        self.assertEqual(q["pageSize"], ["500"])

    def test_fetch_period_chunks_pages_and_dedup(self):
        codes = ["000001.SZ", "000002.SZ", "600000.SH"]
        cfg = self.m.Config(end_period="20260930", as_of="2026-11-05", page_size=1)
        def get(url):
            q = parse_qs(urlsplit(url).query)
            page = int(q["pageNumber"][0])
            wanted = q["filter"][0].split('in (')[1]
            present = [c for c in codes if f'"{c}"' in wanted]
            rows = [frow(code=c) for c in present[page - 1:page]]
            return resp(rows, count=len(present), pages=len(present))
        with patch.object(self.m, "CHUNK", 2):
            data = self.m.fetch_period(cfg, "2026-09-30", codes, get_json=get)
        self.assertEqual(sorted(data), sorted(codes))
        def drift(url):
            q = parse_qs(urlsplit(url).query)
            return resp([frow()], count=99, pages=1)
        for broken in [drift,
                       lambda url: resp([frow(), frow()], count=2, pages=1),
                       lambda url: resp([frow(rtype="中报")], count=1, pages=1),
                       lambda url: resp([frow(code="900901.SH")], count=1, pages=1)]:
            with patch.object(self.m, "CHUNK", 99), self.subTest(broken=broken), \
                    self.assertRaises(self.m.DataError):
                self.m.fetch_period(cfg, "2026-09-30", ["000001.SZ"], get_json=broken)

    def test_resolve_codes_from_screen_file_or_list(self):
        base = ROOT / ".tmp" / "quarter-growth-tests"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            screen = Path(temp) / "screen"
            for run, payload in [("2026-09-30_1_aaa", {"rows": [{"code": "000002.SZ"}], "count": 1}),
                                 ("2026-09-30_2_bbb", {"rows": [{"code": "000001.SZ"}], "count": 1})]:
                d = screen / run
                d.mkdir(parents=True)
                (d / "result.json").write_text(json.dumps(payload), encoding="utf-8")
            cfg = self.m.Config(end_period="20260930", as_of="2026-11-05", screen_dir=str(screen))
            self.assertEqual(self.m.resolve_codes(cfg), ["000001.SZ"])
            empty = screen / "2026-09-30_3_ccc"
            empty.mkdir()
            (empty / "result.json").write_text(json.dumps({"rows": [], "count": 0}), encoding="utf-8")
            self.assertEqual(self.m.resolve_codes(cfg), ["000001.SZ"])
            only_empty = Path(temp) / "screen-empty"
            only_empty.mkdir()
            (only_empty / "run").mkdir()
            (only_empty / "run" / "result.json").write_text(
                json.dumps({"rows": [], "count": 0}), encoding="utf-8")
            with self.assertRaises(ValueError):
                self.m.resolve_codes(self.m.Config(end_period="20260930", as_of="2026-11-05",
                                                   screen_dir=str(only_empty)))
            list_file = Path(temp) / "codes.txt"
            list_file.write_text("000001.SZ\n\n# 注释\n600000.SH\n", encoding="utf-8")
            cfg_file = self.m.Config(end_period="20260930", as_of="2026-11-05",
                                     codes_file=str(list_file))
            self.assertEqual(self.m.resolve_codes(cfg_file), ["000001.SZ", "600000.SH"])
        with self.assertRaises(ValueError):
            self.m.resolve_codes(self.m.Config(end_period="20260930", as_of="2026-11-05",
                                               codes=("BAD",)))

    def test_projection_summary_and_drift_guard(self):
        cfg = self.m.Config(end_period="20260930", as_of="2026-11-05", n_quarters=2)
        periods = self.m.derive_periods("20260930", 2)
        def norm(p, **kw):
            return self.m.normalize_row(frow(period=p, rtype=self.m.expected_report_type(p), **kw),
                                        p, "2026-11-05")
        full = {p: {"000001.SZ": norm(p), "000002.SZ": norm(p)} for p in periods}
        full[periods[0]]["000002.SZ"] = norm(periods[0], rev=None)
        stocks = self.m.project(cfg, ["000001.SZ", "000002.SZ", "600000.SH"], full)
        by_code = {s["code"]: s for s in stocks}
        self.assertEqual(by_code["000001.SZ"]["coverage"], 2)
        self.assertIs(by_code["000001.SZ"]["all_positive"], True)
        self.assertIsNone(by_code["000002.SZ"]["all_positive"])
        self.assertIsNone(by_code["600000.SH"]["all_positive"])
        self.assertEqual(by_code["600000.SH"]["coverage"], 0)
        self.assertEqual(self.m.Config(end_period="20260930", as_of="2026-11-05").n_quarters, 4)
        with self.assertRaises(self.m.DataError):
            self.m.project(cfg, [f"60000{i}.SH" for i in range(10)], full)
        negative = {p: {"000001.SZ": norm(p, rev=-5.0 if p == periods[0] else 1.0)}
                    for p in periods}
        stocks = self.m.project(cfg, ["000001.SZ"], negative)
        self.assertIs(stocks[0]["all_positive"], False)

    def test_spot_check_computes_single_quarter_yoy(self):
        cfg = self.m.Config(end_period="20260930", as_of="2026-11-05", samples=1)
        periods = self.m.derive_periods("20260930", 2)
        data = {p: {"000001.SZ": self.m.normalize_row(frow(period=p, rev=100.0, profit=100.0,
                                                       deduct=100.0,
                                                       rtype=self.m.expected_report_type(p)),
                                                      p, "2026-11-05")} for p in periods}
        cums = {"2026-09-30": (300.0, 60.0, 30.0), "2026-06-30": (200.0, 40.0, 20.0),
                "2025-09-30": (150.0, 30.0, 15.0), "2025-06-30": (100.0, 20.0, 10.0)}
        def get(url):
            q = parse_qs(urlsplit(url).query)["filter"][0]
            code = q.split('"')[1]
            date = q.split("'")[1]
            rev, profit, deduct = cums[date]
            return resp([dict(SECUCODE=code, REPORT_DATE=f"{date} 00:00:00",
                              TOTALOPERATEREVE=rev, PARENTNETPROFIT=profit,
                              KCFJCXSYJLR=deduct)])
        report = self.m.spot_check(cfg, data, get_json=get)
        self.assertEqual(report["status"], "passed")
        self.assertEqual(report["checked"][0]["code"], "000001.SZ")
        self.assertEqual(len(report["checked"][0]["comparisons"]), 3)

    def test_spot_check_skips_and_fails_closed(self):
        cfg = self.m.Config(end_period="20260930", as_of="2026-11-05", samples=1)
        periods = self.m.derive_periods("20260930", 2)
        def data_with(rev):
            return {p: {"000001.SZ": self.m.normalize_row(
                frow(period=p, rev=rev, rtype=self.m.expected_report_type(p)),
                p, "2026-11-05")} for p in periods}
        def get(url, rev_override=None, missing=False):
            q = parse_qs(urlsplit(url).query)["filter"][0]
            date = q.split("'")[1]
            if missing and date == "2025-09-30":
                return dict(success=False, result=None, code=9201)
            return resp([dict(SECUCODE="000001.SZ", REPORT_DATE=f"{date} 00:00:00",
                              TOTALOPERATEREVE=200.0, PARENTNETPROFIT=100.0,
                              KCFJCXSYJLR=50.0)])
        report = self.m.spot_check(cfg, data_with(-5.0), get_json=get)
        self.assertEqual(report["skipped"][0]["reason"], "上年同期单季基数<=0")
        cums_ambiguous = {"2026-09-30": (300.0, 100.0, 50.0), "2026-06-30": (200.0, 100.0, 50.0),
                          "2025-09-30": (150.0, 100.0, 50.0), "2025-06-30": (100.0, 100.0, 50.0)}
        def get_mismatch(url):
            q = parse_qs(urlsplit(url).query)["filter"][0]
            date = q.split("'")[1]
            rev, profit, deduct = cums_ambiguous[date]
            return resp([dict(SECUCODE="000001.SZ", REPORT_DATE=f"{date} 00:00:00",
                              TOTALOPERATEREVE=rev, PARENTNETPROFIT=profit,
                              KCFJCXSYJLR=deduct)])
        with self.assertRaises(self.m.DataError):
            self.m.spot_check(cfg, data_with(999.0), get_json=get_mismatch)
        with self.assertRaises(self.m.DataError):
            self.m.spot_check(cfg, data_with(100.0), get_json=lambda u: resp([], count=0, pages=0))
        report = self.m.spot_check(cfg, data_with(100.0), get_json=lambda u: get(u, missing=True))
        self.assertEqual(report["skipped"][0]["reason"], "缺少用于自算的累计财报行")

    def test_export_wide_csv_and_json(self):
        base = ROOT / ".tmp" / "quarter-growth-tests"
        base.mkdir(parents=True, exist_ok=True)
        cfg = self.m.Config(end_period="20260930", as_of="2026-11-05")
        periods = self.m.derive_periods("20260930", 4)
        data = {p: {"000001.SZ": self.m.normalize_row(
            frow(period=p, rtype=self.m.expected_report_type(p)), p, "2026-11-05")}
            for p in periods}
        stocks = self.m.project(cfg, ["000001.SZ"], data)
        stocks[0]["name"] = "=danger"
        with tempfile.TemporaryDirectory(dir=base) as temp:
            folder = self.m.export_result(Path(temp), cfg, stocks, {"status": "passed"})
            result = json.loads((folder / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(result["count"], 1)
            self.assertEqual(result["quarters"], periods)
            self.assertFalse(result["verification"]["independent_announcement_audit"])
            b = (folder / "quarters.csv").read_bytes()
            self.assertTrue(b.startswith(b"\xef\xbb\xbf"))
            with (folder / "quarters.csv").open(encoding="utf-8-sig", newline="") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(rows[0]["名称"], "'=danger")
            self.assertEqual(rows[0]["2026Q3营收单季同比(%)"], "3.8")
            self.assertIn("2025Q4扣非单季同比(%)", rows[0])
            other = self.m.export_result(Path(temp), cfg, stocks, {"status": "passed"})
            self.assertNotEqual(folder, other)
            with patch.object(Path, "write_text", side_effect=OSError("disk full")), \
                    self.assertRaises(OSError):
                self.m.export_result(Path(temp), cfg, stocks, {"status": "passed"})

    def test_cli_paths(self):
        script = ROOT / "scripts/a_share_quarter_growth.py"
        p = subprocess.run([sys.executable, str(script), "--help"], capture_output=True, timeout=10)
        self.assertEqual(p.returncode, 0, p.stderr)
        for flag in [b"--end-period", b"--codes-file", b"--verify-samples"]:
            self.assertIn(flag, p.stdout)
        p = subprocess.run([sys.executable, str(script)], capture_output=True, timeout=10)
        self.assertEqual(p.returncode, 2)
        with patch.object(self.m, "resolve_codes", side_effect=ValueError("清单无效")), \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaises(SystemExit) as exited:
            self.m.main(["--end-period", "20260930", "--as-of", "2026-11-05"])
        self.assertEqual(exited.exception.code, 2)
        rows = [dict(code="000001.SZ", name="x", coverage=1, all_positive=None,
                     quarters={"2026-09-30": dict(rev_yoy=1.0, profit_yoy=1.0, deduct_yoy=None,
                                                  notice_date="2026-10-24", report_type="三季报")})]
        with patch.object(self.m, "resolve_codes", return_value=["000001.SZ"]), \
                patch.object(self.m, "fetch_period", side_effect=self.m.DataError("source")), \
                patch.object(self.m, "export_result") as export, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.m.main(["--end-period", "20260930", "--as-of", "2026-11-05"]), 1)
            export.assert_not_called()
        out = io.StringIO()
        with patch.object(self.m, "resolve_codes", return_value=["000001.SZ"]), \
                patch.object(self.m, "fetch_period", return_value={}), \
                patch.object(self.m, "project", return_value=rows), \
                patch.object(self.m, "spot_check", return_value={"status": "passed"}), \
                patch.object(self.m, "export_result", return_value=Path("published-dir")), \
                contextlib.redirect_stdout(out):
            self.assertEqual(self.m.main(["--end-period", "20260930", "--as-of", "2026-11-05"]), 0)
        self.assertIn("published-dir", out.getvalue())
        for method in ("write", "flush"):
            err = io.StringIO()
            with self.subTest(method=method), \
                    patch.object(self.m, "resolve_codes", return_value=["000001.SZ"]), \
                    patch.object(self.m, "fetch_period", return_value={}), \
                    patch.object(self.m, "project", return_value=rows), \
                    patch.object(self.m, "spot_check", return_value={"status": "passed"}), \
                    patch.object(self.m, "export_result", return_value=Path("published-dir")), \
                    contextlib.redirect_stdout(io.StringIO()) as fake_out, \
                    contextlib.redirect_stderr(err), \
                    patch.object(fake_out, method, side_effect=BrokenPipeError("closed")):
                code = self.m.main(["--end-period", "20260930", "--as-of", "2026-11-05"])
            self.assertEqual(code, 3)
            self.assertIn("已发布", err.getvalue())
            self.assertNotIn("未发布", err.getvalue())


if __name__ == "__main__":
    unittest.main()
