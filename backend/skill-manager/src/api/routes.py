"""HTTP 路由边界（design 7）：公开只读端点 + 密码保护的写端点。

- 公开：列表、GitHub 扫描、更新检查、发布计划（计划绝不改文件系统）；
- 密码（R5）：登记 GitHub Skill、发布、回滚、下架；
- 错误契约统一 `{"code": "...", "message": 中文, 可选 "item_id"}`：
  非法 id/path/target → 400；冲突 → 409；未知 skill → 404；
  批量发布以 200 + 逐项 status/code 表达部分成功（单项失败不回滚他项）；
- 服务端从注册表解析全部文件系统路径，调用方只能传 id 与 target 枚举。
"""

from __future__ import annotations

import logging
import re
import sqlite3
import subprocess
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from src.api.dependencies import (
    ensure_admin_password,
    get_git_cache,
    get_publisher,
    get_registry,
    get_settings,
    get_store,
    get_task_manager,
)
from src.config import Settings
from src.db import DeploymentRecord, GithubCheckRecord, HistoryEntry, SkillStateStore
from src.models import (
    AdminPasswordRequest,
    AsyncTaskCreatedResponse,
    CheckUpdatesRequest,
    DeleteSkillResponse,
    ExportRequest,
    CreateExportTarget,
    ExportTarget,
    ExportTargetList,
    UpdateExportTarget,
    is_install_target,
    PlanItem,
    PlanResponse,
    PublishBatchResult,
    PublishPlanRequest,
    PublishRequest,
    PublishResultItem,
    RegisterGithubBatchRequest,
    RegisterGithubSkillRequest,
    RegistrySkill,
    ScanRequest,
    SkillCard,
    SkillId,
    SkillListResponse,
    SkillSource,
    SKILL_ID_PATTERN,
    TargetDeployment,
    target_kind,
    TaskSnapshot,
    UnpublishResponse,
    UpdateCheckItem,
    UpdateCheckResponse,
    UpdateInfo,
    UpdateSkillTagsRequest,
    UpdateSkillTagsResponse,
)
from src.services.git_cache import (
    GitCacheError,
    GitCacheService,
    InvalidRepositoryError,
    UnreachableRepositoryError,
)
from src.services.publisher import (
    InvalidSourceError,
    PublishBlockedError,
    Publisher,
    PublisherError,
    force_remove_tree,
    resolve_github_source,
    resolve_registry_source,
    validated_source,
)
from src.services.exporting import build_zip, content_hash, dir_hash, snapshot_files
from src.services.operation_lock import operation_lock
from src.services.registry import RegistryService, RegistryValidationError
from src.services.task_manager import GithubTaskManager
from src.services.targets import TargetUnavailable, TargetConfigError
from src.services.dsh_compat import dsh_compat_issue

router = APIRouter(prefix="/api")

logger = logging.getLogger(__name__)

_ID_RE = re.compile(SKILL_ID_PATTERN)


# ---------- 公开：Skill 列表 ----------


@router.get("/skills/install-targets")
def install_targets(publisher: Publisher = Depends(get_publisher)):
    return {"items": publisher.targets.catalog()}


# Target writes share the installation lock, and DB methods recheck inside transactions.
from src.models import CreateInstallTarget, RenameInstallTarget, RemoveInstallTarget


def _target_config_response(action, target=None, store=None):
    try:
        return action()
    except TargetConfigError as exc:
        raise HTTPException(400 if exc.code != 'target_not_found' else 404, detail={"code":exc.code,"message":str(exc)}) from exc
    except (TargetUnavailable,OSError,RuntimeError) as exc:
        raise HTTPException(400,detail={"code":"target_unavailable","message":str(exc)}) from exc
    except ValueError as exc:
        code = str(exc)
        messages = {"target_exists":"此 profile 已登记", "target_changed":"目标已变化，请刷新后重试", "target_in_use":"此目标仍有已安装 Skill，请先下架", "target_identity_conflict":"目标身份或目录冲突，请保留原映射", "target_not_found":"目标不存在"}
        detail = {"code":code,"message":messages.get(code,code)}
        if code=='target_in_use' and target and store:
            active = [r.skill_id for r in store.list_deployments() if r.target==target and r.status=='active']
            detail.update(active_installation_count=len(active),skill_ids=active)
        raise HTTPException(404 if code=='target_not_found' else 409,detail=detail) from exc


@router.get('/skills/install-targets/profiles')
def available_profiles(publisher: Publisher = Depends(get_publisher)):
    with operation_lock:
        return {"items":_target_config_response(publisher.targets.profiles)}


@router.post('/skills/install-targets', status_code=201)
def create_install_target(req: CreateInstallTarget, settings: Settings = Depends(get_settings), publisher: Publisher = Depends(get_publisher)):
    ensure_admin_password(settings,req.password)
    with operation_lock:
        row = _target_config_response(lambda: publisher.targets.create(req.profile_name,req.name))
        return next(item for item in publisher.targets.catalog() if item.id==row['id'])


@router.patch('/skills/install-targets/{target}')
def rename_install_target(target: str, req: RenameInstallTarget, settings: Settings = Depends(get_settings), publisher: Publisher = Depends(get_publisher)):
    ensure_admin_password(settings,req.password)
    with operation_lock:
        _target_config_response(lambda: publisher.targets.mutate(target,req.expected_revision,req.name),target,publisher.store)
        return next(item for item in publisher.targets.catalog() if item.id==target)


@router.delete('/skills/install-targets/{target}')
def remove_install_target(target: str, req: RemoveInstallTarget, settings: Settings = Depends(get_settings), publisher: Publisher = Depends(get_publisher)):
    ensure_admin_password(settings,req.password)
    with operation_lock:
        _target_config_response(lambda: publisher.targets.mutate(target,req.expected_revision),target,publisher.store)
        return {"id":target,"status":"removed"}


@router.get("/skills", response_model=SkillListResponse)
def list_skills(
    registry: RegistryService = Depends(get_registry),
    store: SkillStateStore = Depends(get_store),
    settings: Settings = Depends(get_settings),
    git_cache: GitCacheService = Depends(get_git_cache),
    publisher: Publisher = Depends(get_publisher),
) -> SkillListResponse:
    """左栏卡片：先对账自研目录再返回注册表 + 部署状态 + 更新检查。

    对账失败（源库不可达/登记写库异常）只记日志，列表降级为现有登记，
    绝不因同步问题返回 5xx（PRD R4）。
    """
    try:
        synced = registry.sync_local()
        if synced:
            logger.info("local sync: registered %d new skills", synced)
    except (OSError, RegistryValidationError, sqlite3.Error) as exc:
        logger.warning("local sync failed, falling back to existing registry: %s", exc)
    skills = registry.list_skills()
    deployments: dict[str, dict[str, TargetDeployment]] = {}
    known = {skill.id: skill for skill in skills}
    cache_revisions: dict[str, str] = {}
    for skill in skills:
        if skill.source is SkillSource.GITHUB:
            repository = str(skill.repository)
            if repository not in cache_revisions:
                try:
                    cache_revisions[repository] = git_cache.current_revision(skill)
                except (GitCacheError, OSError):
                    cache_revisions[repository] = ""
    resolver = publisher.targets
    hashes: dict[str, str | None] = {}
    for record in store.list_deployments():
        # 账实核对：active 链接必须能解析到目录；直链版本反映共享缓存 HEAD。
        is_export = not is_install_target(record.target)
        stale = False
        if is_export and record.content_hash and record.status == "active":
            if record.skill_id not in hashes:
                try:
                    skill = known.get(record.skill_id)
                    hashes[record.skill_id] = dir_hash(_export_source(settings, git_cache, skill)) if skill else None
                except (OSError, HTTPException, InvalidSourceError):
                    hashes[record.skill_id] = None
            stale = hashes[record.skill_id] != record.content_hash
        link_missing = False
        revision = record.source_revision
        link_target = record.current_link_target
        if not is_export and record.status == "active":
            try:
                link = resolver.root(record.target) / record.skill_id
                link_missing = not (link.is_symlink() and link.is_dir())
            except TargetUnavailable:
                link_missing = True
                link = None
            skill = known.get(record.skill_id)
            if not link_missing and skill and skill.source is SkillSource.LOCAL:
                try:
                    link_missing = link.resolve() != resolve_registry_source(settings, skill)
                except InvalidSourceError:
                    link_missing = True
            if not link_missing and skill and skill.source is SkillSource.GITHUB:
                try:
                    source = resolve_github_source(settings, skill, git_cache.repo_cache_dir(str(skill.repository)))
                    if link.resolve() == source:
                        revision = cache_revisions.get(str(skill.repository), "")
                        link_target = str(source)
                    else:
                        stale = True
                        link_missing = True
                except InvalidSourceError:
                    link_missing = True
        deployments.setdefault(record.skill_id, {})[record.target] = TargetDeployment(
            status=record.status,
            revision=revision,
            published_at=record.published_at,
            link_target=link_target,
            link_missing=link_missing,
            stale=stale,
            content_hash=record.content_hash,
        )
    cards = [
        _build_card(
            settings,
            skill,
            deployments.get(skill.id, {}),
            store.latest_repository_check(str(skill.repository)) if skill.source is SkillSource.GITHUB else None,
            # 与 ensure_cached 决定 fetch/clone 的口径一致：仓库维度共享缓存
            # 的存在性（纯文件系统判断，零 git 子进程）；注册表随源库同步
            # 而缓存环境本地，缺失属常态
            cache_missing=skill.source is SkillSource.GITHUB
            and not git_cache.cache_present(str(skill.repository)),
            cached_revision=cache_revisions.get(str(skill.repository)),
        )
        for skill in skills
    ]
    return SkillListResponse(items=cards)


def _require_target_kind(target: str, kind: str) -> None:
    if target_kind(target) != kind:
        raise HTTPException(status_code=400, detail={
            "code": "invalid_target_kind",
            "message": "外部目标请在卡片上导出，不走发布" if kind == "link" else "只有外部 Windows 目标支持导出；NAS 目标请使用发布",
        })


def _require_export_target(store: SkillStateStore, target: str, *, active: bool = False) -> ExportTarget:
    if is_install_target(target):
        _require_target_kind(target, "export")
    item = store.get_export_target(target)
    if item is None:
        raise HTTPException(400, detail={"code": "invalid_target", "message": "导出目标不存在，请刷新目标列表"})
    if active and not item.enabled:
        raise HTTPException(400, detail={"code": "target_disabled", "message": "导出目标已停用"})
    return item


@router.get("/export-targets", response_model=ExportTargetList)
def list_export_targets(store: SkillStateStore = Depends(get_store)) -> ExportTargetList:
    return ExportTargetList(items=store.list_export_targets())


@router.post("/export-targets", response_model=ExportTarget, status_code=201)
def create_export_target(req: CreateExportTarget, store: SkillStateStore = Depends(get_store)) -> ExportTarget:
    if is_install_target(req.id) or req.id == "openclaw":
        raise HTTPException(400, detail={"code": "reserved_target", "message": "此 ID 已保留给 NAS 发布目标"})
    try:
        return store.create_export_target(req)
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, detail={"code": "target_exists", "message": "目标 ID 已存在，请使用其他 ID"}) from exc


@router.patch("/export-targets/{target}", response_model=ExportTarget)
def update_export_target(target: str, req: UpdateExportTarget, store: SkillStateStore = Depends(get_store)) -> ExportTarget:
    updated = store.update_export_target(target, req)
    if updated is None:
        raise HTTPException(404, detail={"code": "target_not_found", "message": "导出目标不存在"})
    return updated


@router.delete("/export-targets/{target}")
def delete_export_target(target: str, store: SkillStateStore = Depends(get_store)) -> dict[str, str]:
    try:
        removed = store.delete_export_target(target)
    except ValueError as exc:
        raise HTTPException(409, detail={"code": "target_in_use", "message": "此目标仍有导出记录，请先在 Skill 卡片清除全部记录"}) from exc
    if not removed:
        raise HTTPException(404, detail={"code": "target_not_found", "message": "导出目标不存在"})
    return {"id": target, "status": "removed"}


def _export_source(settings: Settings, git_cache: GitCacheService, skill: RegistrySkill) -> Path:
    if skill.source is SkillSource.LOCAL:
        return resolve_registry_source(settings, skill)
    if not git_cache.cache_present(str(skill.repository)):
        raise HTTPException(status_code=400, detail={"code": "cache_missing_export", "message": "缓存缺失，请先 Clone 再导出"})
    repo = git_cache.repo_cache_dir(str(skill.repository)).resolve()
    source = (repo / skill.path).resolve()
    if not source.is_relative_to(repo):
        raise InvalidSourceError("skill path is outside repository cache")
    return validated_source(settings, source)


@router.get("/skills/{skill_id}/collection/download")
def download_collection(
    skill_id: str,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    git_cache: GitCacheService = Depends(get_git_cache),
) -> Response:
    """Download the complete cached repository, independent of member registration."""
    skill = _require_known_skill(registry, _require_skill_id(skill_id))
    if skill.source is not SkillSource.GITHUB:
        raise HTTPException(400, detail={"code": "invalid_source", "message": "合集下载仅支持 GitHub 仓库"})
    try:
        # Keep checkout from changing the repository while its bytes are read.
        with operation_lock:
            canonical = git_cache.normalize_repository(str(skill.repository))
            repo = git_cache.repo_cache_dir(canonical).resolve()
            if not repo.is_relative_to(settings.github_skill_cache_root.resolve()):
                raise InvalidSourceError("repository is outside the GitHub cache root")
            if not git_cache.cache_present(canonical):
                raise HTTPException(400, detail={"code": "cache_missing_export", "message": "缓存缺失，请先恢复仓库缓存再下载合集"})
            files = snapshot_files(repo)
            if not files:
                raise InvalidSourceError("repository contains no downloadable files")
        digest = content_hash(files)
        archive = build_zip(files)
    except (InvalidSourceError, GitCacheError, OSError) as exc:
        raise HTTPException(400, detail={"code": "source_unavailable", "message": f"合集仓库不可用：{exc}"}) from exc
    return Response(archive, media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{git_cache.repo_cache_dir(canonical).name}-collection-{digest[:12]}.zip"',
    })


@router.post("/skills/{skill_id}/export")
def export_skill(
    skill_id: str,
    req: ExportRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    store: SkillStateStore = Depends(get_store),
    git_cache: GitCacheService = Depends(get_git_cache),
) -> Response:
    _require_export_target(store, req.target, active=True)
    skill = _require_known_skill(registry, _require_skill_id(skill_id))
    try:
        source = _export_source(settings, git_cache, skill)
        files = snapshot_files(source)
        digest = content_hash(files)
        archive = build_zip(files)
    except (InvalidSourceError, OSError) as exc:
        raise HTTPException(status_code=400, detail={"code": "source_unavailable", "message": f"源目录不可用：{exc}"}) from exc
    revision = ""
    try:
        if skill.source is SkillSource.GITHUB:
            revision = git_cache.current_revision(skill)
        else:
            result = subprocess.run(["git", "-C", str(settings.skills_source_root), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=10, check=False)
            revision = result.stdout.strip() if result.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired, GitCacheError):
        pass
    now = datetime.now(UTC).isoformat()
    record = DeploymentRecord(
        skill_id=skill.id, target=req.target, source_revision=revision,
        source_path=skill.path, current_link_target="export", status="active",
        published_at=now, content_hash=digest,
    )
    entry = HistoryEntry(
        skill_id=skill.id, target=req.target, action="export", result="ok",
        previous_link_target=None, new_link_target="export", source_revision=revision,
        error=None, created_at=now,
    )
    try:
        store.record_export(record, entry)
    except ValueError as exc:
        raise HTTPException(400, detail={"code": str(exc), "message": "导出目标已删除或停用，请刷新后重试"}) from exc
    return Response(archive, media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{skill.id}-{digest[:12]}.zip"',
    })


@router.delete("/skills/{skill_id}/exports/{target}")
def delete_export(
    skill_id: str, target: str,
    registry: RegistryService = Depends(get_registry),
    store: SkillStateStore = Depends(get_store),
) -> dict[str, str]:
    _require_export_target(store, target)
    _require_known_skill(registry, _require_skill_id(skill_id))
    store.delete_deployments(skill_id, target)
    return {"skill_id": skill_id, "target": target, "status": "removed"}


def _build_card(
    settings: Settings,
    skill: RegistrySkill,
    deployments: dict[str, TargetDeployment],
    check: GithubCheckRecord | None,
    cache_missing: bool = False,
    cached_revision: str | None = None,
) -> SkillCard:
    update: UpdateInfo | None = None
    if check is not None and check.result == "ok":
        update = UpdateInfo(
            skill_id=skill.id,
            repository=check.repository,
            remote_revision=check.remote_revision,
            remote_tags=[tag for tag in check.remote_tags.split(",") if tag],
            cached_revision=check.cached_revision if cached_revision is None else cached_revision,
            has_update=check.remote_revision != (check.cached_revision if cached_revision is None else cached_revision),
            checked_at=check.checked_at,
        )
    source_missing = (
        skill.source is SkillSource.LOCAL
        and not (settings.skills_source_root / skill.path / "SKILL.md").is_file()
    )
    return SkillCard(
        id=skill.id,
        name=skill.name,
        source=skill.source,
        path=skill.path,
        repository=str(skill.repository) if skill.repository else None,
        tags=skill.tags,
        summary=skill.summary,
        status=skill.status,
        deployments=deployments,
        update=update,
        cache_missing=cache_missing,
        source_missing=source_missing,
    )


# ---------- 公开：GitHub 扫描 ----------


@router.post(
    "/skills/github/scan",
    response_model=AsyncTaskCreatedResponse,
    status_code=202,
)
def scan_github_repository(
    req: ScanRequest,
    git_cache: GitCacheService = Depends(get_git_cache),
    task_manager: GithubTaskManager = Depends(get_task_manager),
) -> AsyncTaskCreatedResponse:
    """发起后台扫描任务：≤30s ls-remote 可达性预检同步完成（AC1）。

    预检不可达快速 400，不创建任务；可达则启动后台 clone+扫描并立即
    202（PRD R1），进度与候选列表经任务快照轮询获取（design §5）。
    """
    canonical = ""
    try:
        canonical = git_cache.normalize_repository(req.repository)
        logger.info("scan github start: repository=%s", canonical)
        if not git_cache.cached_scan_available(canonical):
            git_cache.verify_reachable(canonical)
    except InvalidRepositoryError as exc:
        logger.warning(
            "scan github invalid repository: error_type=%s", type(exc).__name__
        )
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_repository", "message": f"仓库地址无效：{exc}"},
        ) from exc
    except UnreachableRepositoryError:
        logger.warning("scan github unreachable: repository=%s", canonical)
        raise HTTPException(
            status_code=400,
            detail={
                "code": "unreachable",
                "message": "仓库不存在或当前网络无法访问",
            },
        )
    snapshot = task_manager.start_scan(req.repository)
    logger.info(
        "scan github task created: repository=%s task_id=%s",
        canonical,
        snapshot.task_id,
    )
    return AsyncTaskCreatedResponse(task_id=snapshot.task_id, kind="scan")


@router.get("/skills/github/tasks/{task_id}", response_model=TaskSnapshot)
def get_github_task(
    task_id: str,
    task_manager: GithubTaskManager = Depends(get_task_manager),
) -> TaskSnapshot:
    """三种 GitHub 任务共用的快照轮询端点（PRD R4 / design §5）。

    不存在、已被回收（完结 30 分钟后惰性回收）或随服务重启丢失的任务
    统一 404 `task_not_found`。
    """
    snapshot = task_manager.get(task_id)
    if snapshot is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "task_not_found",
                "message": "任务不存在或已回收（服务重启会丢失进行中的任务）",
            },
        )
    return TaskSnapshot.model_validate(snapshot, from_attributes=True)


# ---------- 密码：登记 GitHub Skill ----------


@router.post(
    "/skills/github",
    response_model=AsyncTaskCreatedResponse,
    status_code=202,
)
def register_github_skill(
    req: RegisterGithubSkillRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    git_cache: GitCacheService = Depends(get_git_cache),
    task_manager: GithubTaskManager = Depends(get_task_manager),
) -> AsyncTaskCreatedResponse:
    """登记候选目录：密码与可达性预检同步完成，clone/入库在后台任务执行。

    skill id 由服务端从仓库与路径派生；缓存落地、注册表 upsert 及其错误
    （download_timeout/cache_failed/registry_conflict 等）均经任务快照
    表达（design §2/§5）。密码只在本次同步请求体内校验，任务上下文无
    密码字段（AC5）。
    """
    ensure_admin_password(settings, req.password)
    try:
        canonical = git_cache.normalize_repository(req.repository)
    except GitCacheError as exc:
        logger.warning(
            "register github invalid repository: error=%s", type(exc).__name__
        )
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_repository", "message": f"仓库地址无效：{exc}"},
        ) from exc
    try:
        if not git_cache.cached_scan_available(canonical):
            git_cache.verify_reachable(canonical)
    except UnreachableRepositoryError:
        logger.warning("register github unreachable: repository=%s", canonical)
        raise HTTPException(
            status_code=400,
            detail={
                "code": "unreachable",
                "message": "仓库不存在或当前网络无法访问",
            },
        )
    skill_id = _derive_skill_id(registry, canonical, req.path)
    skill = RegistrySkill(
        id=skill_id,
        name=req.name,
        source=SkillSource.GITHUB,
        path=req.path,
        repository=canonical,
        tags=req.tags,
        summary=req.summary,
        shared_paths=req.shared_paths,
    )
    logger.info(
        "register github start: skill=%s repository=%s path=%r",
        skill_id, canonical, req.path,
    )
    snapshot = task_manager.start_register(skill)
    logger.info(
        "register github task created: skill=%s task_id=%s",
        skill_id,
        snapshot.task_id,
    )
    return AsyncTaskCreatedResponse(task_id=snapshot.task_id, kind="register")


def _derive_skill_id(
    registry: RegistryService,
    canonical: str,
    path: str,
    reserved: set[str] | None = None,
) -> str:
    """从仓库与路径派生稳定 slug；与现有条目冲突时追加序号。

    `reserved` 是本批已派生的 id 集合（批量登记批内冲突预防，design §5.2）。
    """
    existing = {s.id for s in registry.list_skills()}
    if reserved:
        existing |= reserved
    repo_name = canonical.rstrip("/").rsplit("/", 1)[-1]
    parts = [repo_name]
    if path not in (".", ""):
        parts.append(re.sub(r"[^A-Za-z0-9]+", "-", path).strip("-").split("-")[-1])
    slug = re.sub(r"[^a-z0-9]+", "-", "-".join(parts).lower()).strip("-")
    if not slug:
        slug = "skill"
    slug = slug[:63].rstrip("-") or "skill"
    if not _ID_RE.match(slug):
        slug = f"skill-{slug}"[:63].rstrip("-")
    candidate = slug
    counter = 2
    while candidate in existing:
        candidate = f"{slug}-{counter}"
        counter += 1
    return candidate


@router.post(
    "/skills/github/batch",
    response_model=AsyncTaskCreatedResponse,
    status_code=202,
)
def register_github_batch(
    req: RegisterGithubBatchRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    git_cache: GitCacheService = Depends(get_git_cache),
    task_manager: GithubTaskManager = Depends(get_task_manager),
) -> AsyncTaskCreatedResponse:
    """批量登记同一仓库的多个候选目录（design §5.2）。

    同步段：密码、地址规范化、可达性预检、items 预校验（path 相对、
    批内去重）与 skill id 派生（批内冲突预防）。后台段仓库级 clone
    一次 + 逐项校验/登记，逐项成败经任务快照 `results` 表达（部分成功
    语义）；密码只在同步请求体内校验，任务上下文无密码字段（AC5）。
    """
    ensure_admin_password(settings, req.password)
    try:
        canonical = git_cache.normalize_repository(req.repository)
    except GitCacheError as exc:
        logger.warning(
            "register github batch invalid repository: error=%s", type(exc).__name__
        )
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_repository", "message": f"仓库地址无效：{exc}"},
        ) from exc
    try:
        if not git_cache.cached_scan_available(canonical):
            git_cache.verify_reachable(canonical)
    except UnreachableRepositoryError:
        logger.warning("register github batch unreachable: repository=%s", canonical)
        raise HTTPException(
            status_code=400,
            detail={
                "code": "unreachable",
                "message": "仓库不存在或当前网络无法访问",
            },
        )
    seen_paths: set[str] = set()
    derived: set[str] = set()
    skills: list[RegistrySkill] = []
    for item in req.items:
        path = item.path.strip()
        # github path 是仓库内 posix 相对路径：WindowsPath("/etc") 无盘符
        # 不算绝对路径，必须用 PurePosixPath 判定（与 registry 同口径）
        relative = PurePosixPath(path)
        if path in seen_paths or relative.is_absolute() or ".." in relative.parts:
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "invalid_path",
                    "message": f"候选路径无效或重复：{item.path!r}",
                },
            )
        seen_paths.add(path)
        skill_id = _derive_skill_id(registry, canonical, path, reserved=derived)
        derived.add(skill_id)
        skills.append(
            RegistrySkill(
                id=skill_id,
                name=item.name,
                source=SkillSource.GITHUB,
                path=path,
                repository=canonical,
                tags=item.tags,
                summary=item.summary,
                shared_paths=req.shared_paths,
            )
        )
    logger.info(
        "register github batch start: repository=%s items=%d shared_paths=%s",
        canonical,
        len(skills),
        req.shared_paths,
    )
    snapshot = task_manager.start_register_batch(canonical, skills)
    logger.info(
        "register github batch task created: repository=%s task_id=%s",
        canonical,
        snapshot.task_id,
    )
    return AsyncTaskCreatedResponse(
        task_id=snapshot.task_id, kind="register_batch"
    )


# ---------- 密码：重建 GitHub 缓存（Clone） ----------


@router.post(
    "/skills/github/{skill_id}/clone",
    response_model=AsyncTaskCreatedResponse,
    status_code=202,
)
def clone_github_cache(
    skill_id: str,
    req: AdminPasswordRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    git_cache: GitCacheService = Depends(get_git_cache),
    task_manager: GithubTaskManager = Depends(get_task_manager),
) -> AsyncTaskCreatedResponse:
    """重建本环境缺失的 GitHub 缓存：后台任务执行，202 返回任务 id。

    语义与登记流程一致（design 5）：任务内 `check_update()` 只读 ls-remote
    → `ensure_cached()` clone/fetch 并检出远端 revision。刻意不走
    `_ensure_cached_at_recorded_revision`——它在无成功检查记录时是 no-op，
    对"缓存根本不存在"的场景无效。只写 GITHUB_SKILL_CACHE_ROOT 之内。
    """
    ensure_admin_password(settings, req.password)
    skill = _require_known_skill(registry, _require_skill_id(skill_id))
    if skill.source is not SkillSource.GITHUB:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_skill",
                "message": f"skill {skill.id} 不是 GitHub 来源，无需 Clone 缓存",
                "item_id": skill.id,
            },
        )
    # 可达性预检同步完成（R3）：不可达快速 400，不创建任务
    try:
        canonical = git_cache.normalize_repository(str(skill.repository))
        git_cache.verify_reachable(canonical)
    except InvalidRepositoryError as exc:
        logger.warning(
            "clone cache invalid repository: skill=%s error_type=%s",
            skill.id,
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_repository", "message": f"仓库地址无效：{exc}"},
        ) from exc
    except UnreachableRepositoryError:
        logger.warning("clone cache unreachable: skill=%s", skill.id)
        raise HTTPException(
            status_code=400,
            detail={
                "code": "unreachable",
                "message": "仓库不存在或当前网络无法访问",
            },
        )
    logger.info("clone cache start: skill=%s repository=%s", skill.id, skill.repository)
    snapshot = task_manager.start_clone(skill)
    logger.info(
        "clone cache task created: skill=%s task_id=%s",
        skill.id,
        snapshot.task_id,
    )
    return AsyncTaskCreatedResponse(task_id=snapshot.task_id, kind="clone_cache")


# ---------- 公开：更新检查 ----------


@router.post("/skills/check-updates", response_model=UpdateCheckResponse)
def check_updates(
    req: CheckUpdatesRequest,
    registry: RegistryService = Depends(get_registry),
    git_cache: GitCacheService = Depends(get_git_cache),
) -> UpdateCheckResponse:
    """只读检查远端/缓存版本差异；绝不 fetch 缓存、绝不发布（R3）。"""
    skills = registry.list_skills()
    selected = [
        skill
        for skill in skills
        if skill.source is SkillSource.GITHUB
        and (not req.skill_ids or skill.id in req.skill_ids)
    ]
    reported = {skill.id for skill in selected}
    items: list[UpdateCheckItem] = [
        UpdateCheckItem(skill_id=skill_id, result="error", error="未知 skill，或该 skill 不是 GitHub 来源")
        for skill_id in req.skill_ids
        if skill_id not in reported
    ]
    for skill in selected:
        try:
            items.append(
                UpdateCheckItem(
                    skill_id=skill.id, result="ok", info=git_cache.check_update(skill)
                )
            )
        except GitCacheError as exc:
            items.append(
                UpdateCheckItem(skill_id=skill.id, result="error", error=str(exc))
            )
    return UpdateCheckResponse(items=items)


# ---------- 公开：发布计划 ----------


@router.post("/skills/publish/plan", response_model=PlanResponse)
def publish_plan(
    req: PublishPlanRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    store: SkillStateStore = Depends(get_store),
    git_cache: GitCacheService = Depends(get_git_cache),
    publisher: Publisher = Depends(get_publisher),
) -> PlanResponse:
    """右栏计划预览：逐项 add/update/unchanged/blocked；只读（design 4.2）。"""
    for item in req.items:
        for target in item.targets:
            _require_target_kind(target, "link")
            try:
                publisher.targets.root(target)
            except TargetUnavailable as exc:
                raise HTTPException(400, detail={"code": "target_unavailable", "message": str(exc)}) from exc
    known = {skill.id: skill for skill in registry.list_skills()}
    items: list[PlanItem] = []
    for queue_item in req.items:
        skill = known.get(queue_item.skill_id)
        if skill is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "skill_not_found",
                    "message": f"未知 skill：{queue_item.skill_id}",
                    "item_id": queue_item.skill_id,
                },
            )
        for target in queue_item.targets:
            items.append(
                _plan_one(settings, store, git_cache, publisher, skill, target)
            )
    return PlanResponse(items=items)


def _plan_one(
    settings: Settings,
    store: SkillStateStore,
    git_cache: GitCacheService,
    publisher: Publisher,
    skill: RegistrySkill,
    target: str,
) -> PlanItem:
    """单项计划：解析受控源 + 检查目标现状，绝不写入文件系统。

    GitHub 使用仓库缓存的登记目录；同一链接路径下仍须比较缓存版本，
    防止有待更新内容时被误判 unchanged。预览不 fetch、不写文件。
    """
    planned_revision = ""
    try:
        if skill.source is SkillSource.GITHUB:
            canonical = git_cache.normalize_repository(str(skill.repository))
            if not git_cache.cache_present(canonical):
                raise InvalidSourceError(
                    f"仓库缓存缺失（{canonical}），请先 Clone 后再发布"
                )
            git_cache.ensure_skill_path_cached(skill)
            planned_revision = _planned_revision(store, git_cache, skill)
            source = resolve_github_source(settings, skill, git_cache.repo_cache_dir(canonical))
        else:
            source = resolve_registry_source(settings, skill)
    except InvalidSourceError as exc:
        return PlanItem(
            skill_id=skill.id, target=target, action="blocked",
            reason=f"源不可用：{exc}",
        )
    except GitCacheError as exc:
        return PlanItem(
            skill_id=skill.id, target=target, action="blocked",
            reason=f"源不可用：{exc}",
        )
    # DSH 会静默丢弃 frontmatter 不兼容的 Skill（缺 name/description 或
    # name 非 kebab-case 只打一条 warn）；预检拦截并写明原因（design D6）。
    if target == "dsh":
        issue = dsh_compat_issue(source)
        if issue:
            return PlanItem(
                skill_id=skill.id, target=target, action="blocked",
                reason=f"DSH 不兼容：{issue}",
            )
    try:
        final_link = publisher._target_root(target) / skill.id
    except PublishBlockedError as exc:
        return PlanItem(skill_id=skill.id, target=target, action="blocked", reason=str(exc))
    if final_link.is_symlink():
        resolved_link = final_link.resolve()
        if not _inside_controlled_roots(settings, resolved_link):
            return PlanItem(
                skill_id=skill.id, target=target, action="blocked",
                reason=f"现有链接指向受控目录之外：{resolved_link}",
            )
        action = "unchanged" if resolved_link == source else "update"
        if skill.source is SkillSource.GITHUB and planned_revision != git_cache.current_revision(skill):
            action = "update"
    elif final_link.exists():
        return PlanItem(
            skill_id=skill.id, target=target, action="blocked",
            reason="目标位置已被普通目录或文件占用",
        )
    else:
        action = "add"
    deployment = store.get_deployment(skill.id, str(target))
    # 链接正确但 state 库没有 active 记录（链接先于接管存在、状态库重建过等）：
    # 不能判 unchanged，否则安装永远跳过、deployment 表补不上，页面恒显示未安装。
    # 判 update 让 publish 走一次原子替换（内容不变）并写入 active 记录。
    if action == "unchanged" and not (deployment and deployment.status == "active"):
        action = "update"
    current_revision = deployment.source_revision if deployment else ""
    if skill.source is SkillSource.GITHUB and final_link.is_symlink() and final_link.resolve() == source:
        current_revision = git_cache.current_revision(skill)
    return PlanItem(
        skill_id=skill.id,
        target=target,
        action=action,
        current_revision=current_revision,
        planned_revision=planned_revision,
    )


def _planned_revision(
    store: SkillStateStore, git_cache: GitCacheService, skill: RegistrySkill
) -> str:
    """GitHub 条目以最近一次成功检查的远端 revision 为准（发布将检出它）；
    无记录时退回缓存 HEAD。全程只读，绝不 fetch（design 4.2/5）。"""
    if skill.source is not SkillSource.GITHUB:
        return ""
    check = store.latest_repository_check(str(skill.repository))
    if check is not None and check.result == "ok" and check.remote_revision:
        return check.remote_revision
    return git_cache.current_revision(skill)


def _inside_controlled_roots(settings: Settings, resolved: Path) -> bool:
    return resolved.is_relative_to(
        settings.skills_source_root
    ) or resolved.is_relative_to(settings.github_skill_cache_root)


# ---------- 密码：执行发布 ----------


@router.post("/skills/publish", response_model=PublishBatchResult)
def publish(
    req: PublishRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    publisher: Publisher = Depends(get_publisher),
    git_cache: GitCacheService = Depends(get_git_cache),
    store: SkillStateStore = Depends(get_store),
) -> PublishBatchResult:
    """执行发布：逐项独立事务，单项失败只记录该项（design 6.1 / 7）。"""
    ensure_admin_password(settings, req.password)
    known = {skill.id: skill for skill in registry.list_skills()}
    for item in req.items:
        for target in item.targets:
            _require_target_kind(target, "link")
            try:
                publisher.targets.root(target)
            except TargetUnavailable as exc:
                raise HTTPException(400, detail={"code": "target_unavailable", "message": str(exc)}) from exc
    results: list[PublishResultItem] = []
    for queue_item in req.items:
        skill = known.get(queue_item.skill_id)
        if skill is None:
            results.extend(
                PublishResultItem(
                    skill_id=queue_item.skill_id,
                    target=target,
                    status="error",
                    error=f"未知 skill：{queue_item.skill_id}",
                )
                for target in queue_item.targets
            )
            continue
        for target in queue_item.targets:
            results.append(
                _publish_one(settings, publisher, git_cache, store, skill, target)
            )
    return PublishBatchResult(items=results)


def _publish_one(
    settings: Settings,
    publisher: Publisher,
    git_cache: GitCacheService,
    store: SkillStateStore,
    skill: RegistrySkill,
    target: str,
) -> PublishResultItem:
    revision = ""
    try:
        if skill.source is SkillSource.GITHUB:
            # design 5 / R3：实际缓存更新仅随管理员确认的发布执行——
            # 发布时才 fetch 并检出最近一次成功检查记录的远端 revision；
            # 缓存更新同时作用于同仓库其他已安装的直链成员。
            _ensure_cached_at_recorded_revision(git_cache, store, skill)
            revision = git_cache.current_revision(skill)
            repo_dir = git_cache.repo_cache_dir(str(skill.repository))
            source = resolve_github_source(settings, skill, repo_dir)
        else:
            source = resolve_registry_source(settings, skill)
    except GitCacheError as exc:
        return PublishResultItem(
            skill_id=skill.id, target=target, status="error",
            error=f"GitHub 缓存更新失败：{exc}",
        )
    except InvalidSourceError as exc:
        return PublishResultItem(
            skill_id=skill.id, target=target, status="blocked",
            error=f"源不可用：{exc}",
        )
    except PublishBlockedError as exc:
        return PublishResultItem(
            skill_id=skill.id, target=target, status="blocked",
            error=f"发布被拒绝：{exc}",
        )
    # DSH 会静默丢弃 frontmatter 不兼容的 Skill；发布路径同样前置拦截，
    # 保证绕过计划预览的直接发布也拦得住（design D6）。下架不受影响。
    if target == "dsh":
        issue = dsh_compat_issue(source)
        if issue:
            return PublishResultItem(
                skill_id=skill.id, target=target, status="blocked",
                error=f"DSH 不兼容：{issue}",
            )
    try:
        return publisher.publish(skill.id, target, source, revision)
    except PublishBlockedError as exc:
        return PublishResultItem(
            skill_id=skill.id, target=target, status="blocked", error=str(exc)
        )
    except PublisherError as exc:
        return PublishResultItem(
            skill_id=skill.id, target=target, status="error", error=str(exc)
        )


def _ensure_cached_at_recorded_revision(
    git_cache: GitCacheService, store: SkillStateStore, skill: RegistrySkill
) -> None:
    """把 GitHub 缓存更新到最近一次成功检查记录的远端 revision。

    无成功检查记录时保持缓存现状（登记后从未检查过的场景，缓存即登记版本）。
    """
    check = store.latest_repository_check(str(skill.repository))
    if check is not None and check.result == "ok" and check.remote_revision:
        if (
            git_cache.cached_skill_available(skill)
            and git_cache.current_revision(skill) == check.remote_revision
        ):
            return
        git_cache.ensure_cached(skill, check.remote_revision)


# ---------- 密码：下架 ----------


@router.delete(
    "/skills/{skill_id}/targets/{target}",
    response_model=UnpublishResponse,
)
def unpublish(
    skill_id: str,
    target: str,
    req: AdminPasswordRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    publisher: Publisher = Depends(get_publisher),
) -> UnpublishResponse:
    """下架：仅删除受管 symlink 本身，绝不递归删除目录（design 6.2）。

    密码经请求体 `{password}` 传输，与全部写操作契约一致（避免 header
    编码与代理日志差异）；下架与“移出发布队列”无关。
    """
    ensure_admin_password(settings, req.password)
    _require_known_skill(registry, _require_skill_id(skill_id))
    target_key = _require_target(target)
    _require_target_kind(target_key, "link")
    try:
        publisher.unpublish(skill_id, target_key)
    except PublishBlockedError as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "target_blocked", "message": f"下架被拒绝：{exc}", "item_id": skill_id},
        ) from exc
    except PublisherError as exc:
        raise HTTPException(
            status_code=500,
            detail={"code": "unpublish_failed", "message": f"下架失败：{exc}", "item_id": skill_id},
        ) from exc
    return UnpublishResponse(skill_id=skill_id, target=target_key)


@router.delete("/skills/{skill_id}", response_model=DeleteSkillResponse)
def delete_skill(
    skill_id: str,
    req: AdminPasswordRequest,
    settings: Settings = Depends(get_settings),
    registry: RegistryService = Depends(get_registry),
    store: SkillStateStore = Depends(get_store),
    git_cache: GitCacheService = Depends(get_git_cache),
    publisher: Publisher = Depends(get_publisher),
) -> DeleteSkillResponse:
    """删除已登记的 Skill（design：任一 target active 时拒绝）。

    - GitHub 来源：删除登记 + 清理旧 staging 残留；仓库缓存是同仓库条目
      共享的，仅当本条目是最后一个使用该仓库的登记时才一并删除；
    - 本地来源：仅删除数据库登记记录（源目录若存在则拒绝，移除目录后自动解除）。

    登记真源是 SQLite：先移除 DB 行，派生数据随后尽力清理。"""
    ensure_admin_password(settings, req.password)
    _require_skill_id(skill_id)
    skill = _require_known_skill(registry, skill_id, code="unknown_skill")
    if skill.source is SkillSource.LOCAL:
        source_dir = settings.skills_source_root / skill.path
        if source_dir.exists():
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "local_source",
                    "message": f"skill {skill.id} 是本地来源，不支持删除（移除源目录即消失）",
                    "item_id": skill.id,
                },
            )
        # 源目录不存在，允许删除数据库登记记录
    active = [
        record
        for record in store.list_deployments()
        if record.skill_id == skill_id and record.status == "active"
        and is_install_target(record.target)
    ]
    if active:
        targets = ", ".join(record.target for record in active)
        raise HTTPException(
            status_code=409,
            detail={
                "code": "skill_active",
                "message": f"skill {skill_id} 仍有 active 部署（{targets}），请先下架",
                "item_id": skill_id,
            },
        )
    try:
        registry.remove(skill_id)
    except RegistryValidationError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "unknown_skill",
                "message": f"未知 skill：{skill_id}",
                "item_id": skill_id,
            },
        ) from exc
    try:
        store.delete_github_check(skill_id)
        store.delete_deployments(skill_id)
    except sqlite3.Error as exc:
        # design：派生数据尽力清理，失败不改变响应（registry 真源已提交）
        logger.warning("delete derived state failed: skill=%s error=%s", skill_id, exc)
    if skill.source is SkillSource.GITHUB:
        try:
            publisher.remove_staging(skill_id)
        except OSError as exc:
            logger.warning(
                "delete staging failed: skill=%s error=%s", skill_id, exc
            )
        # 仓库缓存按仓库共享：仍有其他条目引用同一仓库时保留
        same_repo = [
            other.id
            for other in registry.list_skills()
            if other.source is SkillSource.GITHUB
            and str(other.repository) == str(skill.repository)
        ]
        if not same_repo:
            try:
                force_remove_tree(git_cache.repo_cache_dir(str(skill.repository)))
            except OSError as exc:
                logger.warning(
                    "delete repo cache failed: skill=%s error=%s", skill_id, exc
                )
    return DeleteSkillResponse(skill_id=skill_id)


# ---------- 编辑标签 ----------


@router.patch("/skills/{skill_id}/tags", response_model=UpdateSkillTagsResponse)
def update_skill_tags(
    skill_id: str,
    req: UpdateSkillTagsRequest,
    registry: RegistryService = Depends(get_registry),
) -> UpdateSkillTagsResponse:
    """单卡标签全量替换：排序去重后落库，返回替换结果。

    源目录缺失的 local 条目同样可编辑（标签维护不依赖源存在），
    故走 `update_skill_tags` 而非完整 `upsert()` 校验。
    """
    _require_skill_id(skill_id)
    try:
        updated = registry.update_skill_tags(skill_id, req.tags)
    except RegistryValidationError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "unknown_skill",
                "message": f"未知 skill：{skill_id}",
                "item_id": skill_id,
            },
        ) from exc
    return UpdateSkillTagsResponse(skill_id=updated.id, tags=updated.tags)


# ---------- 参数校验 helper ----------


def _require_skill_id(skill_id: str) -> str:
    if not _ID_RE.match(skill_id):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_skill_id",
                "message": f"非法的 skill id：{skill_id!r}",
            },
        )
    return skill_id


def _require_target(target: str) -> str:
    try:
        from pydantic import TypeAdapter
        from src.models import PublishTargetId
        return TypeAdapter(PublishTargetId).validate_python(target)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_target",
                "message": f"未知发布目标：{target!r}；NAS 发布仅支持 Hermes，外部目标请使用导出",
            },
        ) from exc


def _require_known_skill(
    registry: RegistryService, skill_id: str, code: str = "skill_not_found"
) -> RegistrySkill:
    skill = registry.get(skill_id)
    if skill is not None:
        return skill
    raise HTTPException(
        status_code=404,
        detail={
            "code": code,
            "message": f"未知 skill：{skill_id}",
            "item_id": skill_id,
        },
    )

# Unified Hermes install orchestrates registration, repository caching and direct links.
from threading import Lock
from fastapi import Request
from src.services.install import InstallManager
from src.models import InstallCandidate, InstallPreviewRequest, InstallRequest

_install_init_lock = Lock()


def get_install_manager(request: Request) -> InstallManager:
    with _install_init_lock:
        if not hasattr(request.app.state, 'install_manager'):
            request.app.state.install_manager = InstallManager()
        return request.app.state.install_manager


@router.post('/skills/install/preview')
def install_preview(req: InstallPreviewRequest, settings: Settings = Depends(get_settings),
                    registry: RegistryService = Depends(get_registry), store: SkillStateStore = Depends(get_store),
                    cache: GitCacheService = Depends(get_git_cache), publisher: Publisher = Depends(get_publisher),
                    tasks: GithubTaskManager = Depends(get_task_manager), manager: InstallManager = Depends(get_install_manager)):
    modes = sum([bool(req.skill_ids), bool(req.candidates), req.items is not None])
    if modes != 1 or (req.items is not None and not req.items) or len(set(req.skill_ids)) != len(req.skill_ids):
        raise HTTPException(400, detail={'code': 'invalid_request', 'message': '请选择已登记项、组合或扫描候选之一'})
    if req.items is not None and req.target_ids is not None:
        raise HTTPException(400, detail={'code': 'invalid_request', 'message': '组合不能同时指定 target_ids'})
    pairs = {}
    if req.items is not None:
        for item in req.items:
            pairs.setdefault(item.skill_id, [])
            pairs[item.skill_id] = list(dict.fromkeys(pairs[item.skill_id] + item.targets))
        skill_ids = list(pairs)
    else:
        skill_ids = req.skill_ids
    targets = list(dict.fromkeys(req.target_ids if req.target_ids is not None else ['hermes']))
    candidate_targets = [list(dict.fromkeys(c.targets if c.targets is not None else targets)) for c in req.candidates]
    all_targets = set(t for ts in (list(pairs.values()) if pairs else candidate_targets if req.candidates else [targets]) for t in ts)
    combinations = sum(map(len, pairs.values())) if pairs else sum(map(len, candidate_targets)) if req.candidates else len(skill_ids) * len(targets)
    if len(all_targets) > 20 or combinations > 500:
        raise HTTPException(400, detail={'code': 'invalid_request', 'message': '安装组合超出限制'})
    # Reject unknown/unavailable targets before scanning or resolving any source.
    resolver = publisher.targets
    for target in all_targets:
        _require_target_kind(target, 'link')
        try:
            resolver.root(target)
        except TargetUnavailable as exc:
            raise HTTPException(400, detail={'code': 'target_unavailable', 'message': str(exc)}) from exc
    skills = []
    if skill_ids:
        for skill_id in skill_ids:
            skills.append(_require_known_skill(registry, skill_id))
    else:
        scan = tasks.get(req.scan_task_id or '')
        if not scan or scan.state != 'done' or scan.kind != 'scan':
            raise HTTPException(410, detail={'code': 'scan_expired', 'message': '扫描结果已失效，请重新扫描'})
        canonical = cache.normalize_repository(scan.repository)
        allowed = {candidate.path for candidate in scan.candidates}
        seen, reserved = set(), set()
        for candidate, selected_targets in zip(req.candidates, candidate_targets):
            if candidate.path not in allowed or candidate.path in seen:
                raise HTTPException(400, detail={'code': 'invalid_path', 'message': '候选未扫描或重复'})
            seen.add(candidate.path)
            existing = next((s for s in registry.list_skills() if s.source == SkillSource.GITHUB and cache.normalize_repository(str(s.repository)).lower() == canonical.lower() and s.path == candidate.path), None)
            if existing:
                if sorted(existing.shared_paths) != sorted(req.shared_paths):
                    raise HTTPException(409, detail={'code': 'resource_conflict', 'message': '已登记项共享资源与选择不同，请沿用原配置'})
                skill = existing
            else:
                skill_id = _derive_skill_id(registry, canonical, candidate.path, reserved)
                reserved.add(skill_id)
                skill = RegistrySkill(id=skill_id, name=candidate.name, source=SkillSource.GITHUB,
                    repository=canonical, path=candidate.path, tags=candidate.tags, summary=candidate.summary, shared_paths=req.shared_paths)
                try:
                    skill = registry._validated(skill)
                except ValueError as exc:
                    raise HTTPException(400, detail={'code': 'invalid_source', 'message': str(exc)}) from exc
            if not scan.revision or cache.current_revision(skill) != scan.revision:
                raise HTTPException(409, detail={'code': 'stale_scan', 'message': '扫描后缓存版本已变化，请重新扫描'})
            skills.append(skill)
            pairs[skill.id] = selected_targets
    return manager.preview(skills, settings, registry, cache, publisher,
        lambda skill, target: _plan_one(settings, store, cache, publisher, skill, target),
        pairs or {skill.id: targets for skill in skills})


@router.post('/skills/install', status_code=202)
def install_execute(req: InstallRequest, settings: Settings = Depends(get_settings),
                    registry: RegistryService = Depends(get_registry), cache: GitCacheService = Depends(get_git_cache),
                    publisher: Publisher = Depends(get_publisher), manager: InstallManager = Depends(get_install_manager)):
    ensure_admin_password(settings, req.password)
    return manager.start(req.plan_id, req.request_id, settings, registry, cache, publisher)


@router.get('/skills/install/tasks/{task_id}')
def install_task(task_id: str, manager: InstallManager = Depends(get_install_manager)):
    return manager.get(task_id)
