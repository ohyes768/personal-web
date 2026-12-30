"""统一推送组件（notify + deliver 内置 dingtalk/rss/xinjia + delivery_status）。"""
from __future__ import annotations

import io
import json
import re
import urllib.error
from pathlib import Path

import pytest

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


# ---------------------------------------------------------------------------
# deliver.multi：一次 run 逐篇推多条
# ---------------------------------------------------------------------------

def test_registry_multi_requires_glob(client, env):
    try:
        _sync(env, 'tasks:\n  - id: m1\n    command: x\n'
                   '    deliver: {kind: rss, channel: hkipo, multi: {}}\n')
    except ValueError as e:
        assert "path_glob 或 artifact_glob" in str(e)
    else:
        raise AssertionError("multi 缺 glob 未拒绝")


def test_registry_multi_ok(client, env):
    _sync(env, 'tasks:\n  - id: m2\n    command: x\n'
               '    deliver: {kind: rss, channel: hkipo, source: hk-ipo-research,\n'
               '               insecure: true,\n'
               '               multi: {path_glob: "/tmp/x-{today}-*.md"}}\n')
    deliver = json.loads(db.get_task("m2")["deliver"])
    assert deliver["multi"]["path_glob"] == "/tmp/x-{today}-*.md"
    assert deliver["source"] == "hk-ipo-research"
    assert deliver["insecure"] is True


def test_multi_files_from_path_glob(client, env, tmp_path):
    from datetime import date
    from src import queue
    d = date.today().isoformat()
    (tmp_path / f"hk-ipo-daily-{d}-03228.md").write_text("# A\n正文", encoding="utf-8")
    (tmp_path / f"hk-ipo-daily-{d}-03757.md").write_text("# B\n正文", encoding="utf-8")
    (tmp_path / "hk-ipo-other.md").write_text("# C\n不该匹配", encoding="utf-8")
    cfg = {"multi": {"path_glob": f"{tmp_path}/hk-ipo-daily-{{today_iso}}-*.md"}}
    files = queue._deliver_multi_files(cfg, [])
    assert len(files) == 2


def test_multi_files_artifact_glob_dedupes(client, env, tmp_path):
    from src import queue
    art = tmp_path / "hk-ipo-backtest-2026-12-08-09999.md"
    art.write_text("# 回测", encoding="utf-8")
    cfg = {"multi": {"path_glob": f"{tmp_path}/nope-{{today}}-*.md",
                     "artifact_glob": "hk-ipo-backtest-*.md"}}
    files = queue._deliver_multi_files(cfg, [str(art)])
    assert [p.name for p in files] == [art.name]


def test_multi_files_same_basename_local_wins(client, env, tmp_path):
    """跨机兜底去重：NAS 本地与 52 回传产物同名（同日必同名）只推本地份。"""
    from datetime import date

    from src import queue
    today = date.today().strftime("%Y%m%d")  # {today} 占位按真实本地日期渲染
    local_dir = tmp_path / "local"
    local_dir.mkdir()
    local = local_dir / f"pick-card-{today}.md"
    local.write_text("# NAS 本地卡片", encoding="utf-8")
    art = tmp_path / f"pick-card-{today}.md"  # 52 回传，同名不同内容
    art.write_text("# 52 随机选股卡片", encoding="utf-8")
    cfg = {"multi": {"path_glob": f"{local_dir}/pick-card-{{today}}.md",
                     "artifact_glob": "pick-card-*.md"}}
    files = queue._deliver_multi_files(cfg, [str(art)])
    assert len(files) == 1
    assert files[0].read_text(encoding="utf-8") == "# NAS 本地卡片"


def test_title_from_first_heading_then_regex(client, env):
    from src import queue
    assert queue._deliver_title_from_content("# 12-08 港股打新｜甲（00001.HK）\n正文",
                                             __import__("pathlib").Path("x.md"),
                                             "") == "12-08 港股打新｜甲（00001.HK）"
    assert queue._deliver_title_from_content("无标题正文", __import__("pathlib").Path("back-09999.md"),
                                             "") == "back-09999"
    assert queue._deliver_title_from_content("v1 甲\n# 其他", __import__("pathlib").Path("x.md"),
                                             r"^v1 (.+)$") == "甲"


def test_run_deliver_multi_aggregates(client, env, tmp_path, monkeypatch):
    from src import queue
    from src import notify
    run_id = _insert_run("m9-20261208-000000-xyz", "m9")
    good = tmp_path / "a-1.md"
    good.write_text("# 甲\n正文", encoding="utf-8")
    bad = tmp_path / "a-2.md"
    bad.write_text("# 乙\n正文", encoding="utf-8")

    def fake_push(kind, channel, title, text, dedupe_key=None, **kw):
        return (notify.STATUS_SENT, "ok") if title == "甲" else (notify.STATUS_FAILED, "boom")

    monkeypatch.setattr(notify, "push", fake_push)
    cfg = {"kind": "rss", "channel": "hkipo",
           "multi": {"path_glob": f"{tmp_path}/a-*.md"}}
    assert queue._run_deliver(cfg, "", [], run_id) == "partial"

    monkeypatch.setattr(notify, "push", lambda *a, **k: (notify.STATUS_SENT, "ok"))
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT

    cfg_empty = {"kind": "rss", "channel": "hkipo",
                 "multi": {"path_glob": f"{tmp_path}/none-*.md"}}
    assert queue._run_deliver(cfg_empty, "", [], run_id) == "skipped"


# ---------------------------------------------------------------------------
# deliver 列表（多步投递）与聚合
# ---------------------------------------------------------------------------

def test_registry_accepts_deliver_list(client, env):
    _sync(env, """tasks:
  - id: dl
    command: x
    deliver:
      - kind: dingtalk
        channel: caibao
        title: t
        payload_from_path: "/tmp/pick-card-{today}.md"
      - kind: rss
        channel: caibao
        source: daily-pick
        insecure: true
        multi:
          path_glob: "/tmp/*-fsa-{today}.md"
""")
    deliver = json.loads(db.get_task("dl")["deliver"])
    assert isinstance(deliver, list) and len(deliver) == 2
    assert deliver[1]["multi"]["path_glob"].endswith("-fsa-{today}.md")


def test_registry_rejects_empty_deliver_list(client, env):
    try:
        _sync(env, 'tasks:\n  - id: dl2\n    command: x\n    deliver: []\n')
    except ValueError:
        return
    raise AssertionError("空 deliver 列表未拒绝")


def test_multi_step_aggregation(client, env, tmp_path, monkeypatch):
    from src import queue
    from src import notify
    run_id = _insert_run("dl9-20261208-000000-pqr", "dl9")

    def ok(*a, **k):
        return (notify.STATUS_SENT, "ok")

    def boom(*a, **k):
        return (notify.STATUS_FAILED, "boom")

    card = {"kind": "dingtalk", "channel": "c", "title": "t",
            "payload_from_path": "/tmp/nonexistent-{today}.md"}
    rss = {"kind": "rss", "channel": "c", "source": "s",
           "multi": {"artifact_glob": "a-*.md"}}

    monkeypatch.setattr(notify, "push", ok)
    queue._run_deliver_and_record([card, rss], "回复", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == "sent"  # 钉钉回退 final_response ok；rss 无产物 skipped→中性

    art = tmp_path / "a-1.md"  # m12：改用 pytest tmp_path（临时目录不残留）
    art.write_text("# x", encoding="utf-8")
    monkeypatch.setattr(notify, "push", boom)
    queue._run_deliver_and_record([card, rss], "回复", [str(art)], run_id)
    assert db.get_run(run_id)["delivery_status"] == "failed"


# ---------------------------------------------------------------------------
# 「信夹」xinjia：registry 注册校验（2026-12-30 后端设计定稿）
# ---------------------------------------------------------------------------

def test_registry_xinjia_target_and_kind_accepted(client, env):
    _sync(env, 'tasks:\n  - id: x1\n    command: x\n    targets: [xinjia]\n'
               '    deliver: {kind: xinjia, channel: 投资, priority: normal,\n'
               '               sensitive: false, require_file: true,\n'
               '               title: A股新股通知, dedupe_key: ""}\n')
    deliver = json.loads(db.get_task("x1")["deliver"])
    assert deliver == {
        "kind": "xinjia", "channel": "投资", "priority": "normal",
        "sensitive": False, "require_file": True, "title": "A股新股通知",
        "dedupe_key": "",
    }
    assert json.loads(db.get_task("x1")["targets"]) == ["xinjia"]


def test_registry_xinjia_channel_required(client, env):
    try:
        _sync(env, 'tasks:\n  - id: x2\n    command: x\n'
                   '    deliver: {kind: xinjia}\n')
    except ValueError as e:
        assert "deliver.channel 非法" in str(e)
    else:
        raise AssertionError("缺 channel 未拒绝")


def test_registry_xinjia_channel_invalid_values(client, env):
    for bad in ["", "  ", "含 空格", "一二三四五六七八九十一二三四五六七八", "x" * 17]:
        try:
            _sync(env, f'tasks:\n  - id: x3\n    command: x\n'
                       f'    deliver: {{kind: xinjia, channel: "{bad}"}}\n')
        except ValueError as e:
            assert "deliver.channel 非法" in str(e)
        else:
            raise AssertionError(f"channel {bad!r} 未拒绝")


def test_registry_xinjia_channel_chinese_and_16_char_ok(client, env):
    _sync(env, 'tasks:\n  - id: x4\n    command: x\n'
               '    deliver: {kind: xinjia, channel: 投资}\n')
    assert json.loads(db.get_task("x4")["deliver"])["channel"] == "投资"
    channel = "一二三四五六七八九十一二三四五六"  # 16 个非空白字符
    _sync(env, f'tasks:\n  - id: x5\n    command: x\n'
               f'    deliver: {{kind: xinjia, channel: "{channel}"}}\n')
    assert json.loads(db.get_task("x5")["deliver"])["channel"] == channel


def test_registry_xinjia_priority_invalid(client, env):
    try:
        _sync(env, 'tasks:\n  - id: x6\n    command: x\n'
                   '    deliver: {kind: xinjia, channel: 投资, priority: high}\n')
    except ValueError as e:
        assert "deliver.priority 非法" in str(e)
    else:
        raise AssertionError("非法 priority 未拒绝")


def test_registry_xinjia_bool_fields_must_be_bool(client, env):
    for opt in ("sensitive", "require_file"):
        try:
            _sync(env, f'tasks:\n  - id: x7\n    command: x\n'
                       f'    deliver: {{kind: xinjia, channel: 投资, {opt}: "true"}}\n')
        except ValueError as e:
            assert f"deliver.{opt} 必须是布尔值" in str(e)
        else:
            raise AssertionError(f"{opt} 非布尔未拒绝")


def test_registry_xinjia_string_fields_must_be_str(client, env):
    try:
        _sync(env, 'tasks:\n  - id: x8\n    command: x\n'
                   '    deliver: {kind: xinjia, channel: 投资, title: 42}\n')
    except ValueError as e:
        assert "deliver.title 必须是字符串" in str(e)
    else:
        raise AssertionError("非字符串 title 未拒绝")


def test_registry_xinjia_multi_empty_rejected(client, env):
    """m6：xinjia 配 multi 必须与 dingtalk/rss 同款校验，空 multi 拒绝登记。"""
    try:
        _sync(env, 'tasks:\n  - id: x8m\n    command: x\n'
                   '    deliver: {kind: xinjia, channel: 投资, multi: {}}\n')
    except ValueError as e:
        assert "path_glob 或 artifact_glob" in str(e)
    else:
        raise AssertionError("xinjia 空 multi 未拒绝")


def test_registry_xinjia_multi_with_glob_ok(client, env):
    _sync(env, 'tasks:\n  - id: x8n\n    command: x\n'
               '    deliver: {kind: xinjia, channel: 投资,\n'
               '               multi: {path_glob: "/tmp/x-*.json"}}\n')
    deliver = json.loads(db.get_task("x8n")["deliver"])
    assert deliver["multi"]["path_glob"] == "/tmp/x-*.json"


# ---------------------------------------------------------------------------
# 「信夹」xinjia：queue 产物读取（require_file / sidecar / md / dedupe_key）
# ---------------------------------------------------------------------------

def _capture_push_xinjia(monkeypatch, status=notify.STATUS_SENT):
    captured = {}

    def fake(payload, timeout=15.0):
        captured.update(payload)
        captured["timeout"] = timeout
        return (status, "ok")

    monkeypatch.setattr(notify, "push_xinjia", fake)
    return captured


def test_xinjia_require_file_missing_strict_skipped(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x9-20261230-000000-aaa", "x9")

    def no_push(*a, **k):
        raise AssertionError("require_file=true 且文件缺失时绝不推送 final_response")

    monkeypatch.setattr(notify, "push_xinjia", no_push)
    cfg = {"kind": "xinjia", "channel": "投资", "require_file": True,
           "payload_from_path": str(tmp_path / "a_stock_{today}.json")}
    assert queue._run_deliver(cfg, "兜底文本", [], run_id) == "skipped"

    queue._run_deliver_and_record(cfg, "兜底文本", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == "skipped"


def test_xinjia_require_file_default_falls_back_final_response(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x10-20261230-000000-bbb", "x10")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资",
           "payload_from_path": str(tmp_path / "missing_{today}.json")}
    assert queue._run_deliver(cfg, "兜底回复", [], run_id) == notify.STATUS_SENT
    assert captured["body"] == "兜底回复"
    assert captured["channel"] == "投资"


def test_xinjia_json_sidecar_overrides(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x11-20261230-000000-ccc", "x11")
    side = tmp_path / "a_stock.json"
    side.write_text(json.dumps({
        "title": "今日 A 股新股：沪市 1 只",
        "summary": "787xxx 某科技 · 发行价 28.40 元",
        "body": "**某科技（787xxx）**\n- 发行价：28.40 元",
        "priority": "urgent",
        "sensitive": True,
        "dedupe_key": "a-stock-push:2026-12-30",
    }, ensure_ascii=False), encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "title": "yaml 默认标题",
           "priority": "normal", "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert captured["title"] == "今日 A 股新股：沪市 1 只"
    assert captured["summary"] == "787xxx 某科技 · 发行价 28.40 元"
    assert captured["body"].startswith("**某科技（787xxx）**")
    assert captured["priority"] == "urgent"
    assert captured["sensitive"] is True
    assert captured["dedupe_key"] == "a-stock-push:2026-12-30"
    assert captured["source"] == "x11"  # 自动注入 source = task_id
    assert captured["channel"] == "投资"


def test_xinjia_sidecar_falls_back_to_yaml_defaults(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x12-20261230-000000-ddd", "x12")
    side = tmp_path / "pick.json"
    side.write_text(json.dumps({"body": "正文"}), encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "生活", "title": "yaml 标题",
           "priority": "silent", "sensitive": True,
           "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert captured["title"] == "yaml 标题"
    assert captured["summary"] == ""
    assert captured["priority"] == "silent"
    assert captured["sensitive"] is True


def test_xinjia_sidecar_invalid_priority_falls_back(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x13-20261230-000000-eee", "x13")
    side = tmp_path / "pick.json"
    side.write_text(json.dumps({"body": "正文", "priority": "high",
                                "sensitive": "yes"}), encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "priority": "normal",
           "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert captured["priority"] == "normal"  # sidecar priority 非法 → 回退 yaml
    assert captured["sensitive"] is False    # sidecar sensitive 非布尔 → 回退 yaml


def test_xinjia_sidecar_empty_body_skipped(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x14-20261230-000000-fff", "x14")
    side = tmp_path / "pick.json"
    side.write_text(json.dumps({"title": "标题", "body": "   "}), encoding="utf-8")
    monkeypatch.setattr(notify, "push_xinjia",
                        lambda *a, **k: pytest.fail("空 body 不得推送"))
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == "skipped"


def test_xinjia_sidecar_invalid_json_skipped(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x15-20261230-000000-ggg", "x15")
    side = tmp_path / "pick.json"
    side.write_text("{ not json", encoding="utf-8")
    monkeypatch.setattr(notify, "push_xinjia",
                        lambda *a, **k: pytest.fail("非法 sidecar 不得推送"))
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == "skipped"


def test_xinjia_md_file_body_with_yaml_metadata(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x16-20261230-000000-hhh", "x16")
    md = tmp_path / "daily.md"
    md.write_text("# 今日简报\n\n正文要点", encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "任务", "payload_from_path": str(md)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert captured["body"] == "# 今日简报\n\n正文要点"
    assert captured["title"] == md.stem  # 无 cfg.title 时取文件名
    assert captured["priority"] == "normal"
    assert captured["source"] == "x16"


def test_xinjia_artifact_same_name_fallback(client, env, tmp_path, monkeypatch):
    """52 兜底：sidecar 在 NAS 缺失，同名回传产物即真实正文。"""
    from src import queue
    run_id = _insert_run("x17-20261230-000000-iii", "x17")
    art = tmp_path / "a_stock_20261230.json"
    art.write_text(json.dumps({"title": "52 回传标题", "body": "52 回传正文"}),
                   encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "require_file": True,
           "payload_from_path": "/workspace/stock-info-dingding/data/xinjia/"
                                 f"a_stock_20261230.json"}
    assert queue._run_deliver(cfg, "不应出现的兜底", [str(art)], run_id) \
        == notify.STATUS_SENT
    assert captured["body"] == "52 回传正文"


def test_xinjia_dedupe_key_auto_generated(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x18-20261230-000000-jjj", "x18")
    md = tmp_path / "daily.md"
    md.write_text("正文内容", encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md)}
    queue._run_deliver(cfg, "", [], run_id)
    from datetime import date
    import hashlib
    expected_hash = hashlib.sha256(
        f"{captured['title']}\n正文内容".encode("utf-8")).hexdigest()[:12]
    assert captured["dedupe_key"] == \
        f"taskweb:x18:{date.today().isoformat()}:{expected_hash}"


def test_xinjia_dedupe_key_placeholders(client, env, tmp_path, monkeypatch):
    from datetime import date
    from src import queue
    run_id = _insert_run("x19-20261230-000000-kkk", "x19")
    md = tmp_path / "daily.md"
    md.write_text("正文", encoding="utf-8")
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md),
           "dedupe_key": "a-stock:{today_iso}"}
    queue._run_deliver(cfg, "", [], run_id)
    assert captured["dedupe_key"] == f"a-stock:{date.today().isoformat()}"

    cfg["dedupe_key"] = "a-stock:{today}"
    captured.clear()
    queue._run_deliver(cfg, "", [], run_id)
    assert captured["dedupe_key"] == f"a-stock:{date.today().strftime('%Y%m%d')}"


def test_xinjia_delivery_status_records_sent(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x20-20261230-000000-lll", "x20")
    md = tmp_path / "daily.md"
    md.write_text("正文", encoding="utf-8")
    _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md)}
    queue._run_deliver_and_record(cfg, "", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_SENT


def test_xinjia_delivery_status_records_duplicate(client, env, tmp_path, monkeypatch):
    """m1：xinjia 全部真实步骤 duplicate → run 级如实落 duplicate（不再吞为 sent）。"""
    from src import queue
    run_id = _insert_run("x20d-20261230-000000-nnn", "x20d")
    md = tmp_path / "daily.md"
    md.write_text("正文", encoding="utf-8")

    def fake(payload, timeout=15.0):
        return (notify.STATUS_DUPLICATE, "duplicate")

    monkeypatch.setattr(notify, "push_xinjia", fake)
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md)}
    queue._run_deliver_and_record(cfg, "", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_DUPLICATE


def test_xinjia_sent_duplicate_mix_lands_sent(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x20m-20261230-000000-ooo", "x20m")
    md1 = tmp_path / "one.md"
    md1.write_text("正文一", encoding="utf-8")
    md2 = tmp_path / "two.md"
    md2.write_text("正文二", encoding="utf-8")
    responses = [(notify.STATUS_SENT, "ok"), (notify.STATUS_DUPLICATE, "dup")]

    def fake(payload, timeout=15.0):
        return responses.pop(0)

    monkeypatch.setattr(notify, "push_xinjia", fake)
    cfg1 = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md1)}
    cfg2 = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md2)}
    queue._run_deliver_and_record([cfg1, cfg2], "", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_SENT


def test_dingtalk_duplicate_aggregation_unchanged(client, env, monkeypatch):
    """m1 反向锁定：钉钉步骤 duplicate 仍聚合为 sent（既有语义不变）。"""
    from src import queue
    run_id = _insert_run("x20g-20261230-000000-ppp", "x20g")
    monkeypatch.setattr(notify, "push",
                        lambda *a, **k: (notify.STATUS_DUPLICATE, "dup"))
    queue._run_deliver_and_record(
        {"kind": "dingtalk", "channel": "natgeo", "title": "t"},
        "回复", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_SENT


def test_xinjia_multi_sidecar_skips_empty_and_aggregates(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x21-20261230-000000-mmm", "x21")
    good = tmp_path / "a.json"
    good.write_text(json.dumps({"title": "甲", "body": "正文甲"}), encoding="utf-8")
    empty = tmp_path / "b.json"
    empty.write_text(json.dumps({"body": ""}), encoding="utf-8")
    captured = []

    def fake(payload, timeout=15.0):
        captured.append(payload)
        return (notify.STATUS_SENT, "ok")

    monkeypatch.setattr(notify, "push_xinjia", fake)
    cfg = {"kind": "xinjia", "channel": "投资",
           "multi": {"path_glob": f"{tmp_path}/*.json"}}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert len(captured) == 1 and captured[0]["title"] == "甲"
    # 多条模式逐条自动生成 dedupe_key，同键不互相吞并
    assert captured[0]["dedupe_key"].startswith("taskweb:x21:")

    empty_only = tmp_path / "only_empty.json"
    empty_only.write_text(json.dumps({"body": ""}), encoding="utf-8")
    cfg_empty = {"kind": "xinjia", "channel": "投资",
                 "multi": {"path_glob": f"{tmp_path}/only_*.json"}}
    assert queue._run_deliver(cfg_empty, "", [], run_id) == "skipped"


def test_xinjia_body_over_16kib_failed_before_push(client, env, tmp_path, monkeypatch):
    """m5：body 超 16 KiB 本地预检直接 failed，不靠服务端 413 才发现。"""
    from src import queue
    run_id = _insert_run("x25-20261230-000000-qqq", "x25")
    md = tmp_path / "big.md"
    md.write_text("字" * 20000, encoding="utf-8")  # 60000 UTF-8 字节
    monkeypatch.setattr(notify, "push_xinjia",
                        lambda *a, **k: pytest.fail("超限 body 不得发起推送"))
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_FAILED
    queue._run_deliver_and_record(cfg, "", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == notify.STATUS_FAILED


def test_xinjia_body_exactly_16kib_allowed(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x25b-20261230-000000-rrr", "x25b")
    md = tmp_path / "edge.md"
    md.write_text("a" * queue.XINJIA_BODY_LIMIT_BYTES, encoding="utf-8")  # 恰好 16384 字节
    captured = _capture_push_xinjia(monkeypatch)
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(md)}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_SENT
    assert captured["body"] == "a" * queue.XINJIA_BODY_LIMIT_BYTES


def test_xinjia_multi_body_over_16kib_counts_failed(client, env, tmp_path, monkeypatch):
    from src import queue
    run_id = _insert_run("x25m-20261230-000000-sss", "x25m")
    big = tmp_path / "big.json"
    big.write_text(json.dumps({"title": "甲", "body": "字" * 20000}),
                   encoding="utf-8")
    monkeypatch.setattr(notify, "push_xinjia",
                        lambda *a, **k: pytest.fail("超限 body 不得发起推送"))
    cfg = {"kind": "xinjia", "channel": "投资",
           "multi": {"path_glob": f"{tmp_path}/big.json"}}
    assert queue._run_deliver(cfg, "", [], run_id) == notify.STATUS_FAILED


def test_xinjia_sidecar_recursion_error_skipped(client, env, tmp_path, monkeypatch):
    """m7：超深嵌套 JSON 触发 RecursionError → 与非法 JSON 一致按 skipped。"""
    from src import queue
    run_id = _insert_run("x24-20261230-000000-ttt", "x24")
    side = tmp_path / "pick.json"
    side.write_text(json.dumps({"body": "正文"}), encoding="utf-8")

    def boom(*a, **k):
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(queue.json, "loads", boom)
    monkeypatch.setattr(notify, "push_xinjia",
                        lambda *a, **k: pytest.fail("RecursionError 不得推送"))
    cfg = {"kind": "xinjia", "channel": "投资", "payload_from_path": str(side)}
    assert queue._run_deliver(cfg, "", [], run_id) == "skipped"
    queue._run_deliver_and_record(cfg, "", [], run_id)
    assert db.get_run(run_id)["delivery_status"] == "skipped"


# ---------------------------------------------------------------------------
# 「信夹」xinjia：notify.push_xinjia 状态映射（纯标准库，不发真实请求）
# ---------------------------------------------------------------------------

XINJIA_PAYLOAD = {
    "channel": "投资", "priority": "normal", "sensitive": False,
    "title": "测试标题", "summary": "", "body": "测试正文",
    "source": "x9", "dedupe_key": "taskweb:x9:2026-12-30:abc123def456",
}


class _FakeResponse:
    def __init__(self, status, body):
        self.status = status
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeOpener:
    def __init__(self, behavior):
        self.behavior = behavior
        self.requests = []
        self.handlers = ()

    def open(self, req, timeout=None):
        self.requests.append(req)
        if isinstance(self.behavior, Exception):
            raise self.behavior
        status, body = self.behavior
        return _FakeResponse(status, body.encode("utf-8"))


def _monkeypatch_opener(monkeypatch, behavior):
    fake = _FakeOpener(behavior)

    def fake_build(*handlers, **kwargs):
        fake.handlers = handlers
        return fake

    monkeypatch.setattr("urllib.request.build_opener", fake_build)
    return fake


def test_push_xinjia_env_missing_failed(client, env, monkeypatch):
    monkeypatch.delenv("XINJIA_INBOX_BASE_URL", raising=False)
    monkeypatch.delenv("XINJIA_WRITE_TOKEN", raising=False)
    status, detail = notify.push_xinjia(dict(XINJIA_PAYLOAD))
    assert status == notify.STATUS_FAILED
    assert "XINJIA_INBOX_BASE_URL" in detail


def test_push_xinjia_sent_on_201(client, env, monkeypatch):
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081/")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    fake = _monkeypatch_opener(monkeypatch, (201, '{"status":"created","id":"msg_x","seq":1}'))
    status, detail = notify.push_xinjia(dict(XINJIA_PAYLOAD))
    assert status == notify.STATUS_SENT
    assert "msg_x" in detail
    req = fake.requests[0]
    assert req.full_url == "http://xinjia.test:8081/api/v1/messages"  # 尾斜杠已去
    assert req.get_method() == "POST"
    assert req.get_header("Authorization") == \
        "Bearer write_token_0123456789abcdef0123456789abcdef"
    assert req.get_header("Content-type").startswith("application/json")
    body = json.loads(req.data.decode("utf-8"))
    assert body["channel"] == "投资" and body["body"] == "测试正文"


def test_push_xinjia_duplicate_on_200(client, env, monkeypatch):
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    _monkeypatch_opener(monkeypatch, (200, '{"status":"duplicate","id":"msg_x","seq":1}'))
    status, detail = notify.push_xinjia(dict(XINJIA_PAYLOAD))
    assert status == notify.STATUS_DUPLICATE


def test_push_xinjia_http_errors_failed(client, env, monkeypatch):
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    for code in (400, 401, 413, 500):
        fp = _ClosingBytes()
        err = urllib.error.HTTPError("http://xinjia.test:8081/api/v1/messages",
                                     code, "err", {}, fp)
        _monkeypatch_opener(monkeypatch, err)
        status, detail = notify.push_xinjia(dict(XINJIA_PAYLOAD))
        assert status == notify.STATUS_FAILED, code
        assert str(code) in detail
        assert fp.closed_flag, f"HTTPError 响应必须被关闭（HTTP {code}）"  # m4


class _ClosingBytes(io.BytesIO):
    """记录 close 调用的伪响应体（m4：HTTPError 分支必须关闭响应）。"""

    def __init__(self):
        super().__init__(b"{}")
        self.closed_flag = False

    def close(self):
        self.closed_flag = True
        super().close()


def test_push_xinjia_network_uncertain_unknown(client, env, monkeypatch):
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    for exc in (TimeoutError(), ConnectionError("reset by peer"),
                urllib.error.URLError(ConnectionRefusedError())):
        _monkeypatch_opener(monkeypatch, exc)
        status, _ = notify.push_xinjia(dict(XINJIA_PAYLOAD))
        assert status == notify.STATUS_UNKNOWN


def test_push_xinjia_empty_body_failed(client, env, monkeypatch):
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    _monkeypatch_opener(monkeypatch, (200, "{}"))
    status, _ = notify.push_xinjia({**XINJIA_PAYLOAD, "body": ""})
    assert status == notify.STATUS_FAILED


def test_push_xinjia_200_without_duplicate_status_unknown(client, env, monkeypatch):
    """m2：200 但响应体缺失/不可解析/状态非 duplicate → unknown（不确定是否落库）。"""
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    for body in ("", "not json", '{"status":"created"}', '{"unexpected":1}'):
        _monkeypatch_opener(monkeypatch, (200, body))
        status, detail = notify.push_xinjia(dict(XINJIA_PAYLOAD))
        assert status == notify.STATUS_UNKNOWN, f"body={body!r}"
        assert detail.startswith("HTTP 200")


def test_push_xinjia_opener_no_proxy_no_redirect(client, env, monkeypatch):
    """m3：opener 显式清空代理继承（内网直连）且不跟随重定向。"""
    monkeypatch.setenv("XINJIA_INBOX_BASE_URL", "http://xinjia.test:8081")
    monkeypatch.setenv("XINJIA_WRITE_TOKEN", "write_token_0123456789abcdef0123456789abcdef")
    monkeypatch.setenv("http_proxy", "http://evil.proxy:3128")
    monkeypatch.setenv("https_proxy", "http://evil.proxy:3128")
    fake = _monkeypatch_opener(monkeypatch, (201, '{"status":"created"}'))
    status, _ = notify.push_xinjia(dict(XINJIA_PAYLOAD))
    assert status == notify.STATUS_SENT
    proxy_handlers = [h for h in fake.handlers
                      if isinstance(h, urllib.request.ProxyHandler)]
    assert proxy_handlers, "opener 必须包含 ProxyHandler({}) 清空代理"
    assert proxy_handlers[0].proxies == {}
    assert any(isinstance(h, notify._NoRedirectHandler) for h in fake.handlers)
    # 请求 URL 不受代理环境变量影响
    assert fake.requests[0].full_url.startswith("http://xinjia.test:8081/")


def test_render_dedupe_key_placeholders(client, env):
    from datetime import date
    assert notify.render_dedupe_key("a:{today_iso}") == f"a:{date.today().isoformat()}"
    assert notify.render_dedupe_key("a:{today}") == \
        f"a:{date.today().strftime('%Y%m%d')}"
    assert notify.render_dedupe_key("plain") == "plain"


# ---------------------------------------------------------------------------
# 「信夹」xinjia：executor 白名单
# ---------------------------------------------------------------------------

def test_executor_deliver_after_success_allows_xinjia(client, env, monkeypatch):
    from src import executor, queue
    calls = []
    monkeypatch.setattr(queue, "_run_deliver_and_record",
                        lambda cfg, **kw: calls.append((cfg, kw)))
    task = {"id": "x22",
            "deliver": json.dumps({"kind": "xinjia", "channel": "投资",
                                   "require_file": True})}
    executor._deliver_after_success("r22", task)
    assert len(calls) == 1 and calls[0][0]["kind"] == "xinjia"
    assert calls[0][0]["channel"] == "投资"


def test_executor_deliver_after_success_keeps_others(client, env, monkeypatch):
    from src import executor, queue
    calls = []
    monkeypatch.setattr(queue, "_run_deliver_and_record",
                        lambda cfg, **kw: calls.append((cfg, kw)))
    task = {"id": "x23",
            "deliver": json.dumps({"kind": "archive", "channel": "投资"})}
    executor._deliver_after_success("r23", task)
    assert calls == []  # archive 不触发内置推送（既有语义）
