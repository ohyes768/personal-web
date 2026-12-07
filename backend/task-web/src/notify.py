"""task-web 统一推送组件（deliver 内置渠道的投递层）。

设计（2026-12-07 initiative：推送从 skill 抽到 task-web）：
- 各渠道凭证集中到 task-web 后端环境变量，按 channel 映射：
    TASKWEB_DELIVER_<CH>_DINGTALK_WEBHOOK   钉钉群机器人 webhook（自定义关键词，勿加签）
    TASKWEB_DELIVER_<CH>_DINGTALK_KEYWORD   关键词预检（缺省用 channel 本身）
    TASKWEB_DELIVER_<CH>_RSS_SOURCE         RSS 中转的 source 标识（必填才可推 RSS）
  RSS 中转服务地址走既有 RSS_RELAY_BASE_URL。
- 钉钉正本：skills/personal-tools/dingtalk-push/scripts/dingtalk_push.py（sqlite
  回执去重、unknown 不盲重）。RSS 正本：skills/knowledge/rss-relay-publish/
  scripts/rss_publish.py。本模块只做定位与调用映射，**不内联实现发送**，
  与 natgeo_daily.py 等业务脚本同一条正本链路，避免第二份漂移实现。
- 返回统一状态：sent / duplicate / unknown / failed（与 dingtalk-push CLI 对齐；
  RSS 的 published 映射为 sent）。推送失败不影响 run 终态，由调用方记
  runs.delivery_status 供页面查看。
"""
from __future__ import annotations

import contextlib
import importlib.util
import json
import os
import sys
from datetime import date, timedelta
from pathlib import Path

STATUS_SENT = "sent"
STATUS_DUPLICATE = "duplicate"
STATUS_UNKNOWN = "unknown"
STATUS_FAILED = "failed"

# CLI 退出码：钉钉 sent/duplicate=0、failed=2、unknown=3、conflict=4；
# RSS published/duplicate 视为成功，unknown 之外都算失败。
_DINGTALK_EXIT_OK = {0}
_DINGTALK_EXIT_UNKNOWN = {3, 4}
_RSS_EXIT_OK = {0}

_CHANNEL_RE = None  # 校验放 registry，避免循环依赖


def _channel_env(channel: str, suffix: str) -> str:
    return os.environ.get(f"TASKWEB_DELIVER_{channel.upper().replace('-', '_')}_{suffix}", "")


def _resolve_cli(env_var: str, relative: list[str], what: str) -> Path:
    """定位正本脚本路径（不加载模块）：显式环境变量 > /skills > ~/skills。"""
    candidates: list[Path] = []
    configured = os.environ.get(env_var)
    if configured:
        candidates.append(Path(configured).expanduser())
    for base in ("/skills", str(Path.home() / "skills")):
        for rel in relative:
            candidates.append(Path(base) / rel)
    for path in candidates:
        if path.is_file():
            return path
    raise RuntimeError(
        f"未找到{what}正本（设 {env_var} 指向其 scripts 目录，"
        f"或确认 skills 仓库已挂载到 /skills）")

def _load_module(env_var: str, relative: list[str], what: str):
    """加载正本模块：显式环境变量 > 容器 /skills 挂载 > 宿主 skills 目录探测。"""
    candidates: list[Path] = []
    configured = os.environ.get(env_var)
    if configured:
        candidates.append(Path(configured).expanduser())
    for base in ("/skills", str(Path.home() / "skills")):
        for rel in relative:
            candidates.append(Path(base) / rel)
    for path in candidates:
        if path.is_file():
            spec = importlib.util.spec_from_file_location(
                f"taskweb_notify_{path.stem}", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
    raise RuntimeError(
        f"未找到{what}正本（设 {env_var} 指向其 scripts 目录，"
        f"或确认 skills 仓库已挂载到 /skills）")


def push_dingtalk(channel: str, title: str, text: str,
                  dedupe_key: str | None = None,
                  timeout: float = 20.0) -> tuple[str, str]:
    """经公共 dingtalk-push CLI 投递一条 markdown，返回 (status, detail)。"""
    webhook = _channel_env(channel, "DINGTALK_WEBHOOK").strip()
    if not webhook:
        return STATUS_FAILED, (
            f"未设置 TASKWEB_DELIVER_{channel.upper().replace('-', '_')}_DINGTALK_WEBHOOK"
            "（写入 task-web 后端调度环境后重试）")
    keyword = _channel_env(channel, "DINGTALK_KEYWORD").strip() or channel
    try:
        module = _load_module(
            "TASKWEB_DINGTALK_PUSH_DIR",
            ["personal-tools/dingtalk-push/scripts/dingtalk_push.py"],
            "dingtalk-push 模块")
        result = module.send(title, text, webhook=webhook, keyword=keyword,
                             dedupe_key=dedupe_key, timeout=timeout)
    except Exception as exc:
        return STATUS_FAILED, f"{type(exc).__name__}: {exc}"
    status = str(result.get("status") or STATUS_FAILED)
    if status in (STATUS_SENT, STATUS_DUPLICATE, STATUS_UNKNOWN):
        return status, json.dumps(result, ensure_ascii=False)
    return STATUS_FAILED, json.dumps(result, ensure_ascii=False)


def push_rss(channel: str, title: str, text: str,
             dedupe_key: str | None = None,
             timeout: float = 20.0,
             source: str | None = None,
             insecure: bool = False) -> tuple[str, str]:
    """经公共 rss-relay-publish CLI 发一条RSS条目，返回 (status, detail)。

    source 缺省取 TASKWEB_DELIVER_<CH>_RSS_SOURCE；调用方（deliver cfg）
    也可直接给非密的 source（如 hk-ipo-research / hk-ipo-backtest）。
    """
    source = (source or _channel_env(channel, "RSS_SOURCE")).strip()
    if not source:
        return STATUS_FAILED, (
            f"未设置 TASKWEB_DELIVER_{channel.upper().replace('-', '_')}_RSS_SOURCE"
            "（或 deliver.source）后重试")
    try:
        cli = _resolve_cli(
            "TASKWEB_RSS_RELAY_DIR",
            ["knowledge/rss-relay-publish/scripts/rss_publish.py"],
            "rss-relay-publish CLI")
    except Exception as exc:
        return STATUS_FAILED, f"{type(exc).__name__}: {exc}"
    import subprocess
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".md", encoding="utf-8",
                                     delete=False) as fh:
        fh.write(text)
        body_path = fh.name
    args = [sys.executable, str(cli), "publish", "--file", body_path,
            "--title", title, "--channel", channel, "--source", source,
            "--dedupe-key", dedupe_key or f"{channel}:{title}",
            "--timeout", str(timeout)]
    if insecure:
        args.append("--insecure")
    base_url = os.environ.get("RSS_RELAY_BASE_URL", "").strip()
    if base_url:
        args.extend(["--base-url", base_url])
    try:
        proc = subprocess.run(args, capture_output=True, text=True,
                              timeout=timeout + 10)
    except subprocess.TimeoutExpired:
        return STATUS_UNKNOWN, "CLI 超时（结果未知，可能已发布）"
    finally:
        with contextlib.suppress(OSError):
            os.unlink(body_path)
    detail = ((proc.stdout or "") + (proc.stderr or "")).strip()[-500:]
    code = proc.returncode
    if code in _RSS_EXIT_OK:
        # CLI 退出码 0 覆盖 published/duplicate/preview：从 stdout JSON 里分辨
        try:
            status = str(json.loads((proc.stdout or "").strip()).get("status") or "")
        except (ValueError, TypeError):
            status = ""
        if status == "duplicate":
            return STATUS_DUPLICATE, detail
        return STATUS_SENT, detail
    if "unknown" in detail.lower():
        return STATUS_UNKNOWN, detail
    return STATUS_FAILED, detail


def push(kind: str, channel: str, title: str, text: str,
         dedupe_key: str | None = None,
         source: str | None = None,
         insecure: bool = False) -> tuple[str, str]:
    if kind == "dingtalk":
        return push_dingtalk(channel, title, text, dedupe_key)
    if kind == "rss":
        return push_rss(channel, title, text, dedupe_key,
                        source=source, insecure=insecure)
    return STATUS_FAILED, f"未知推送渠道 kind={kind}"


def render_payload_path(path_template: str) -> Path:
    """payload_from_path 支持 {today} / {yesterday} 占位（本地日期）。"""
    today = date.today()
    mapping = {
        "today": today.strftime("%Y%m%d"),
        "today_iso": today.isoformat(),
        "yesterday": (today - timedelta(days=1)).strftime("%Y%m%d"),
        "yesterday_iso": (today - timedelta(days=1)).isoformat(),
    }
    return Path(path_template.format(**mapping))


def main() -> int:  # pragma: no cover - 手动自检入口
    if len(sys.argv) < 4:
        print("用法: python -m src.notify <dingtalk|rss> <channel> <title> [text]", file=sys.stderr)
        return 2
    status, detail = push(sys.argv[1], sys.argv[2], sys.argv[3],
                          sys.argv[4] if len(sys.argv) > 4 else sys.argv[3])
    print(json.dumps({"status": status, "detail": detail}, ensure_ascii=False))
    return 0 if status in (STATUS_SENT, STATUS_DUPLICATE) else 1
