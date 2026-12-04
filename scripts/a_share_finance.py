#!/usr/bin/env python3
"""Screen A-share cumulative financials via Eastmoney; Python 3.10+, no dependencies.

This is a vendor-classified candidate pool, not a verified currently-tradable universe.
Revenue means TOTAL operating revenue. See a_share_finance.md for scope and usage.
"""

from __future__ import annotations

import argparse
import csv
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import json
import math
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

API = "https://datacenter-web.eastmoney.com/api/data/v1/get"
F10_API = "https://datacenter.eastmoney.com/securities/api/data/v1/get"
REPORT = "RPT_DMSK_FN_INCOME"
CN_TIME = timezone(timedelta(hours=8))
NUMERIC_FIELDS = {
    "DEDUCT_PARENT_NETPROFIT": "deduct_netprofit_yuan",
    "DPN_RATIO": "deduct_yoy_pct",
    "TOTAL_OPERATE_INCOME": "total_revenue_yuan",
    "TOI_RATIO": "total_revenue_yoy_pct",
}
COLUMNS = ["SECUCODE", "SECURITY_NAME_ABBR", "SECURITY_TYPE_CODE", "REPORT_DATE",
           "NOTICE_DATE", *NUMERIC_FIELDS]
CSV_FIELDS = {
    "code": "代码", "name": "名称", "report_date": "报告期", "notice_date": "公告日期",
    "deduct_netprofit_yuan": "扣非归母净利润(元)", "deduct_yoy_pct": "扣非归母净利润同比(%)",
    "total_revenue_yuan": "营业总收入(元)", "total_revenue_yoy_pct": "营业总收入同比(%)",
}


class DataError(RuntimeError):
    """The source or verification is incomplete; never publish it as success."""


def parse_date(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"\d{8}|\d{4}-\d{2}-\d{2}", value):
        raise ValueError(f"日期需为 YYYYMMDD 或 YYYY-MM-DD: {value!r}")
    return datetime.strptime(value, "%Y%m%d" if len(value) == 8 else "%Y-%m-%d").date().isoformat()


@dataclass(frozen=True)
class Config:
    period: str
    as_of: str
    min_profit: float = 50_000_000
    min_deduct_yoy: float = 100
    min_revenue_yoy: float = 30
    page_size: int = 500

    def __post_init__(self):
        object.__setattr__(self, "period", parse_date(self.period))
        object.__setattr__(self, "as_of", parse_date(self.as_of))
        if self.period[5:] not in {"03-31", "06-30", "09-30", "12-31"}:
            raise ValueError("报告期必须是季度末；不自动回退到较旧财报")
        if not self.period <= self.as_of <= datetime.now(CN_TIME).date().isoformat():
            raise ValueError("需满足报告期 <= 公告截止日期 <= 今天（北京时间）")
        if type(self.page_size) is not int or not 1 <= self.page_size <= 500:
            raise ValueError("page-size 必须为 1 到 500 的整数")
        for key in ("min_profit", "min_deduct_yoy", "min_revenue_yoy"):
            value = getattr(self, key)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise ValueError(f"{key} 必须为有限数值")
        if self.min_profit < 0:
            raise ValueError("min-profit 不能为负数")


def query_url(config: Config, page: int, *, screened: bool) -> str:
    condition = (f"(REPORT_DATE='{config.period}')"
                 '(SECURITY_TYPE_CODE="058001001")'
                 f"(NOTICE_DATE<='{config.as_of}')")
    if screened:
        condition += (f"(DEDUCT_PARENT_NETPROFIT>{Decimal(str(config.min_profit)):f})"
                      f"(DPN_RATIO>{Decimal(str(config.min_deduct_yoy)):f})"
                      f"(TOI_RATIO>{Decimal(str(config.min_revenue_yoy)):f})")
    return API + "?" + urlencode(dict(
        reportName=REPORT, columns=",".join(COLUMNS), pageSize=config.page_size,
        pageNumber=page, sortColumns="SECURITY_CODE", sortTypes="1", filter=condition))


def request_json(url: str, *, timeout: float = 25, attempts: int = 3) -> dict:
    """Retry only transient network/5xx errors; do not work around 403/429."""
    if attempts < 1 or timeout <= 0:
        raise ValueError("timeout 和 attempts 必须为正数")
    for attempt in range(attempts):
        try:
            request = Request(url, headers={"User-Agent": "Mozilla/5.0",
                                            "Referer": "https://data.eastmoney.com/"})
            with urlopen(request, timeout=timeout) as response:
                payload = json.load(response)
            if not isinstance(payload, dict):
                raise DataError("接口响应不是 JSON 对象")
            return payload
        except HTTPError as exc:
            exc.close()
            if exc.code not in (500, 502, 503, 504) or attempt == attempts - 1:
                raise DataError(f"HTTP {exc.code}；停止请求，不绕过访问限制") from exc
        except (URLError, TimeoutError, ConnectionError) as exc:
            if attempt == attempts - 1:
                raise DataError(f"网络请求失败（已尝试 {attempts} 次）: {exc}") from exc
        except (ValueError, UnicodeError) as exc:
            raise DataError("接口返回无效 JSON，可能被拦截或源站变更") from exc
        time.sleep(0.5 * 2 ** attempt)
    raise DataError("网络请求未完成")


def unpack_page(payload: dict) -> tuple[list, int, int]:
    if not isinstance(payload, dict):
        raise DataError("响应结构变更")
    # Observed Eastmoney zero-result contract, not a generic error fallback.
    if payload.get("success") is False and payload.get("code") == 9201 and payload.get("result") is None:
        return [], 0, 0
    result = payload.get("result")
    if payload.get("success") is not True or not isinstance(result, dict):
        raise DataError(f"源站失败: {payload.get('code')} {payload.get('message', '')}")
    count, pages, rows = result.get("count"), result.get("pages"), result.get("data")
    if (type(count) is not int or type(pages) is not int or count < 0 or pages < 0
            or not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)):
        raise DataError("分页字段 count/pages/data 无效")
    if (count == 0 and (rows or pages not in (0, 1))) or (count > 0 and (not rows or pages < 1)):
        raise DataError("源站分页为空或总数矛盾")
    return rows, count, pages


def number(value, field: str) -> float | None:
    if value is None or (isinstance(value, str) and value.strip() in {"", "--", "-"}):
        return None
    try:
        if isinstance(value, bool):
            raise ValueError("boolean")
        result = float(value)
        if not math.isfinite(result):
            raise ValueError("non-finite")
        return result
    except (ValueError, TypeError, OverflowError) as exc:
        raise DataError(f"{field} 不是有效数值: {value!r}") from exc


def source_date(value, field: str) -> str:
    try:
        if not isinstance(value, str):
            raise ValueError("not text")
        # Source timestamps are local midnight; retain the published calendar date.
        datetime.fromisoformat(value)
        return date.fromisoformat(value[:10]).isoformat()
    except ValueError as exc:
        raise DataError(f"{field} 日期无效: {value!r}") from exc


def normalize_row(row: dict, config: Config) -> dict:
    missing = set(COLUMNS) - row.keys()
    if missing:
        raise DataError(f"必需字段缺失: {sorted(missing)}")
    code = row["SECUCODE"]
    if not isinstance(code, str) or not re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", code):
        raise DataError(f"不是沪深北证券代码: {code!r}")
    if row["SECURITY_TYPE_CODE"] != "058001001":
        raise DataError(f"{code}: 不是接口定义的A股类别")
    report = source_date(row["REPORT_DATE"], "REPORT_DATE")
    notice = source_date(row["NOTICE_DATE"], "NOTICE_DATE")
    if report != config.period or not report <= notice <= config.as_of:
        raise DataError(f"{code}: 报告期/公告日期超出查询范围")
    if not isinstance(row["SECURITY_NAME_ABBR"], str) or not row["SECURITY_NAME_ABBR"].strip():
        raise DataError(f"{code}: 股票名称缺失")
    return dict(code=code, name=row["SECURITY_NAME_ABBR"], report_date=report, notice_date=notice,
                **{target: number(row[source], source) for source, target in NUMERIC_FIELDS.items()})


def matches(row: dict, config: Config) -> bool:
    return all(row[key] is not None and row[key] > threshold for key, threshold in (
        ("deduct_netprofit_yuan", config.min_profit), ("deduct_yoy_pct", config.min_deduct_yoy),
        ("total_revenue_yoy_pct", config.min_revenue_yoy)))


def fetch_rows(config: Config, *, screened: bool = True, get_json=None) -> list[dict]:
    get_json = get_json or request_json
    rows, seen = [], set()
    expected = None
    page = 1
    while True:
        raw_rows, count, pages = unpack_page(get_json(query_url(config, page, screened=screened)))
        if expected is None:
            expected = (count, pages)
            if pages > 1000:  # Bound malformed upstream pagination rather than loop indefinitely.
                raise DataError("分页超过1000页，停止；请增大page-size或检查源站")
        if (count, pages) != expected:
            raise DataError("分页期间总数发生变化；请重新运行，不能发布部分结果")
        if count == 0:
            break
        for raw_row in raw_rows:
            row = normalize_row(raw_row, config)
            if row["code"] in seen:
                raise DataError(f"重复证券/财报版本: {row['code']}，需核对源站，不能静默去重")
            if screened and not matches(row, config):
                raise DataError(f"源站筛选未生效: {row['code']}")
            seen.add(row["code"])
            rows.append(row)
        if len(rows) > count:
            raise DataError("实际行数超过源站总数")
        if page >= pages:
            break
        page += 1
    if len(rows) != expected[0]:
        raise DataError(f"分页不完整: 收到{len(rows)}，应为{expected[0]}")
    return sorted(rows, key=lambda row: row["code"])


def compare_values(left: dict, right: dict):
    for key in NUMERIC_FIELDS.values():
        a, b = left[key], right[key]
        tolerance = 0.01 if key.endswith("_yuan") else 0.000001
        if a is None or b is None:
            equal = a is b
        else:
            equal = math.isclose(a, b, rel_tol=0, abs_tol=tolerance)
        if not equal:
            raise DataError(f"核对不一致 {left['code']} {key}: {a} != {b}")


def verify_rows(config: Config, selected: list[dict], *, samples: int = 3, get_json=None) -> dict:
    """Same-vendor consistency only; NOT independent filing/PIT verification."""
    get_json = get_json or request_json
    full = fetch_rows(config, screened=False, get_json=get_json)
    if not full:
        raise DataError("全市场该报告期为空，无法确认零命中；请检查报告期/源站")
    local = {row["code"]: row for row in full if matches(row, config)}
    remote = {row["code"]: row for row in selected}
    if len(remote) != len(selected) or local.keys() != remote.keys():
        raise DataError(f"全量本地筛选与服务端不一致: 漏选{sorted(local.keys() - remote.keys())[:10]}，"
                        f"多选{sorted(remote.keys() - local.keys())[:10]}")
    for code in local:
        compare_values(local[code], remote[code])
    # Deterministic spread across results; at most 20 extra requests.
    n = min(max(samples, 0), len(selected), 20)
    indices = sorted({round(i * (len(selected) - 1) / max(n - 1, 1)) for i in range(n)})
    checked = []
    fields = dict(KCFJCXSYJLR="deduct_netprofit_yuan", KCFJCXSYJLRTZ="deduct_yoy_pct",
                  TOTALOPERATEREVE="total_revenue_yuan", TOTALOPERATEREVETZ="total_revenue_yoy_pct")
    for index in indices:
        row = selected[index]
        url = F10_API + "?" + urlencode(dict(
            reportName="RPT_F10_FINANCE_MAINFINADATA",
            columns=",".join(["SECUCODE", "REPORT_DATE", "NOTICE_DATE", *fields]),
            filter=f'(SECUCODE="{row["code"]}")(REPORT_DATE=\'{config.period}\')',
            pageSize=10, pageNumber=1))
        data, count, pages = unpack_page(get_json(url))
        if count != 1 or pages != 1 or len(data) != 1:
            raise DataError(f"F10 {row['code']} 缺失或存在多个财报版本")
        item = data[0]
        if (item.get("SECUCODE") != row["code"]
                or source_date(item.get("REPORT_DATE"), "REPORT_DATE") != config.period
                or not config.period <= source_date(item.get("NOTICE_DATE"), "NOTICE_DATE") <= config.as_of
                or not fields.keys() <= item.keys()):
            raise DataError(f"F10 {row['code']} 字段/日期不符")
        other = {key: number(item[field], field) for field, key in fields.items()}
        compare_values(row, other)
        checked.append(row["code"])
    return dict(status="passed", full_universe_count=len(full), local_selected_count=len(local),
                f10_checked_codes=checked, method="全量本地筛选对比+同供应商F10抽样",
                independent_announcement_audit=False)


def export_result(output: Path, config: Config, rows: list[dict], verification: dict) -> Path:
    output.mkdir(parents=True, exist_ok=True)
    now = datetime.now(CN_TIME)
    target = output / f"{config.period}_{now:%Y%m%dT%H%M%S}_{uuid4().hex[:8]}"
    staging = Path(tempfile.mkdtemp(prefix=".pending-", dir=output))
    try:
        result = dict(
            schema_version=1, fetched_at=now.isoformat(), source="东方财富公开数据接口",
            source_report=REPORT, query_url=query_url(config, 1, screened=True),
            config=asdict(config), count=len(rows),
            basis=dict(period="年初至报告期末累计", revenue="营业总收入", profit="扣非归母净利润",
                       amount_unit="CNY元", growth_unit="百分数，100表示100%", comparison="严格大于",
                       universe="数据源A股分类（沪深北），未独立核验当前上市/交易状态"),
            verification={**verification, "independent_announcement_audit": False},
            warnings=["不是投资建议或已核验可交易名单；ST及扭亏股未额外排除",
                      "公告截止日期不等于历史时点快照；源站可能追溯修订，禁止直接当PIT回测数据",
                      "公开网页接口无稳定性承诺；遵守数据源使用条款"], rows=rows)
        (staging / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2,
                                                       allow_nan=False) + "\n", encoding="utf-8")
        with (staging / "stocks.csv").open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=list(CSV_FIELDS.values()))
            writer.writeheader()
            for row in rows:
                values = {}
                for key, title in CSV_FIELDS.items():
                    value = row[key]
                    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@", "\t", "\r")):
                        value = "'" + value  # Prevent spreadsheet formula execution from vendor text.
                    values[title] = value
                writer.writerow(values)
        staging.replace(target)  # Publish both files together; never overwrite an earlier run.
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return target


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="A股财务筛选（累计、营业总收入口径，无第三方依赖）")
    parser.add_argument("--period", required=True, help="明确报告期，如20260930；不自动猜测最新期")
    parser.add_argument("--as-of", default=datetime.now(CN_TIME).date().isoformat(), help="公告截止日，默认北京时间今天")
    parser.add_argument("--min-profit", type=float, default=50_000_000, help="扣非归母净利润下限，元，严格大于")
    parser.add_argument("--min-deduct-yoy", type=float, default=100, help="扣非同比下限，百分数")
    parser.add_argument("--min-revenue-yoy", type=float, default=30, help="营业总收入同比下限，百分数")
    parser.add_argument("--page-size", type=int, default=500)
    parser.add_argument("--verify", action="store_true", help="全量本地对照并F10抽样，额外请求十余次")
    parser.add_argument("--verify-samples", type=int, default=3, help="F10抽样数量0-20；需配合--verify")
    parser.add_argument("--output-dir", type=Path, default=Path(".cache/a-share-finance"))
    args = parser.parse_args(argv)
    try:
        config = Config(args.period, args.as_of, args.min_profit, args.min_deduct_yoy,
                        args.min_revenue_yoy, args.page_size)
        if not 0 <= args.verify_samples <= 20:
            raise ValueError("verify-samples 必须在0至20之间")
    except ValueError as exc:
        parser.error(str(exc))
    try:
        started = time.monotonic()
        rows = fetch_rows(config)
        verification = dict(status="not_run", method="仅逐行阈值及分页校验")
        # An empty filtered response alone cannot distinguish zero hits from no filings.
        if args.verify or not rows:
            verification = verify_rows(config, rows, samples=args.verify_samples if args.verify else 0)
        folder = export_result(args.output_dir, config, rows, verification)
    except (DataError, OSError) as exc:
        print(f"筛选失败，未发布本次结果: {exc}", file=sys.stderr)
        return 1
    # Publishing is complete. Console failure must not claim the files are absent.
    try:
        print(json.dumps(dict(report_period=config.period, candidates=len(rows),
                              seconds=round(time.monotonic() - started, 3),
                              verification=verification, output=str(folder.resolve())), ensure_ascii=False),
              flush=True)
    except (OSError, UnicodeError) as exc:
        print(f"结果已发布到 {folder}，但摘要输出失败: {exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
