"""targets 输出目的（多选 dingtalk/rss/web/xinjia）：登记校验与 API 透出。"""
from __future__ import annotations

from pathlib import Path

from src import db, registry


def _sync(env, text):
    Path(env["tasks_yaml"]).write_text(text, encoding="utf-8")
    return registry.sync_registry()


def test_targets_stored_multi(client, env):
    _sync(env, 'tasks:\n  - id: t1\n    name: x\n    command: echo hi\n'
               '    targets: [rss, dingtalk]\n')
    from src import db

    assert db.get_task("t1")["targets"] == '["rss", "dingtalk"]'


def test_targets_default_empty(client, env):
    _sync(env, 'tasks:\n  - id: t2\n    name: x\n    command: echo hi\n')
    from src import db

    assert db.get_task("t2")["targets"] == '[]'


def test_targets_invalid_rejected(client, env):
    for bad in ("email", "wechat"):
        try:
            _sync(env, f'tasks:\n  - id: t3\n    name: x\n    command: x\n    targets: [{bad}]\n')
        except ValueError as e:
            assert "targets 非法" in str(e)
        else:
            raise AssertionError(f"非法 targets ({bad}) 未拒绝")


def test_targets_web_multi(client, env):
    """rss+web 多选（宏观影响周报投递：RSS Relay + macro 报告看板）。"""
    _sync(env, 'tasks:\n  - id: t5\n    name: x\n    command: python t.py\n'
               '    targets: [rss, web]\n')
    from src import db

    assert db.get_task("t5")["targets"] == '["rss", "web"]'


def test_targets_api_returns(client, env):
    _sync(env, 'tasks:\n  - id: t4\n    name: x\n    command: python t.py\n'
               '    targets: [xinjia]\n')
    row = next(t for t in client.get("/api/tasks").json()["tasks"] if t["id"] == "t4")
    assert row["targets"] == ["xinjia"]
