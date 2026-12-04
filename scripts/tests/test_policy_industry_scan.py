"""Offline contract tests; live checks are an explicit CLI opt-in."""

import contextlib
import csv
import importlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))


class PolicyScanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.m = importlib.import_module("policy_industry_scan")
        except ModuleNotFoundError:
            cls.m = None

    def setUp(self):
        self.assertIsNotNone(self.m, "规划产业扫描脚本尚未实现")

    def test_plan_docs_metadata_complete(self):
        for doc in ("14th-advice", "14th-outline", "15th-advice", "15th-outline"):
            meta = self.m.PLAN_DOCS[doc]
            self.assertIn("title", meta)
            self.assertTrue(meta["url"].startswith("https://www.gov.cn/"))
            self.assertTrue(meta["approved"])

    def test_extract_chapters_and_enumerations(self):
        text = "第一篇　产业\n第五章　培育壮大新兴产业和未来产业\n"
        text += "第一节　发展壮大新兴产业\n"
        text += ("加快新一代信息技术、新能源、新材料、智能网联新能源汽车、机器人、"
                 "生物医药、高端装备、航空航天等战略性新兴产业发展，因地制宜建设产业集群。\n")
        text += "推动量子科技、生物制造、氢能和核聚变能、脑机接口、具身智能、第六代移动通信等成为新的经济增长点。\n"
        text += "完善优质企业梯度培育体系，促进中小企业专精特新发展。\n"  # 无产业枚举，应排除
        result = self.m.extract_plan("第一篇　产业\n第五章　培育", text)
        self.assertEqual(result["chapters"],
                         ["第一篇　产业", "第五章　培育壮大新兴产业和未来产业"])
        items = [item for enum in result["enumerations"] for item in enum["items"]]
        self.assertIn("量子科技", items)
        self.assertIn("第六代移动通信", items)
        self.assertIn("智能网联新能源汽车", items)
        self.assertNotIn("专精特新发展", items)

    def test_direction_mapping_covers_all_observed_industries(self):
        observed = ["半导体", "电池", "证券Ⅱ", "房地产开发", "综合Ⅱ"]
        for industry in observed:
            directions = self.m.directions_for(industry)
            self.assertIsInstance(directions, list)
        self.assertEqual(self.m.directions_for("半导体"),
                         ["新一代信息技术/集成电路", "人工智能与算力"])
        self.assertEqual(self.m.directions_for("房地产开发"), [])

    def test_directions_merge_14th_and_15th_sources(self):
        by_name = {d["direction"]: d for d in self.m.DIRECTION_MAPPINGS}
        self.assertEqual(by_name["新能源(风光储)"]["sources"]["14th"], ["第十一章第三节"])
        self.assertEqual(by_name["新能源(风光储)"]["sources"]["15th"], ["第五章第一节"])
        self.assertIn("电池", by_name["新能源(风光储)"]["industries"])

    def test_fetch_industries_validates_and_dedupes(self):
        codes = ["000001.SZ", "000002.SZ"]
        def get(url):
            q = parse_qs(urlsplit(url).query)
            self.assertEqual(q["reportName"], ["RPT_DMSK_FN_INCOME"])
            flt = q["filter"][0]
            self.assertIn("(REPORT_DATE='2026-09-30')", flt)
            self.assertIn('"000002.SZ"', flt)
            return dict(success=True, code=0, result=dict(data=[
                dict(SECUCODE="000001.SZ", SECURITY_NAME_ABBR="平安银行",
                     INDUSTRY_CODE="J66", INDUSTRY_NAME="银行"),
                dict(SECUCODE="000002.SZ", SECURITY_NAME_ABBR="万科A",
                     INDUSTRY_CODE="K70", INDUSTRY_NAME="房地产开发"),
            ], count=2, pages=1))
        rows = self.m.fetch_industries(codes, as_of="2026-11-05", get_json=get)
        self.assertEqual({r["code"]: r["industry"] for r in rows},
                         {"000001.SZ": "银行", "000002.SZ": "房地产开发"})
        dup = dict(success=True, code=0, result=dict(data=[
            dict(SECUCODE="000001.SZ", SECURITY_NAME_ABBR="a", INDUSTRY_CODE="1", INDUSTRY_NAME="银行"),
            dict(SECUCODE="000001.SZ", SECURITY_NAME_ABBR="b", INDUSTRY_CODE="1", INDUSTRY_NAME="银行"),
        ], count=2, pages=1))
        with self.assertRaises(self.m.DataError):
            self.m.fetch_industries(["000001.SZ"], as_of="2026-11-05", get_json=lambda u: dup)
        empty = dict(success=False, result=None, code=9201)
        with self.assertRaises(self.m.DataError):
            self.m.fetch_industries(["000001.SZ"], as_of="2026-11-05", get_json=lambda u: empty)

    def test_match_assigns_directions_and_counts(self):
        rows = [dict(code="A", name="甲", industry="半导体"),
                dict(code="B", name="乙", industry="半导体"),
                dict(code="C", name="丙", industry="房地产开发")]
        result = self.m.match(rows)
        by_industry = {r["industry"]: r for r in result["industries"]}
        self.assertEqual(by_industry["半导体"]["count"], 2)
        self.assertIn("新一代信息技术/集成电路", by_industry["半导体"]["directions"])
        self.assertEqual(by_industry["房地产开发"]["count"], 1)
        self.assertEqual(by_industry["房地产开发"]["directions"], [])
        self.assertEqual(len(result["unmatched_industries"]), 1)
        self.assertEqual(result["stocks"][0]["directions"], ["新一代信息技术/集成电路", "人工智能与算力"])

    def test_export_csv_and_json(self):
        base = ROOT / ".tmp" / "policy-tests"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            result = dict(count=1, industries=[dict(industry="半导体", count=1,
                       directions=["新一代信息技术/集成电路"], samples=["000001.SZ 甲"])],
                       unmatched_industries=[], stocks=[dict(code="000001.SZ", name="甲",
                       industry="半导体", directions=["新一代信息技术/集成电路"])],
                       verification=dict(status="passed"))
            folder = self.m.export_result(Path(temp), result)
            with (folder / "industries.csv").open(encoding="utf-8-sig", newline="") as f:
                rows = list(csv.DictReader(f))
            self.assertEqual(rows[0]["东财行业"], "半导体")
            self.assertEqual(rows[0]["命中产业方向"], "新一代信息技术/集成电路")
            payload = json.loads((folder / "result.json").read_text(encoding="utf-8"))
            self.assertIn("plan_documents", payload)

    def test_cli_failure_does_not_publish(self):
        fake_plans = dict(docs={}, plans={}, extracted_at="2026-11-06T00:00:00+08:00")
        with patch.object(self.m, "resolve_codes", return_value=["000001.SZ"]), \
                patch.object(self.m, "extract_all", return_value=fake_plans), \
                patch.object(self.m, "fetch_industries", side_effect=self.m.DataError("fail")), \
                patch.object(self.m, "export_result") as export, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.m.main(["--as-of", "2026-11-05"]), 1)
            export.assert_not_called()


if __name__ == "__main__":
    unittest.main()
