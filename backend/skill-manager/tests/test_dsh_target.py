"""固定 DSH 目标（id=`dsh`）契约测试。

覆盖：未配置时不出现、一次性 seed、env↔DB 漂移降级、符号链接重定向
拦截、只读（reserved_target）、API 发布/占用 blocked、导出拒绝。
依赖真实 symlink 的用例标 `requires_symlink`（conftest 无特权时跳过）。
"""

from __future__ import annotations

import os
import time
from contextlib import closing
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from src.config import Settings
from src.db import SkillStateStore
from src.services.targets import TargetResolver, TargetUnavailable

PASSWORD = "test-password"


@pytest.fixture()
def roots(tmp_path):
    source_root = tmp_path / "source"
    github_cache = tmp_path / "cache"
    state = tmp_path / "state"
    targets = tmp_path / "targets"
    hermes = targets / "hermes"
    dsh = targets / "dsh" / "skills"
    for directory in (source_root, github_cache, state, hermes, dsh):
        directory.mkdir(parents=True)
    (source_root / "alpha").mkdir()
    (source_root / "alpha" / "SKILL.md").write_text(
        "---\nname: alpha\ndescription: 测试技能\n---\n", encoding="utf-8"
    )
    return SimpleNamespace(
        source_root=source_root,
        github_cache=github_cache,
        state=state,
        targets=targets,
        hermes=hermes,
        dsh=dsh,
    )


def _settings(roots, dsh_root=None):
    return Settings(
        skills_source_root=roots.source_root,
        github_skill_cache_root=roots.github_cache,
        hermes_skills_root=roots.hermes,
        state_dir=roots.state,
        admin_password=PASSWORD,
        dsh_skills_root=dsh_root,
        targets_mount_root=roots.targets,
    )


@pytest.fixture()
def client(roots, monkeypatch):
    monkeypatch.setenv("SKILLS_SOURCE_ROOT", str(roots.source_root))
    monkeypatch.setenv("GITHUB_SKILL_CACHE_ROOT", str(roots.github_cache))
    monkeypatch.setenv("HERMES_SKILLS_ROOT", str(roots.hermes))
    monkeypatch.setenv("SKILL_MANAGER_STATE_DIR", str(roots.state))
    monkeypatch.setenv("SKILL_MANAGER_TARGETS_MOUNT_ROOT", str(roots.targets))
    monkeypatch.setenv("SKILL_MANAGER_ADMIN_PASSWORD", PASSWORD)
    monkeypatch.setenv("SKILL_MANAGER_DSH_SKILLS_ROOT", str(roots.dsh))

    from src.main import app

    with TestClient(app) as test_client:
        test_client.get("/api/skills")  # 预热：对账登记 local alpha
        yield test_client


# ---------- resolver 层 ----------


def test_dsh_absent_without_env(roots, monkeypatch):
    for key in ("SKILL_MANAGER_DSH_SKILLS_ROOT",):
        monkeypatch.delenv(key, raising=False)
    store = SkillStateStore.from_settings(_settings(roots))
    resolver = TargetResolver(_settings(roots), store)

    ids = {row.id for row in resolver.catalog()}
    assert "dsh" not in ids
    with pytest.raises(TargetUnavailable, match="未配置"):
        resolver.root("dsh")


def test_dsh_seeded_and_resolvable(roots):
    store = SkillStateStore.from_settings(_settings(roots))
    resolver = TargetResolver(_settings(roots, roots.dsh), store)

    assert resolver.root("dsh") == roots.dsh.resolve()
    row = next(r for r in resolver.catalog() if r.id == "dsh")
    assert row.provider == "dsh"
    assert row.available and row.configured
    assert not row.editable and not row.deletable


def test_dsh_degrades_on_env_drift(roots):
    store = SkillStateStore.from_settings(_settings(roots))
    TargetResolver(_settings(roots, roots.dsh), store)

    drifted = roots.targets / "dsh-elsewhere" / "skills"
    drifted.mkdir(parents=True)
    resolver = TargetResolver(_settings(roots, drifted), store)

    row = next(r for r in resolver.catalog() if r.id == "dsh")
    assert not row.available
    assert "已变化" in row.unavailable_reason
    with pytest.raises(TargetUnavailable, match="已变化"):
        resolver.root("dsh")


def test_dsh_degrades_on_missing_directory(roots):
    store = SkillStateStore.from_settings(_settings(roots))
    TargetResolver(_settings(roots, roots.dsh), store)
    roots.dsh.rmdir()

    resolver = TargetResolver(_settings(roots, roots.dsh), store)
    row = next(r for r in resolver.catalog() if r.id == "dsh")
    assert not row.available
    with pytest.raises(TargetUnavailable):
        resolver.root("dsh")


@pytest.mark.requires_symlink
def test_dsh_rejects_symlinked_root(roots):
    store = SkillStateStore.from_settings(_settings(roots))
    real = roots.targets / "dsh-real" / "skills"
    real.mkdir(parents=True)
    roots.dsh.rmdir()
    os.symlink(real, roots.dsh, target_is_directory=True)
    TargetResolver(_settings(roots, roots.dsh), store)

    resolver = TargetResolver(_settings(roots, roots.dsh), store)
    row = next(r for r in resolver.catalog() if r.id == "dsh")
    assert not row.available
    assert "符号链接重定向" in row.unavailable_reason


def test_dsh_is_reserved_for_ui_mutations(client):
    catalog = {i["id"]: i for i in client.get("/api/skills/install-targets").json()["items"]}
    dsh = catalog["dsh"]
    assert dsh["provider"] == "dsh" and not dsh["editable"] and not dsh["deletable"]
    revision = dsh["config_revision"]
    renamed = client.patch("/api/skills/install-targets/dsh", json={"name": "X", "expected_revision": revision, "password": PASSWORD})
    assert renamed.status_code == 400 and renamed.json()["code"] == "reserved_target"
    deleted = client.request("DELETE", "/api/skills/install-targets/dsh", json={"expected_revision": revision, "password": PASSWORD})
    assert deleted.status_code == 400 and deleted.json()["code"] == "reserved_target"


# ---------- API 发布链路 ----------


def _preview(client, targets):
    response = client.post("/api/skills/install/preview", json={"skill_ids": ["alpha"], "target_ids": targets})
    assert response.status_code == 200, response.text
    return response.json()


def _execute(client, plan):
    response = client.post("/api/skills/install", json={"plan_id": plan["plan_id"], "request_id": plan["plan_id"], "password": PASSWORD})
    assert response.status_code == 202, response.text
    task_id = response.json()["task_id"]
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        task = client.get(f"/api/skills/install/tasks/{task_id}").json()
        if task["state"] == "done":
            return task
        time.sleep(0.01)
    pytest.fail("install task timed out")


@pytest.mark.requires_symlink
def test_publish_local_skill_to_dsh(client, roots):
    plan = _preview(client, ["dsh"])
    assert [i["action"] for i in plan["items"]] == ["add"]
    task = _execute(client, plan)
    assert [(r["target"], r["status"]) for r in task["results"]] == [("dsh", "success")]
    link = roots.dsh / "alpha"
    assert link.is_symlink() and link.resolve() == (roots.source_root / "alpha").resolve()
    card = client.get("/api/skills").json()["items"][0]
    assert card["deployments"]["dsh"]["status"] == "active"
    # 下架只删受管链接，源目录不动
    assert client.request("DELETE", "/api/skills/alpha/targets/dsh", json={"password": PASSWORD}).status_code == 200
    assert not link.exists() and (roots.source_root / "alpha" / "SKILL.md").is_file()


@pytest.mark.requires_symlink
def test_publish_to_dsh_blocked_by_ordinary_directory(client, roots):
    (roots.dsh / "alpha").mkdir()
    plan = _preview(client, ["dsh"])
    assert [i["action"] for i in plan["items"]] == ["blocked"]
    task = _execute(client, plan)
    assert [(r["target"], r["status"]) for r in task["results"]] == [("dsh", "blocked")]
    assert (roots.dsh / "alpha").is_dir() and not (roots.dsh / "alpha").is_symlink()


def test_dsh_rejected_by_export(client):
    for payload in ({"target": "dsh"}, {"target": "dsh"}):
        assert client.post("/api/skills/alpha/export", json=payload).status_code == 400
    assert client.request("DELETE", "/api/skills/alpha/exports/dsh").status_code == 400


def test_dsh_unavailable_rejects_plan(roots, monkeypatch):
    """env 漂移后 API 安装请求按 target_unavailable 拒绝，无任何写操作。"""
    monkeypatch.setenv("SKILLS_SOURCE_ROOT", str(roots.source_root))
    monkeypatch.setenv("GITHUB_SKILL_CACHE_ROOT", str(roots.github_cache))
    monkeypatch.setenv("HERMES_SKILLS_ROOT", str(roots.hermes))
    monkeypatch.setenv("SKILL_MANAGER_STATE_DIR", str(roots.state))
    monkeypatch.setenv("SKILL_MANAGER_TARGETS_MOUNT_ROOT", str(roots.targets))
    monkeypatch.setenv("SKILL_MANAGER_ADMIN_PASSWORD", PASSWORD)
    drifted = roots.targets / "dsh-elsewhere" / "skills"
    drifted.mkdir(parents=True)
    monkeypatch.setenv("SKILL_MANAGER_DSH_SKILLS_ROOT", str(drifted))
    # 先按正确根 seed 一次（模拟线上已有 dsh_target_v1 迁移），再以漂移 env 启动
    TargetResolver(_settings(roots, roots.dsh), SkillStateStore.from_settings(_settings(roots, roots.dsh)))

    from src.main import app

    with TestClient(app) as test_client:
        test_client.get("/api/skills")
        response = test_client.post("/api/skills/install/preview", json={"skill_ids": ["alpha"], "target_ids": ["dsh"]})
        assert response.status_code == 400
        assert response.json()["code"] == "target_unavailable"
        assert not any(p.is_symlink() for p in roots.dsh.iterdir()) if roots.dsh.exists() else True


# ---------- DSH frontmatter 兼容性预检 ----------


def _write_skill(source_root, dir_name, content):
    skill_dir = source_root / dir_name
    skill_dir.mkdir(exist_ok=True)
    (skill_dir / "SKILL.md").write_text(content, encoding="utf-8")
    return skill_dir


def test_dsh_compat_issue_matrix(roots):
    from src.services.dsh_compat import dsh_compat_issue

    good = _write_skill(roots.source_root, "ok-skill", "---\nname: ok-skill\ndescription: 合规\n---\n")
    assert dsh_compat_issue(good) is None
    quoted = _write_skill(roots.source_root, "quoted", "---\nname: \"quoted-name\"\ndescription: '带引号描述'\n---\n")
    assert dsh_compat_issue(quoted) is None
    chinese = _write_skill(roots.source_root, "cn-skill", "---\nname: 新技能\ndescription: 中文\n---\n")
    assert dsh_compat_issue(chinese) and "kebab-case" in dsh_compat_issue(chinese)
    no_desc = _write_skill(roots.source_root, "no-desc", "---\nname: no-desc\n---\n")
    assert dsh_compat_issue(no_desc) and "description" in dsh_compat_issue(no_desc)
    empty_desc = _write_skill(roots.source_root, "empty-desc", "---\nname: empty-desc\ndescription: \"\"\n---\n")
    assert dsh_compat_issue(empty_desc) and "description" in dsh_compat_issue(empty_desc)
    no_fm = _write_skill(roots.source_root, "no-fm", "正文没有围栏\n")
    assert dsh_compat_issue(no_fm) and "frontmatter" in dsh_compat_issue(no_fm)
    block = _write_skill(roots.source_root, "block-name", "---\nname: |\n  多行\ndescription: 合规\n---\n")
    assert dsh_compat_issue(block) and "name" in dsh_compat_issue(block)


@pytest.mark.requires_symlink
def test_dsh_blocks_incompatible_skill_on_both_paths(client, roots):
    """不兼容 frontmatter：对 dsh 的 plan 与 publish 都 blocked；Hermes 不受影响。"""
    _write_skill(roots.source_root, "cn-skill", "---\nname: 新技能\ndescription: 中文\n---\n")
    client.get("/api/skills")  # 对账登记 cn-skill

    plan = client.post("/api/skills/install/preview", json={"skill_ids": ["cn-skill"], "target_ids": ["dsh"]}).json()
    assert plan["items"][0]["action"] == "blocked"
    assert "DSH 不兼容" in plan["items"][0]["reason"]

    published = client.post("/api/skills/publish", json={"password": PASSWORD, "items": [{"skill_id": "cn-skill", "targets": ["dsh"]}]})
    assert published.status_code == 200
    assert published.json()["items"][0]["status"] == "blocked"
    assert "DSH 不兼容" in published.json()["items"][0]["error"]
    assert not (roots.dsh / "cn-skill").exists()

    # 同一 Skill 对 Hermes 目标不受预检影响
    hermes_plan = client.post("/api/skills/install/preview", json={"skill_ids": ["cn-skill"], "target_ids": ["hermes"]}).json()
    assert hermes_plan["items"][0]["action"] == "add"


@pytest.mark.requires_symlink
def test_dsh_allows_unpublish_after_source_becomes_incompatible(client, roots):
    """已发布的链接在下架时不受预检影响（预检只挡发布/安装）。"""
    _write_skill(roots.source_root, "alpha", "---\nname: alpha\ndescription: 测试技能\n---\n")
    plan = _preview(client, ["dsh"])
    _execute(client, plan)
    link = roots.dsh / "alpha"
    assert link.is_symlink()
    (roots.source_root / "alpha" / "SKILL.md").write_text("---\nname: 新技能\ndescription: x\n---\n", encoding="utf-8")
    assert client.request("DELETE", "/api/skills/alpha/targets/dsh", json={"password": PASSWORD}).status_code == 200
    assert not link.exists()


def test_dsh_compat_rejects_invalid_invocation_booleans(roots):
    from src.services.dsh_compat import dsh_compat_issue

    bad = _write_skill(roots.source_root, "bad-invocation", "---\nname: bad-invocation\ndescription: 合规\ndisable-model-invocation: 是\n---\n")
    issue = dsh_compat_issue(bad)
    assert issue and "disable-model-invocation" in issue and "布尔" in issue
    block = _write_skill(roots.source_root, "block-invocation", "---\nname: block-invocation\ndescription: 合规\nuser-invocable: |\n  多行\n---\n")
    assert dsh_compat_issue(block) and "user-invocable" in dsh_compat_issue(block)
    for good_value in ("true", "FALSE", "Yes", "off", "1", "0", '"true"', "'no'"):
        path = _write_skill(roots.source_root, f"good-invocation-{good_value.strip(chr(34)+chr(39)).lower()}", f"---\nname: good-invocation\ndescription: 合规\ndisable-model-invocation: {good_value}\n---\n")
        assert dsh_compat_issue(path) is None, good_value
