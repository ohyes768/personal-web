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


def test_multi_step_aggregation(client, env, monkeypatch):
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

    art = tmp_path_glob(1)
    monkeypatch.setattr(notify, "push", boom)
    queue._run_deliver_and_record([card, rss], "回复", [str(art)], run_id)
    assert db.get_run(run_id)["delivery_status"] == "failed"


def tmp_path_glob(n):
    import pathlib, tempfile
    d = pathlib.Path(tempfile.mkdtemp())
    f = d / f"a-{n}.md"
    f.write_text("# x", encoding="utf-8")
    return f
