#!/usr/bin/env python3
"""从 NAS（HTTP API 或 Tailscale SSH 直连容器）拉取大浪淘基周报 JSON。

优先模式：
1. --api-url（NAS 已部署新版 backend/fund-select 后直接走 HTTP GET /api/funds/weekly-report）
2. --nas-ssh（默认 ohyes768@100.111.184.19，直接复用本地最新 weekly_report_service.py 在容器内只读运行，
   哪怕 NAS 还没重新部署新版镜像也能立刻拉出真实数据！）
"""
from __future__ import annotations

import argparse
import base64
import json
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_FILE = REPO_ROOT / "backend" / "fund-select" / "src" / "services" / "weekly_report_service.py"


def fetch_via_http(api_url: str, week: str | None, checkup_codes: str | None, save_snapshot: bool) -> dict:
    base = api_url.rstrip("/")
    endpoint = "/weekly-report/snapshot" if save_snapshot else "/weekly-report"
    params = []
    if week:
        params.append(f"week={week}")
    if checkup_codes:
        params.append(f"checkup_codes={checkup_codes}")
    qs = ("?" + "&".join(params)) if params else ""
    req = urllib.request.Request(
        f"{base}{endpoint}{qs}",
        method="POST" if save_snapshot else "GET",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_via_nas_ssh(
    ssh_target: str,
    container: str,
    week: str | None,
    checkup_codes: str | None,
    live_bench: bool,
) -> dict:
    """将本地 weekly_report_service.py 注入容器内存执行（只读，不修改容器内任何文件或表）。"""
    src_b64 = base64.b64encode(SERVICE_FILE.read_bytes()).decode("ascii")
    codes = [c.strip() for c in (checkup_codes or "").split(",") if c.strip()] or None
    runner = f"""
import base64, json, sys, types
from datetime import date, datetime, UTC
from sqlalchemy import Column, DateTime, Float, Integer, String, Text
from src.db.models import Base
from src.db.session import SessionLocal

# 若容器内旧版 models 尚无 WeeklyReportSnapshot，动态声明临时只读 ORM 映射（不建表）
import src.db.models as _m
if not hasattr(_m, "WeeklyReportSnapshot"):
    class WeeklyReportSnapshot(Base):
        __tablename__ = "weekly_report_snapshots"
        week_start = Column(String(10), primary_key=True)
        episode_no = Column(Integer, nullable=False, default=1)
        as_of_date = Column(String(10), nullable=False, default="")
        pool_count = Column(Integer, nullable=False, default=0)
        pool_nav = Column(Float, nullable=False, default=1.0)
        bench_fund_nav = Column(Float, nullable=False, default=1.0)
        bench_hs300_nav = Column(Float, nullable=False, default=1.0)
        pool_weekly_return_pct = Column(Float, nullable=True)
        bench_fund_weekly_return_pct = Column(Float, nullable=True)
        bench_hs300_weekly_return_pct = Column(Float, nullable=True)
        pool_codes_json = Column(Text, nullable=False, default="[]")
        entered_json = Column(Text, nullable=False, default="[]")
        exited_json = Column(Text, nullable=False, default="[]")
        alerts_json = Column(Text, nullable=False, default="[]")
        payload_json = Column(Text, nullable=False, default="{{}}")
        created_at = Column(DateTime, default=lambda: datetime.now(UTC))
        updated_at = Column(DateTime, default=lambda: datetime.now(UTC))
    _m.WeeklyReportSnapshot = WeeklyReportSnapshot

mod = types.ModuleType("weekly_report_service_injected")
exec(base64.b64decode("{src_b64}").decode("utf-8"), mod.__dict__)

db = SessionLocal()
try:
    # 若旧库尚无 weekly_report_snapshots 表，则安全跳过历史查询（按第 1 期建池计算）
    from sqlalchemy import inspect as sa_inspect
    has_snap_table = sa_inspect(db.bind).has_table("weekly_report_snapshots")
    if not has_snap_table:
        orig_execute = db.execute
        orig_get = db.get
        def _safe_execute(stmt, *a, **kw):
            if "weekly_report_snapshots" in str(stmt):
                class _Empty:
                    def scalars(self): return self
                    def all(self): return []
                return _Empty()
            return orig_execute(stmt, *a, **kw)
        def _safe_get(entity, ident, *a, **kw):
            if getattr(entity, "__tablename__", "") == "weekly_report_snapshots":
                return None
            return orig_get(entity, ident, *a, **kw)
        db.execute = _safe_execute
        db.get = _safe_get

    wk = date.fromisoformat({week!r}) if {week!r} else None
    payload = mod.build_weekly_report_payload(
        db,
        week_start=wk,
        checkup_codes={codes!r},
        live_bench={live_bench!r},
    )
    print("__JSON_START__")
    print(json.dumps(payload, ensure_ascii=False))
finally:
    db.close()
"""
    cmd = ["ssh", "-o", "BatchMode=yes", ssh_target, f"docker exec -i {container} python -"]
    proc = subprocess.run(cmd, input=runner, text=True, capture_output=True, encoding="utf-8", check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"SSH 执行失败 (exit {proc.returncode}):\n{proc.stderr}\n{proc.stdout}")
    marker = "__JSON_START__"
    if marker not in proc.stdout:
        raise RuntimeError(f"未解析到 JSON 输出:\n{proc.stdout}\n{proc.stderr}")
    raw = proc.stdout.split(marker, 1)[1].strip()
    return json.loads(raw)


def main() -> None:
    parser = argparse.ArgumentParser(description="拉取大浪淘基研究室周报 JSON")
    parser.add_argument("--api-url", help="已部署的 fund-select API 基址，如 http://127.0.0.1:8095/api/funds")
    parser.add_argument("--nas-ssh", default="ohyes768@100.111.184.19", help="NAS Tailscale SSH 目标")
    parser.add_argument("--container", default="fund-select-backend", help="NAS 后端容器名")
    parser.add_argument("--week", default=None, help="指定周起始周一 YYYY-MM-DD")
    parser.add_argument("--checkup-codes", default=None, help="可选体检基金代码，逗号分隔如 001102,012414")
    parser.add_argument("--no-live-bench", action="store_true", help="跳过实时指数拉取")
    parser.add_argument("--save-snapshot", action="store_true", help="HTTP 模式下调用 POST /weekly-report/snapshot 落库")
    parser.add_argument("--output", "-o", required=True, help="输出 JSON 文件路径")
    args = parser.parse_args()

    if args.api_url:
        payload = fetch_via_http(args.api_url, args.week, args.checkup_codes, args.save_snapshot)
    else:
        payload = fetch_via_nas_ssh(
            args.nas_ssh,
            args.container,
            args.week,
            args.checkup_codes,
            live_bench=not args.no_live_bench,
        )

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"OK: episode={payload['meta']['episode_no']} week={payload['meta']['week_start']} pool={payload['pool_stats']['count']} alerts={payload['risk_radar']['counts']['total']} -> {out_path}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
