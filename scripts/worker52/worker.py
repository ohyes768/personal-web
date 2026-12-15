#!/usr/bin/env python3
"""
52 侧 task-web fallback worker（拉取模式，只出站访问 NAS）。

循环：claim → pi 执行 → 解析结构化输出 JSON → result 回传（长任务周期性 heartbeat）。
兼容 Python 3.7+（52 机器为 3.7.9）。

配置（环境变量或 config.json，环境变量优先）：
  TASKWEB_BASE   默认 https://web.duomi77.cn:9443
  TASKWEB_TOKEN  Bearer token（与 NAS TASK_WEB_WORKER_TOKEN 一致，必填）
  PI_CMD         pi 命令，默认 "pi"
  POLL_INTERVAL  队列空轮询间隔秒，默认 60

pi 产出契约：prompt 末尾强制追加结构化输出要求，pi stdout 中取第一个
JSON 对象 {final_response, artifacts:[{name, content}]}；解析失败时
把原始输出整体作为 final_response 回传（不丢结果）。

用法：python worker.py  （建议 nssm / 计划任务常驻）
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("TASKWEB_BASE", "https://web.duomi77.cn:9443").rstrip("/")
TOKEN = os.environ.get("TASKWEB_TOKEN", "")
PI_CMD = os.environ.get("PI_CMD", "pi")
POLL_INTERVAL = int(os.environ.get("POLL_INTERVAL", "60"))

# 若不用环境变量，可放同目录 config.json：{"TASKWEB_TOKEN": "..."}
_cfg = Path(__file__).parent / "config.json"
if not TOKEN and _cfg.exists():
    TOKEN = (json.loads(_cfg.read_text(encoding="utf-8")) or {}).get("TASKWEB_TOKEN", "")

STRUCTURED_SUFFIX = (
    "\n\n【输出格式要求】把最终结果作为一个 JSON 对象输出（可以包裹在 ```json 代码块中），"
    '结构：{"final_response": "给用户看的摘要，500字以内", '
    '"artifacts": [{"name": "文件名.md", "content": "完整正文/表格内容"}]}。'
    "artifacts 放完整报告正文；不要输出 JSON 以外的解释文字。"
)


def api(method: str, path: str, body: dict | None = None, timeout: int = 30):
    req = urllib.request.Request(
        f"{BASE}/taskweb-api/worker/{path}",
        data=json.dumps(body).encode() if body is not None else None,
        method=method,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code in (404, 409):  # 心跳过期/已回传：可恢复
            return {"error": e.code}
        raise


def extract_json(text: str) -> dict | None:
    m = re.search(r"```json\s*(\{.*?\})\s*```", text, re.S)
    if m:
        try:
            return json.loads(m.group(1))
        except ValueError:
            pass
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        try:
            return json.loads(m.group(0))
        except ValueError:
            return None
    return None


def _pi_json_events(stdout: str) -> list:
    """pi --mode json 的事件流：逐行解析 JSON 对象。"""
    events = []
    for line in (stdout or "").splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                events.append(json.loads(line))
            except ValueError:
                pass
    return events


def run_pi(prompt: str, timeout: int) -> tuple[bool, str, list, dict | None]:
    """执行 pi --mode json，返回 (success, final_response, artifacts, usage)。

    usage: {"model", "input_tokens", "output_tokens", "total_tokens",
            "cache_read_tokens", "duration_ms"}，取自各 turn 的 usage 累加。
    """
    started = time.time()
    out = subprocess.run(
        [PI_CMD, "-p", "--mode", "json", "--no-session", prompt + STRUCTURED_SUFFIX],
        capture_output=True, text=True, timeout=timeout,
        encoding="utf-8", errors="replace",
    )
    duration_ms = int((time.time() - started) * 1000)
    events = _pi_json_events(out.stdout or "")
    agg = {"input": 0, "output": 0, "cacheRead": 0, "totalTokens": 0}
    model = None
    final_text = ""
    for ev in events:
        msg = ev.get("message") if isinstance(ev, dict) else None
        if not isinstance(msg, dict):
            continue
        u = msg.get("usage") or {}
        for k in agg:
            agg[k] += int(u.get(k) or 0)
        if msg.get("model"):
            model = msg["model"]
        if ev.get("type") in ("agent_end", "turn_end"):
            for blk in msg.get("content") or []:
                if isinstance(blk, str):
                    final_text += blk
                elif isinstance(blk, dict) and blk.get("type") == "text":
                    final_text += blk.get("text", "")
    usage = {
        "model": model,
        "input_tokens": agg["input"],
        "output_tokens": agg["output"],
        "cache_read_tokens": agg["cacheRead"],
        "total_tokens": agg["totalTokens"],
        "duration_ms": duration_ms,
    }

    # 结构化结果优先从正文取，其次从原始 stdout（兜底不丢结果）
    parsed = extract_json(final_text) or extract_json(out.stdout or "")
    if parsed and isinstance(parsed.get("final_response"), str):
        arts = [a for a in parsed.get("artifacts") or []
                if isinstance(a, dict) and a.get("name")]
        return out.returncode == 0, parsed["final_response"], arts, usage
    text = (final_text or (out.stdout or "") + (out.stderr or "")).strip()
    return out.returncode == 0, text[-8000:], [], usage


def heartbeat_loop(run_id: str, stop: threading.Event):
    while not stop.wait(120):
        try:
            api("POST", "heartbeat", {"run_id": run_id})
        except Exception as e:
            print(f"[worker] heartbeat 失败（忽略）: {e}", flush=True)


def handle_job(job: dict):
    run_id, prompt, timeout = job["run_id"], job["prompt"], int(job.get("timeout") or 600)
    print(f"[worker] 领取 {run_id}（task={job.get('task_id')}，timeout={timeout}s）", flush=True)
    stop = threading.Event()
    threading.Thread(target=heartbeat_loop, args=(run_id, stop), daemon=True).start()
    try:
        try:
            ok, final, arts, usage = run_pi(prompt or "", timeout - 60)
        except subprocess.TimeoutExpired:
            ok, final, arts, usage = False, "[worker] pi 执行超时", [], None
        except FileNotFoundError:
            ok, final, arts, usage = False, f"[worker] pi 命令不可用: {PI_CMD}", [], None
        if usage:
            print(f"[worker] pi 用量 {run_id}: model={usage['model']} "
                  f"in={usage['input_tokens']} out={usage['output_tokens']} "
                  f"total={usage['total_tokens']} {usage['duration_ms']}ms", flush=True)
        resp = api("POST", "result", {
            "run_id": run_id, "success": ok,
            "final_response": final,
            "artifacts": [{"name": a["name"], "content": a.get("content", "")} for a in arts],
            "usage": usage,
        }, timeout=120)
        print(f"[worker] 回传 {run_id}: {resp}", flush=True)
    finally:
        stop.set()


def main():
    if not TOKEN:
        print("缺少 TASKWEB_TOKEN（环境变量或 config.json）", file=sys.stderr)
        sys.exit(2)
    print(f"[worker] 启动，BASE={BASE}", flush=True)
    while True:
        try:
            data = api("POST", "claim")
            job = (data or {}).get("job")
            if job:
                handle_job(job)
                continue  # 队列可能还有，立即再领
        except Exception as e:
            print(f"[worker] 轮询异常: {e}", flush=True)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
