#!/usr/bin/env python3
"""Extract industries from Five-Year-Plan texts and match them to Eastmoney industries.

Original texts are the four official documents on gov.cn (advices + outlines of the
14th/15th plans). Industry->direction mapping is an explicit, hand-maintained table
(see DIRECTION_MAPPINGS); matching is advisory, not investment advice.
"""

from __future__ import annotations

import argparse
import csv
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys
import tempfile
import time
import shutil
from types import SimpleNamespace
from urllib.parse import urlencode
from uuid import uuid4

from a_share_finance import CN_TIME, DataError, request_json, unpack_page
from a_share_quarter_growth import resolve_codes

PLAN_CACHE = Path(".cache/five-year-plans")
SWEEP_API = "https://datacenter-web.eastmoney.com/api/data/v1/get"

PLAN_DOCS = {
    "14th-advice": dict(title="中共中央关于制定国民经济和社会发展第十四个五年规划和二〇三五年远景目标的建议",
                        approved="2020-10-29 十九届五中全会通过",
                        url="https://www.gov.cn/zhengce/2020-11/03/content_5556991.htm"),
    "14th-outline": dict(title="中华人民共和国国民经济和社会发展第十四个五年规划和2035年远景目标纲要",
                         approved="2021-03-11 十三届全国人大四次会议批准",
                         url="https://www.gov.cn/xinwen/2021-03/13/content_5592681.htm"),
    "15th-advice": dict(title="中共中央关于制定国民经济和社会发展第十五个五年规划的建议",
                        approved="2025-10-23 二十届四中全会通过",
                        url="https://www.gov.cn/zhengce/202510/content_7046050.htm"),
    "15th-outline": dict(title="中华人民共和国国民经济和社会发展第十五个五年（2026－2030年）规划纲要",
                         approved="2026-03-12 十四届全国人大四次会议批准",
                         url="https://www.gov.cn/yaowen/liebiao/202603/content_7062633.htm"),
}

CHAPTER_RE = re.compile(r"^第[一二三四五六七八九十百]+[篇章]\S*")
ENUM_KEYWORDS = ("产业", "技术", "装备", "集群", "经济", "能源", "材料", "医药", "通信", "制造")
FORBIDDEN = ("建设", "推进", "加快", "完善", "培育", "因地制宜", "机制", "体系", "行动",
             "政策", "示范", "应用场景", "制度")
LEAD_VERBS = ("加快", "推动", "发展壮大", "发展", "培育壮大", "培育", "聚焦", "瞄准",
              "巩固提升", "巩固", "提升", "拓展", "实施", "持续", "系统布局", "布局")

# 产业方向 -> 东财行业（手工映射表；行业名以 RPT_DMSK_FN_INCOME.INDUSTRY_NAME 为准）
DIRECTION_MAPPINGS = [
    dict(direction="新一代信息技术/集成电路", sources={"14th": ["第九章第一节", "第八章第三节"], "15th": ["第五章第一节", "第十三章第一节"]},
         industries=["半导体", "元件", "其他电子Ⅱ", "光学光电子", "消费电子", "电子化学品Ⅱ"]),
    dict(direction="人工智能与算力", sources={"14th": ["第十五章第一节", "第十五章第二节"], "15th": ["第十二章", "第十三章"]},
         industries=["半导体", "计算机设备", "软件开发", "IT服务Ⅱ", "通信设备"]),
    dict(direction="新能源(风光储)", sources={"14th": ["第十一章第三节"], "15th": ["第五章第一节"]},
         industries=["电池", "光伏设备", "其他电源设备Ⅱ", "电网设备", "电力", "能源金属"]),
    dict(direction="新材料", sources={"14th": ["第九章第一节"], "15th": ["第五章第一节", "第四章第二节"]},
         industries=["金属新材料", "非金属材料Ⅱ", "化学制品", "化学原料", "塑料", "玻璃玻纤", "电子化学品Ⅱ"]),
    dict(direction="高端装备/机器人/智能制造", sources={"14th": ["第八章第三节"], "15th": ["第四章第一节", "第五章第一节"]},
         industries=["自动化设备", "通用设备", "专用设备"]),
    dict(direction="航空航天与低空经济", sources={"14th": ["第九章第一节"], "15th": ["第五章第一节"]},
         industries=["航空装备Ⅱ", "军工电子Ⅱ"]),
    dict(direction="生物医药与创新药", sources={"14th": ["第八章第三节", "第九章第一节"], "15th": ["第五章第一节"]},
         industries=["化学制药", "生物制品", "中药Ⅱ", "医疗器械", "医疗服务"]),
    dict(direction="智能网联新能源汽车", sources={"14th": ["第九章第一节"], "15th": ["第五章第一节"]},
         industries=["汽车零部件"]),
    dict(direction="海洋经济与船舶", sources={"14th": ["第三十三章第一节"], "15th": ["第五章第一节", "第三十二章"]},
         industries=["航海装备Ⅱ"]),
    dict(direction="能源与油气(含煤炭)", sources={"14th": ["第十一章第三节"], "15th": ["第七章"]},
         industries=["炼化及贸易", "油气开采Ⅱ", "油服工程", "煤炭开采", "燃气Ⅱ"]),
    dict(direction="战略矿产资源", sources={"14th": ["第五十三章第二节"], "15th": ["第四章第二节"]},
         industries=["小金属", "工业金属", "贵金属", "能源金属"]),
    dict(direction="绿色环保与碳达峰", sources={"14th": ["第三十九章第三节"], "15th": ["第四十七章"]},
         industries=["环保设备Ⅱ", "环境治理"]),
    dict(direction="传统产业升级(轻纺/食品/家电)", sources={"14th": ["第八章第三节"], "15th": ["第四章第一节"]},
         industries=["纺织制造", "包装印刷", "黑色家电", "休闲食品", "化学纤维"]),
    dict(direction="数字文化与平台经济", sources={"14th": ["第三十六章第一节", "第十五章第二节"], "15th": ["第三十五章"]},
         industries=["游戏Ⅱ", "电视广播Ⅱ", "互联网电商"]),
    dict(direction="交通物流与基础设施", sources={"14th": ["第十一章第二节", "第十四章第二节"], "15th": ["第七章"]},
         industries=["物流", "航运港口", "基础建设", "专业工程"]),
    dict(direction="农业与种业", sources={"14th": ["第二十三章第一节"], "15th": ["第二十五章"]},
         industries=["种植业", "饲料", "农化制品"]),
    dict(direction="教育", sources={"14th": ["第四十三章"], "15th": ["第三十八章"]},
         industries=["教育"]),
]
INDUSTRY_INDEX = {industry: entry for entry in DIRECTION_MAPPINGS for industry in entry["industries"]}


def extract_plan(toc_text: str, body_text: str) -> dict:
    chapters, seen = [], set()
    for line in (toc_text + "\n" + body_text).splitlines():
        line = line.strip()
        if CHAPTER_RE.match(line) and line not in seen:
            seen.add(line)
            chapters.append(line)
    enumerations = []
    current_chapter = ""
    # 归并目录里的截断行：完整章名优先
    chapters = [line for line in chapters
                if not any(other.startswith(line) and other != line for other in chapters)]
    for line in body_text.splitlines():
        line = line.strip()
        if CHAPTER_RE.match(line):
            current_chapter = line
        if line.count("、") < 2 or not any(k in line for k in ENUM_KEYWORDS):
            continue
        items = []
        for part in re.split(r"[、，]", line):
            part = re.split(r"等", part)[0].strip()
            for verb in LEAD_VERBS:
                if part.startswith(verb):
                    part = part[len(verb):]
                    break
            part = part.strip()
            if 4 <= len(part) <= 14 and not any(w in part for w in FORBIDDEN):
                items.append(part)
        if len(items) >= 3:
            enumerations.append(dict(chapter=current_chapter, items=items))
    return dict(chapters=chapters, enumerations=enumerations)


def load_plans(cache_dir: Path = PLAN_CACHE, fetch: bool = True) -> dict[str, str]:
    import urllib.request
    cache_dir.mkdir(parents=True, exist_ok=True)
    texts = {}
    for name, meta in PLAN_DOCS.items():
        path = cache_dir / f"{name}.txt"
        if not path.exists():
            if not fetch:
                raise DataError(f"原文未缓存且未允许下载: {path}")
            request = urllib.request.Request(meta["url"], headers={
                "User-Agent": "Mozilla/5.0", "Referer": "https://www.gov.cn/"})
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read()
            text = re.sub(r"(?s)<(script|style)[^>]*>.*?</\1>", " ", raw.decode("utf-8", "ignore"))
            text = re.sub(r"(?s)<[^>]+>", "\n", text)
            import html as html_module
            text = html_module.unescape(text)
            path.write_text("\n".join(l.strip() for l in text.splitlines() if l.strip()),
                            encoding="utf-8")
        texts[name] = path.read_text(encoding="utf-8")
    return texts


def extract_all(cache_dir: Path = PLAN_CACHE, fetch: bool = True) -> dict:
    texts = load_plans(cache_dir, fetch)
    plans = {}
    for name, text in texts.items():
        starts = [m.start() for m in re.finditer(r"^第一篇", text, re.M)]
        body = text[starts[-1]:] if len(starts) > 1 else text
        plans[name] = extract_plan(text, body)
    return dict(docs=PLAN_DOCS, plans=plans,
                extracted_at=datetime.now(CN_TIME).isoformat())


def fetch_industries(codes: list[str], *, as_of: str, get_json=None) -> list[dict]:
    get_json = get_json or request_json
    listing = ",".join(f'"{code}"' for code in codes)
    url = SWEEP_API + "?" + urlencode(dict(
        reportName="RPT_DMSK_FN_INCOME",
        columns="SECUCODE,SECURITY_NAME_ABBR,INDUSTRY_CODE,INDUSTRY_NAME",
        filter=(f"(REPORT_DATE='2026-09-30')(NOTICE_DATE<='{as_of}')"
                f"(SECUCODE in ({listing}))"),
        sortColumns="SECUCODE", sortTypes="1", pageSize=500, pageNumber=1))
    if len(url) >= 7500:
        raise DataError("代码清单过长，请分批运行")
    rows, count, pages = unpack_page(get_json(url))
    if count == 0:
        raise DataError("行业查询无返回；请检查代码清单或报告期")
    data, seen = [], set()
    for raw_row in rows:
        code = raw_row.get("SECUCODE")
        industry = raw_row.get("INDUSTRY_NAME")
        if code in seen:
            raise DataError(f"重复记录: {code}")
        if not isinstance(code, str) or not isinstance(industry, str) or not industry.strip():
            raise DataError(f"行业字段缺失: {code!r}")
        seen.add(code)
        data.append(dict(code=code, name=raw_row.get("SECURITY_NAME_ABBR") or "", industry=industry))
    if len(data) != count:
        raise DataError(f"分页不完整: {len(data)}/{count}")
    return sorted(data, key=lambda row: row["code"])


def directions_for(industry: str) -> list[str]:
    return [entry["direction"] for entry in DIRECTION_MAPPINGS if industry in entry["industries"]]


def match(rows: list[dict]) -> dict:
    by_industry: dict[str, dict] = {}
    for row in rows:
        entry = by_industry.setdefault(row["industry"], dict(
            industry=row["industry"], count=0, directions=directions_for(row["industry"]),
            samples=[]))
        entry["count"] += 1
        if len(entry["samples"]) < 6:
            entry["samples"].append(f"{row['code']} {row['name']}")
    industries = [by_industry[key] for key in sorted(by_industry)]
    stocks = [dict(code=row["code"], name=row["name"], industry=row["industry"],
                   directions=directions_for(row["industry"])) for row in rows]
    return dict(count=len(rows), industries=industries,
                unmatched_industries=[e["industry"] for e in industries if not e["directions"]],
                stocks=stocks)


def export_result(output: Path, result: dict) -> Path:
    output.mkdir(parents=True, exist_ok=True)
    now = datetime.now(CN_TIME)
    target = output / f"{now:%Y%m%dT%H%M%S}_{uuid4().hex[:8]}"
    staging = Path(tempfile.mkdtemp(prefix=".pending-", dir=output))
    try:
        payload = dict(result, schema_version=1, fetched_at=now.isoformat(),
                       source="RPT_DMSK_FN_INCOME.INDUSTRY_NAME（东方财富行业分类）",
                       plan_documents=PLAN_DOCS,
                       basis=dict(mapping="产业方向→行业为人工维护的显式关键词表，主观近似",
                                  universe="代码清单来自调用方；未核验当前上市/交易状态"),
                       warnings=["规划原文点名产业方向≠个股受益；映射仅供初筛",
                                 "金融、地产等行业未列入产业培育方向，未命中不等于负面",
                                 "不是投资建议"])
        (staging / "result.json").write_text(
            json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        with (staging / "industries.csv").open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(["东财行业", "家数", "命中产业方向", "规划出处", "样本个股"])
            for entry in result["industries"]:
                sources = "; ".join(
                    f"{'十四五' if doc_key.startswith('14') else '十五五'}:{'/'.join(chapters)}"
                    for doc_key, chapters in next(
                        (m["sources"] for m in DIRECTION_MAPPINGS
                         if entry["industry"] in m["industries"]), {}).items()) or "未命中"
                writer.writerow([entry["industry"], entry["count"],
                                 " / ".join(entry["directions"]) or "未命中", sources,
                                 "; ".join(entry["samples"])])
        staging.replace(target)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return target


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="十四五/十五五规划产业提取 + 261只行业匹配")
    parser.add_argument("--as-of", default=datetime.now(CN_TIME).date().isoformat())
    parser.add_argument("--codes", help="逗号分隔A股代码；默认读筛选结果")
    parser.add_argument("--codes-file")
    parser.add_argument("--screen-dir", default=".cache/a-share-finance")
    parser.add_argument("--plan-cache", type=Path, default=PLAN_CACHE)
    parser.add_argument("--output-dir", type=Path, default=Path(".cache/policy-industry-scan"))
    parser.add_argument("--extract-only", action="store_true", help="只输出规划原文产业条目")
    parser.add_argument("--no-fetch", action="store_true", help="仅使用已缓存原文")
    args = parser.parse_args(argv)
    try:
        plans = extract_all(args.plan_cache, fetch=not args.no_fetch)
        if args.extract_only:
            out = args.plan_cache / "plan-extract.json"
            out.write_text(json.dumps(plans, ensure_ascii=False, indent=1), encoding="utf-8")
            print(json.dumps(dict(output=str(out.resolve()),
                                  enumerations={k: len(v["enumerations"]) for k, v in plans["plans"].items()}),
                                 ensure_ascii=False))
            return 0
    except (DataError, OSError) as exc:
        print(f"原文处理失败: {exc}", file=sys.stderr)
        return 1
    try:
        codes = resolve_codes(SimpleNamespace(codes=tuple(c.strip() for c in args.codes.split(",")) if args.codes else (),
                                              codes_file=args.codes_file or "", screen_dir=args.screen_dir))
        rows = fetch_industries(codes, as_of=args.as_of)
        result = match(rows)
        folder = export_result(args.output_dir, result)
        print(json.dumps(dict(stocks=result["count"],
                              industries=len(result["industries"]),
                              matched_industries=len(result["industries"]) - len(result["unmatched_industries"]),
                              output=str(folder.resolve())), ensure_ascii=False))
        return 0
    except (DataError, OSError) as exc:
        print(f"匹配失败，未发布本次结果: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
