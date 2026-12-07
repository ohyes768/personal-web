"""统一推送组件（notify + deliver 内置 dingtalk/rss + delivery_status）。"""
from __future__ import annotations

import json
from pathlib import Path

from src import db, notify, registry


def _sync(env, text):
    Path(env["tasks_yaml"]).write_text(text, encoding="utf-8")
    return registry.sync_registry()


# ---------------------------------------------------------------------------
# registry 校验
# ---------------------------------------------------------------------------

def test_deliver_dingtalk_requires_channel(client, env):
    try:
        _sync(env, 'tasks:\n  - id: t1\n    command: x\n'
                   '    deliver: {kind: dingtalk}\n')
    except ValueError as e:
        assert "deliver.channel 非法" in str(e)
    else:
        raise AssertionError("缺 channel 未拒绝")


def test_deliver_builtin_kind_accepted(client, env):
    _sync(env, 'tasks:\n  - id: t2\n    command: x\n'
               '    deliver: {kind: dingtalk, channel: natgeo, title: t}\n')
    row = db.get_task("t2")
    assert json.loads(row["deliver"]) == {
        "kind": "dingtalk", "channel": "natgeo", "title": "t"}


def test_deliver_bad_kind_rejected(client, env):
    try:
        _sync(env, 'tasks:\n  - id: t3\n    command: x\n'
                   '    deliver: {kind: email}\n')
    except ValueError as e:
        assert "deliver.kind 非法" in str(e)
    else:
        raise AssertionError("非法 kind 未拒绝")


# ---------------------------------------------------------------------------
# notify 凭证与环境变量映射
# ---------------------------------------------------------------------------

def test_push_dingtalk_missing_webhook_failed(monkeypatch):
    monkeypatch.delenv("TASKWEB_DELIVER_NATGEO_DINGTALK_WEBHOOK", raising=False)
    status, detail = notify.push_dingtalk("natgeo", "标题", "正文")
    assert status == notify.STATUS_FAILED
    assert "TASKWEB_DELIVER_NATGEO_DINGTALK_WEBHOOK" in detail


def test_channel_env_mapping(monkeypatch):
    monkeypatch.setenv("TASKWEB_DELIVER_NATGEO_DINGTALK_WEBHOOK",
                       "https://example.invalid/hook")
    monkeypatch.setenv("TASKWEB_DELIVER_GOLD_COAST_DINGTALK_KEYWORD", "黄金")
    assert notify._channel_env("natgeo", "DINGTALK_WEBHOOK") == \
        "https://example.invalid/hook"
    assert notify._channel_env("gold-coast", "DINGTALK_KEYWORD") == "黄金"


# ---------------------------------------------------------------------------
# _run_deliver：消息组装与状态落库
# ---------------------------------------------------------------------------

def _insert_run(run_id="t9-20261207-000000-abc", task_id="t9"):
    db.insert_run({
        "run_id": run_id, "task_id": task_id, "scheduled_at": None,
        "started_at": db.now_str(), "finished_at": None, "duration_ms": None,
        "trigger": "manual", "status": "success", "exit_code": 0,
        "log_path": None, "missed_schedule_at": None,
    })
    return run_id


def test_run_deliver_builtin_without_env_records_failed(client, env, monkeypatch):
    _sync(env, 'tasks:\n  - id: t9\n    name: 测试任务\n    command: x\n'
               '    deliver: {kind: dingtalk, channel: natgeo}\n')
    monkeypatch.delenv("TASKWEB_DELIVER_NATGEO_DINGTALK_WEBHOOK", raising=False)
    from src import queue
    run_id = _insert_run()
    status = queue._run_deliver({"kind": "dingtalk", "channel": "natgeo"},
                                "最终回复", [], run_id)
    assert status == notify.STATUS_FAILED
    assert db.get_run(run_id)["delivery_status"] is None  # 记录由包装函数负责


def test_run_deliver_and_record_writes_status(client, env, monkeypatch):
    from src import queue
    run_id = _insert_run("t9-20261207-000001-def")
    monkeypatch.delenv("TASKWEB_DELIVER_NATGEO_DINGTALK_WEBHOOK", raising=False)
    queue._run_deliver_and_record(
        {"kind": "dingtalk", "channel": "natgeo", "title": "标题"},
        "最终回复", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_FAILED


def test_deliver_message_payload_from_path(client, env, tmp_path):
    from src import queue
    msg_file = tmp_path / "msg.md"
    msg_file.write_text("### 今日图\n\n正文", encoding="utf-8")
    cfg = {"kind": "dingtalk", "channel": "natgeo", "title": "标题",
           "payload_from_path": str(msg_file),
           "template": "{title_} {file_text}"}
    message, source = queue._deliver_message(cfg, "回复", [], "r1")
    assert "### 今日图" in message
    assert source.startswith("path_text:")


def test_deliver_message_payload_from_path_today_placeholder(client, env, tmp_path):
    from datetime import date
    from src import queue
    expected = date.today().strftime("%Y%m%d")
    msg_file = tmp_path / f"natgeo_msg_{expected}.md"
    msg_file.write_text("今日图", encoding="utf-8")
    cfg = {"payload_from_path": str(tmp_path / "natgeo_msg_{today}.md"),
           "template": "{file_text}"}
    message, source = queue._deliver_message(cfg, "", [], "r1")
    assert message == "今日图"
    assert source == f"path_text:{msg_file.name}"


def test_deliver_message_missing_path_falls_back_final_response(client, env, tmp_path):
    from src import queue
    cfg = {"payload_from_path": str(tmp_path / "nope_{today}.md")}
    message, source = queue._deliver_message(cfg, "兜底文本", [], "r1")
    assert message == "兜底文本"
    assert "缺失" in source


def test_deliver_message_path_falls_back_to_same_name_artifact(client, env, tmp_path):
    """52 兜底：sidecar 在 NAS 不存在，但同名产物已回传 → 用产物（带图版正文）。"""
    from src import queue
    art = tmp_path / "natgeo_msg_20261207.md"
    art.write_text("### 国家地理 · Caught by the Tide\n\n![photo](https://x.jpg)",
                   encoding="utf-8")
    cfg = {"payload_from_path": f"/skills/photo/natgeo-daily/data/{art.name}"}
    message, source = queue._deliver_message(cfg, "纯文本回复", [str(art)], "r1")
    assert "![photo]" in message
    assert source == f"path_text:{art.name}"


def test_deliver_message_template_safe_missing_field(client, env):
    from src import queue
    cfg = {"template": "A {nope} B"}
    message, _ = queue._deliver_message(cfg, "", [], "r1")
    assert "{nope=?}" in message


# ---------------------------------------------------------------------------
# db 迁移：旧卷补 delivery_status 列
# ---------------------------------------------------------------------------

def test_runs_table_has_delivery_status(env):
    cols = {r[1] for r in db.get_conn().execute(
        "PRAGMA table_info(runs)").fetchall()}
    assert "delivery_status" in cols
