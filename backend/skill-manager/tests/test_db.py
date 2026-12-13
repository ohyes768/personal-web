"""SQLite 状态库表结构与读写测试（design 3.2）。"""

import sqlite3
from contextlib import closing

from src.db import (
    DeploymentRecord,
    GithubCheckRecord,
    HistoryEntry,
    SkillStateStore,
)


def _deployment(**overrides) -> DeploymentRecord:
    values = dict(
        skill_id="macro",
        target="hermes",
        source_revision="sha-1",
        source_path="/mnt/skills-source/macro",
        current_link_target="/mnt/skills-source/macro",
        status="active",
        published_at="2026-09-20T08:00:00+00:00",
    )
    values.update(overrides)
    return DeploymentRecord(**values)


def _history(**overrides) -> HistoryEntry:
    values = dict(
        skill_id="macro",
        target="hermes",
        action="publish",
        result="success",
        previous_link_target=None,
        new_link_target="/mnt/skills-source/macro",
        source_revision="sha-1",
        error=None,
        created_at="2026-09-20T08:00:00+00:00",
    )
    values.update(overrides)
    return HistoryEntry(**values)


def test_creates_expected_tables(tmp_path):
    db_path = tmp_path / "state" / "skills.sqlite3"

    SkillStateStore(db_path)

    with closing(sqlite3.connect(db_path)) as conn:
        rows = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
    assert {"deployment", "deployment_history"} <= {
        row[0] for row in rows
    }


def test_upsert_and_get_deployment(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    record = _deployment()

    store.upsert_deployment(record)

    assert store.get_deployment("macro", "hermes") == record


def test_get_deployment_returns_none_for_unknown_pair(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")

    assert store.get_deployment("nope", "hermes") is None


def test_upsert_deployment_replaces_same_primary_key(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    store.upsert_deployment(_deployment(source_revision="sha-1"))
    updated = _deployment(
        source_revision="sha-2", published_at="2026-09-21T08:00:00+00:00"
    )

    store.upsert_deployment(updated)

    assert store.get_deployment("macro", "hermes") == updated
    assert store.list_deployments() == [updated]


def test_list_deployments_covers_all_targets(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    store.upsert_deployment(_deployment(target="hermes"))
    store.upsert_deployment(_deployment(target="hermes", source_revision="sha-9"))

    records = store.list_deployments()

    assert {record.target for record in records} == {"hermes", "hermes"}


def test_append_history_and_list_with_filter(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    first = _history(created_at="2026-09-20T08:00:00+00:00")
    second = _history(action="unpublish", created_at="2026-09-20T09:00:00+00:00")
    other = _history(skill_id="other", target="hermes")

    store.append_history(first)
    store.append_history(second)
    store.append_history(other)

    assert store.list_history(skill_id="macro", target="hermes") == [first, second]


def test_delete_github_check(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    store.upsert_github_check(
        GithubCheckRecord(
            skill_id="macro",
            repository="https://github.com/a/macro",
            remote_revision="sha-1",
            remote_tags="",
            cached_revision="sha-1",
            result="ok",
            error=None,
            checked_at="2026-09-21T08:00:00+00:00",
        )
    )

    store.delete_github_check("macro")

    assert store.get_github_check("macro") is None


# ---------- initialize_dsh_target：一次性 seed ----------


def _dsh_row(store):
    return store.get_install_target("dsh")


def test_initialize_dsh_target_seeds_once(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    root = tmp_path / "dsh-skills"
    root.mkdir()

    store.initialize_dsh_target(root)

    row = _dsh_row(store)
    assert row["id"] == "dsh"
    assert row["provider"] == "dsh"
    assert row["profile_name"] == "default"
    assert row["name"] == "NAS DSH"
    assert row["last_root"] == str(root.resolve())
    assert row["managed"] == 1


def test_initialize_dsh_target_second_boot_neither_reseeds_nor_renames(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    root = tmp_path / "dsh-skills"
    root.mkdir()
    store.initialize_dsh_target(root)

    # 二次启动：改了 env 根、也模拟管理员改过显示名 —— 都不被覆盖
    renamed = dict(_dsh_row(store))
    renamed["name"] = "自定义名"
    with closing(sqlite3.connect(store.db_path)) as conn, conn:
        conn.execute("UPDATE install_target SET name='自定义名' WHERE id='dsh'")
    store.initialize_dsh_target(tmp_path / "other-root")

    row = _dsh_row(store)
    assert row["name"] == "自定义名"
    assert row["last_root"] == str(root.resolve())
    assert row["managed"] == 1


def test_initialize_dsh_target_keeps_existing_row_on_root_conflict(tmp_path):
    store = SkillStateStore(tmp_path / "state" / "skills.sqlite3")
    existing = tmp_path / "existing-dsh"
    existing.mkdir()
    env_root = tmp_path / "env-dsh"
    env_root.mkdir()
    # 预置一行指向别的目录（模拟人工迁移过的授权）
    with closing(sqlite3.connect(store.db_path)) as conn, conn:
        conn.execute(
            "INSERT INTO install_target (id,provider,profile_name,name,last_root,managed) VALUES ('dsh','dsh','default','人工迁移',?,1)",
            (str(existing.resolve()),),
        )

    store.initialize_dsh_target(env_root)

    row = _dsh_row(store)
    assert row["last_root"] == str(existing.resolve())
    assert row["name"] == "人工迁移"
    assert row["managed"] == 1
    # 审计留痕而不是静默改授权
    with closing(sqlite3.connect(store.db_path)) as conn:
        conn.row_factory = sqlite3.Row
        actions = [r["action"] for r in conn.execute(
            "SELECT action FROM target_config_history WHERE target='dsh'")]
    assert actions == ["seed-root-conflict"]
