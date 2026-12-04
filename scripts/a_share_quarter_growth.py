#!/usr/bin/env python3
"""Single-quarter YoY growth for N recent quarters via Eastmoney F10; stdlib only.

The vendor precomputes DJD_* single-quarter growth fields, so one filtered sweep per
quarter suffices (no cumulative subtraction, no per-stock loop). See
a_share_quarter_growth.md for scope and caveats. Not investment advice.
"""

from __future__ import annotations

import argparse
import csv
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from urllib.parse import urlencode
from uuid import uuid4

from a_share_finance import (CN_TIME, DataError, number, parse_date, request_json,
                             source_date, unpack_page)

SWEEP_API = "https://datacenter.eastmoney.com/securities/api/data/v1/get"
REPORT = "RPT_F10_FINANCE_MAINFINADATA"
GROWTH_FIELDS = {"DJD_TOI_YOY": "rev_yoy", "DJD_DPNP_YOY": "profit_yoy",
                 "DJD_DEDUCTDPNP_YOY": "deduct_yoy"}
SWEEP_COLUMNS = ",".join(["SECUCODE", "SECURITY_NAME_ABBR", "REPORT_DATE", "REPORT_TYPE",
                          "NOTICE_DATE", *GROWTH_FIELDS])
CUM_COLUMNS = "SECUCODE,REPORT_DATE,TOTALOPERATEREVE,PARENTNETPROFIT,KCFJCXSYJLR"
REPORT_TYPES = {"03-31": "一季报", "06-30": "中报", "09-30": "三季报", "12-31": "年报"}
A_SHARE_PREFIXES = {"SH": {"600", "601", "603", "605", "688", "689"},
                    "SZ": {"000", "001", "002", "003", "300", "301", "302"},
                    "BJ": {"430", "830", "831", "832", "833", "834", "835", "836",
                           "837", "838", "839", "870", "871", "872", "873", "880", "920"}}
CHUNK = 300  # 261 codes measured at 5090-char URL; stay well under server header limits.


def quarter_label(period: str) -> str:
    return f"{period[:4]}Q{int(period[5:7]) // 3}"


def previous_quarter_end(period: str) -> str:
    year, md = int(period[:4]), period[5:]
    if md == "03-31":
        return f"{year - 1}-12-31"
    return f"{year}-{ {'06-30': '03-31', '09-30': '06-30', '12-31': '09-30'}[md] }"


def derive_periods(end_period: str, n: int) -> list[str]:
    period = parse_date(end_period)
    if period[5:] not in REPORT_TYPES:
        raise ValueError(f"报告期必须是季度末: {end_period!r}")
    if not 1 <= n <= 8:
        raise ValueError("季度数 n 必须在1至8之间")
    periods = [period]
    while len(periods) < n:
        periods.append(previous_quarter_end(periods[-1]))
    return periods


def expected_report_type(period: str) -> str:
    return REPORT_TYPES[period[5:]]


def is_a_share_code(code: str) -> bool:
    match = re.fullmatch(r"(\d{6})\.(SH|SZ|BJ)", code or "")
    return bool(match and match.group(1)[:3] in A_SHARE_PREFIXES[match.group(2)])


def validate_codes(codes) -> list[str]:
    out = []
    for code in codes:
        if not is_a_share_code(code):
            raise ValueError(f"不是已支持的A股代码(沪深主板/科创/创业/北交所): {code!r}")
        if code in out:
            raise ValueError(f"重复代码: {code}")
        out.append(code)
    if not out:
        raise ValueError("股票代码清单为空")
    return out


@dataclass(frozen=True)
class Config:
    end_period: str
    as_of: str
    n_quarters: int = 4
    samples: int = 3
    page_size: int = 500
    codes: tuple = ()
    codes_file: str = ""
    screen_dir: str = ".cache/a-share-finance"
    output_dir: str = ".cache/a-share-quarter-growth"

    def __post_init__(self):
        object.__setattr__(self, "end_period", parse_date(self.end_period))
        if self.end_period[5:] not in REPORT_TYPES:
            raise ValueError(f"报告期必须是季度末: {self.end_period!r}")
        object.__setattr__(self, "as_of", parse_date(self.as_of))
        if not self.end_period <= self.as_of <= datetime.now(CN_TIME).date().isoformat():
            raise ValueError("需满足 报告期 <= 公告截止日 <= 今天（北京时间）")
        if type(self.n_quarters) is not int or not 1 <= self.n_quarters <= 8:
            raise ValueError("quarters 必须为1至8的整数")
        if type(self.samples) is not int or not 0 <= self.samples <= 5:
            raise ValueError("verify-samples 必须为0至5的整数")
        if type(self.page_size) is not int or not 1 <= self.page_size <= 1000:
            raise ValueError("page-size 必须为1至1000的整数")
        object.__setattr__(self, "codes", tuple(validate_codes(self.codes) if self.codes else ()))


def sweep_url(period: str, as_of: str, codes: list[str], *, page: int, page_size: int) -> str:
    listing = ",".join(f'"{code}"' for code in codes)
    url = SWEEP_API + "?" + urlencode(dict(
        reportName=REPORT, columns=SWEEP_COLUMNS,
        filter=(f"(REPORT_DATE='{period}')(NOTICE_DATE<='{as_of}')"
                f"(SECUCODE in ({listing}))"),
        sortColumns="SECUCODE", sortTypes="1", pageSize=page_size, pageNumber=page))
    if len(url) >= 7500:
        raise ValueError("查询URL过长，请减小单次代码数量")
    return url


def normalize_row(row: dict, period: str, as_of: str) -> dict:
    required = {"SECUCODE", "SECURITY_NAME_ABBR", "REPORT_DATE", "REPORT_TYPE",
                "NOTICE_DATE", *GROWTH_FIELDS}
    missing = required - row.keys()
    if missing:
        raise DataError(f"必需字段缺失: {sorted(missing)}")
    code = row["SECUCODE"]
    if not isinstance(code, str) or not is_a_share_code(code):
        raise DataError(f"不是已支持的A股代码: {code!r}")
    if source_date(row["REPORT_DATE"], "REPORT_DATE") != period:
        raise DataError(f"{code}: 行报告期与查询期不符")
    if row["REPORT_TYPE"] != expected_report_type(period):
        raise DataError(f"{code}: 报告类型异常 {row['REPORT_TYPE']!r}")
    notice = source_date(row["NOTICE_DATE"], "NOTICE_DATE")
    if not period <= notice <= as_of:
        raise DataError(f"{code}: 公告日期 {notice} 超出范围")
    name = row["SECURITY_NAME_ABBR"]
    if not isinstance(name, str) or not name.strip():
        raise DataError(f"{code}: 股票名称缺失")
    return dict(code=code, name=name, report_date=period, notice_date=notice,
                report_type=row["REPORT_TYPE"],
                **{target: number(row[source], source) for source, target in GROWTH_FIELDS.items()})


def fetch_period(config: Config, period: str, codes: list[str], *, get_json=None) -> dict:
    """One sweep per code chunk per quarter; server-side code/date/notice filtering."""
    get_json = get_json or request_json
    data: dict[str, dict] = {}
    for start in range(0, len(codes), CHUNK):
        chunk = codes[start:start + CHUNK]
        expected = None
        rows: list[dict] = []
        page = 1
        while True:
            payload_rows, count, pages = unpack_page(
                get_json(sweep_url(period, config.as_of, chunk, page=page,
                                   page_size=config.page_size)))
            if count == 0:
                raise DataError(f"{period}: 代码清单整块无返回，疑似源站或参数异常")
            if expected is None:
                expected = (count, pages)
            elif (count, pages) != expected:
                raise DataError(f"{period}: 分页期间总数漂移，停止，不发布部分结果")
            rows.extend(payload_rows)
            if page >= pages:
                break
            page += 1
        if len(rows) != expected[0]:
            raise DataError(f"{period}: 分页不完整 {len(rows)}/{expected[0]}")
        for raw_row in rows:
            row = normalize_row(raw_row, period, config.as_of)
            if row["code"] in data:
                raise DataError(f"{period}: 重复记录 {row['code']}，需人工核对源站")
            data[row["code"]] = row
    return data


def resolve_codes(config: Config) -> list[str]:
    if config.codes:
        return validate_codes(config.codes)
    if config.codes_file:
        lines = Path(config.codes_file).read_text(encoding="utf-8").splitlines()
        codes = [line.strip() for line in lines if line.strip() and not line.strip().startswith("#")]
        return validate_codes(codes)
    screen = Path(config.screen_dir)
    runs = sorted((d for d in screen.iterdir() if d.is_dir()), reverse=True) if screen.exists() else []
    for run in runs:
        result = run / "result.json"
        if not result.exists():
            continue
        rows = json.loads(result.read_text(encoding="utf-8")).get("rows") or []
        if not rows:
            continue  # 零候选的历史运行（如阈值试算）不遮蔽最近有效结果
        return validate_codes([row["code"] for row in rows])
    raise ValueError(f"筛选结果目录中没有有效运行: {screen}，请先运行筛选或改用 --codes/--codes-file")


def project(config: Config, codes: list[str], data: dict) -> list[dict]:
    periods = derive_periods(config.end_period, config.n_quarters)
    stocks = []
    matched = 0
    for code in codes:
        quarters = {p: data.get(p, {}).get(code) for p in periods}
        present = [q for q in quarters.values() if q is not None]
        if present:
            matched += 1
        if present and config.n_quarters == len(present) and all(
                q["rev_yoy"] is not None and q["profit_yoy"] is not None for q in present):
            all_positive = all(q["rev_yoy"] > 0 and q["profit_yoy"] > 0 for q in present)
        else:
            all_positive = None  # 缺季度或缺数值时不下结论
        name = next((q["name"] for q in present if q["name"]), "")
        stocks.append(dict(code=code, name=name, coverage=len(present),
                           all_positive=all_positive, quarters=quarters))
    if matched * 2 < len(codes):
        raise DataError(f"代码匹配率过低: {matched}/{len(codes)}，疑似清单或源站异常，停止发布")
    return sorted(stocks, key=lambda s: s["code"])


def _spread(n: int, k: int) -> list[int]:
    if k <= 0:
        return []
    if k == 1:
        return [0]
    return sorted({round(i * (n - 1) / (k - 1)) for i in range(k)})


def _yearago(period: str) -> str:
    return f"{int(period[:4]) - 1}{period[4:]}"


def spot_check(config: Config, data: dict, *, get_json=None) -> dict:
    """Recompute the latest quarter's single-quarter YoY from cumulative values."""
    get_json = get_json or request_json
    periods = derive_periods(config.end_period, config.n_quarters)
    first, second = periods[0], previous_quarter_end(periods[0])
    last_year = _yearago(first), _yearago(second)
    candidates = sorted(set.intersection(*[{r["code"] for r in rows.values()}
                                           for rows in data.values()])) if data else []
    checked, skipped = [], []
    for index in _spread(len(candidates), min(config.samples, len(candidates))):
        code = candidates[index]
        cums: dict[str, dict[str, float]] = {}
        missing = False
        for date in (first, second, *last_year):
            url = SWEEP_API + "?" + urlencode(dict(
                reportName=REPORT, columns=CUM_COLUMNS,
                filter=f'(SECUCODE="{code}")(REPORT_DATE=\'{date}\')',
                pageSize=5, pageNumber=1))
            payload = get_json(url)
            if payload.get("success") is False and payload.get("code") == 9201:
                missing = True
                break
            result = payload.get("result") or {}
            rows = result.get("data") or []
            if payload.get("success") is not True or result.get("count") != 1 or len(rows) != 1:
                raise DataError(f"抽样 {code} {date}: 返回异常，无法自算核对")
            item = rows[0]
            if item.get("SECUCODE") != code or source_date(item.get("REPORT_DATE"), "REPORT_DATE") != date:
                raise DataError(f"抽样 {code} {date}: 返回期次不符")
            cums[date] = {"rev": number(item.get("TOTALOPERATEREVE"), "TOTALOPERATEREVE"),
                          "profit": number(item.get("PARENTNETPROFIT"), "PARENTNETPROFIT"),
                          "deduct": number(item.get("KCFJCXSYJLR"), "KCFJCXSYJLR")}
            if any(v is None for v in cums[date].values()):
                missing = True
                break
        if missing:
            skipped.append(dict(code=code, reason="缺少用于自算的累计财报行"))
            continue
        vendor = data[first][code]
        comparisons = []
        ambiguous = False
        for metric in ("rev", "profit", "deduct"):
            current = cums[first][metric] - cums[second][metric]
            base = cums[last_year[0]][metric] - cums[last_year[1]][metric]
            if base is None or current is None or base <= 0:
                ambiguous = True
                break
            computed = (current / base - 1) * 100
            name = {"rev": "rev_yoy", "profit": "profit_yoy", "deduct": "deduct_yoy"}[metric]
            value = vendor[name]
            if value is None:
                raise DataError(f"抽样 {code} {name}: 官方单季同比缺失但可自算，停止")
            if not (abs(value - computed) <= 0.05
                    or abs(value - computed) <= abs(computed) * 0.005):
                raise DataError(f"抽样 {code} {name}: 官方{value} vs 自算{computed:.4f}，停止发布")
            comparisons.append(dict(metric=name, vendor=value, recomputed=round(computed, 6)))
        if ambiguous:
            skipped.append(dict(code=code, reason="上年同期单季基数<=0"))
            continue
        checked.append(dict(code=code, comparisons=comparisons))
    return dict(status="passed", checked=checked, skipped=skipped,
                method="官方单季同比字段 vs 累计值自算(最新季度)",
                independent_announcement_audit=False)


CSV_VALUE_COLUMNS = ("营收单季同比(%)", "归母净利单季同比(%)", "扣非单季同比(%)")
ROW_VALUE_KEYS = ("rev_yoy", "profit_yoy", "deduct_yoy")


def export_result(output: Path, config: Config, stocks: list[dict], verification: dict) -> Path:
    output.mkdir(parents=True, exist_ok=True)
    now = datetime.now(CN_TIME)
    target = output / f"{config.end_period}_{now:%Y%m%dT%H%M%S}_{uuid4().hex[:8]}"
    staging = Path(tempfile.mkdtemp(prefix=".pending-", dir=output))
    periods = derive_periods(config.end_period, config.n_quarters)
    try:
        result = dict(
            schema_version=1, fetched_at=now.isoformat(), count=len(stocks),
            source="东方财富F10 RPT_F10_FINANCE_MAINFINADATA", source_fields=dict(GROWTH_FIELDS),
            quarters=periods, config=asdict(config), stocks=stocks,
            verification={**verification, "independent_announcement_audit": False},
            basis=dict(growth="供应商预计算的单季度同比(%)，100表示100%",
                       profit="归母净利润，扣非列为附加参考",
                       universe="代码清单来自调用方（默认最近一次筛选结果），未核验当前上市/交易状态"),
            warnings=["上年单季基数<=0（扭亏）时同比缺失或解释失真，勿直接按数值排序",
                      "新股/次新股缺少早期季度；供应商可能追溯修订，非PIT数据",
                      "新三板与北交所代码前缀重叠，手工代码清单请自行确认口径",
                      "不是投资建议"], )
        (staging / "result.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
            encoding="utf-8")
        with (staging / "quarters.csv").open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(["代码", "名称",
                             *[f"{quarter_label(p)}{title}" for p in periods for title in CSV_VALUE_COLUMNS],
                             f"季度覆盖数(共{config.n_quarters}季)", "覆盖季营收利润同比均正"])
            for stock in stocks:
                values = [stock["code"], stock["name"]]
                for period in periods:
                    row = stock["quarters"].get(period)
                    values.extend("" if row is None else row[key]
                                  for key in ROW_VALUE_KEYS)
                values.append(stock["coverage"])
                values.append({True: "是", False: "否", None: ""}[stock["all_positive"]])
                writer.writerow([f"'{v}" if isinstance(v, str) and v.lstrip().startswith(("=", "+", "-", "@", "\t", "\r")) else v
                                 for v in values])
        staging.replace(target)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return target


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="连续N季度单季营收/归母/扣非同比（东方财富F10官方单季字段）")
    parser.add_argument("--end-period", required=True, help="最新已披露报告期，如20260930；向前派生各季")
    parser.add_argument("--quarters", type=int, default=4, help="连续季度数，默认4")
    parser.add_argument("--as-of", default=datetime.now(CN_TIME).date().isoformat(), help="公告截止日，默认北京时间今天")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--codes", help="逗号分隔A股代码，如 000001.SZ,600000.SH")
    group.add_argument("--codes-file", help="代码清单文件，每行一个，#为注释")
    parser.add_argument("--screen-dir", default=".cache/a-share-finance", help="筛选结果目录（默认代码来源）")
    parser.add_argument("--verify-samples", type=int, default=3, help="抽样自算核对家数0-5")
    parser.add_argument("--page-size", type=int, default=500)
    parser.add_argument("--output-dir", type=Path, default=Path(".cache/a-share-quarter-growth"))
    args = parser.parse_args(argv)
    try:
        codes_arg = tuple(c.strip() for c in args.codes.split(",")) if args.codes else ()
        config = Config(args.end_period, args.as_of, args.quarters, args.verify_samples,
                        args.page_size, codes_arg, args.codes_file or "", str(args.screen_dir))
        codes = resolve_codes(config)
    except ValueError as exc:
        parser.error(str(exc))
    try:
        started = time.monotonic()
        periods = derive_periods(config.end_period, config.n_quarters)
        data = {period: fetch_period(config, period, codes) for period in periods}
        stocks = project(config, codes, data)
        verification = (spot_check(config, data) if config.samples > 0
                        else dict(status="not_run", independent_announcement_audit=False))
        folder = export_result(args.output_dir, config, stocks, verification)
    except (DataError, OSError) as exc:
        print(f"获取失败，未发布本次结果: {exc}", file=sys.stderr)
        return 1
    try:
        print(json.dumps(dict(end_period=config.end_period,
                              quarters=config.n_quarters, stocks=len(stocks),
                              covered=sum(1 for s in stocks if s["coverage"]),
                              seconds=round(time.monotonic() - started, 3),
                              verification=verification, output=str(folder.resolve())),
                         ensure_ascii=False), flush=True)
    except (OSError, UnicodeError) as exc:
        print(f"结果已发布到 {folder}，但摘要输出失败: {exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
