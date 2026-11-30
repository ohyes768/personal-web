"""REST 路由（design §7 表格逐条对应）。

对外路径 `/api/services/*` 由 Nginx 剥成 `/api/*`；本 router 因此挂在
prefix="/api" 下——开发期前端走 rewrite，同样带前缀。
认证由 nginx basic auth 承担；写请求经 require_write 做同源校验。
"""

from __future__ import annotations

import json
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    Depends,
    Form,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse

from src.api.dependencies import (
    get_checker,
    get_discovery,
    get_jobs,
    get_registry,
    get_resources,
    get_settings,
    get_status_projector,
    get_store,
)
from src.auth import check_origin
from src.backup import (
    BackupError,
    export_payload,
    preview,
    restore,
)
from src.checker import Checker
from src.config import Settings
from src.db import Store
from src.discovery import DiscoveryService
from src.errors import bad_request, not_found, too_large
from src.jobs import JobManager
from src.models import (
    BackupPreviewResponse,
    ComponentOverrideInput,
    DiscoveryCandidate,
    DiscoveryDecisionRequest,
    DiscoveryImportRequest,
    EndpointInput,
    EndpointRecord,
    MetricsSummary,
    PrimaryEndpointInput,
    PortNoteInput,
    PortNoteRecord,
    RefreshJobView,
    RefreshRequest,
    ReleaseListResponse,
    ReleaseReadRequest,
    ReleaseSourceInput,
    ReleaseSourceRecord,
    ReleaseView,
    RestoreRequest,
    ServiceCreate,
    ServiceDetail,
    ServiceListItem,
    ServicePatch,
    RefreshKind,
    SummaryResponse,
)
from src.registry import Registry
from src.resources import PORT_SCOPE_NOTE, ResourceProjector
from src.status import StatusProjector

router = APIRouter(prefix="/api")

MAX_UPLOAD_BYTES = 5 * 1024 * 1024


# ---------------------------------------------------------------------------
# 写请求同源校验（认证由 nginx basic auth 承担，见 src/auth.py）
# ---------------------------------------------------------------------------


def require_write(
    request: Request, settings: Annotated[Settings, Depends(get_settings)]
) -> None:
    check_origin(request, settings.origin_allowlist)


WriteDep = Annotated[None, Depends(require_write)]


# ---------------------------------------------------------------------------
# 健康
# ---------------------------------------------------------------------------


@router.get("/health")
def health() -> dict[str, str]:
    """公开最小健康端点：只说明进程 ready，不泄漏台账（design §7）。"""
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# 汇总
# ---------------------------------------------------------------------------


@router.get("/summary", response_model=SummaryResponse)
def summary(
    projector: Annotated[StatusProjector, Depends(get_status_projector)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SummaryResponse:
    return SummaryResponse(**projector.summary())


# ---------------------------------------------------------------------------
# 服务台账
# ---------------------------------------------------------------------------


@router.get("/services")
def list_services(
    registry: Annotated[Registry, Depends(get_registry)],
    projector: Annotated[StatusProjector, Depends(get_status_projector)],
    query: str = Query(default="", max_length=200),
    tag: str = Query(default="", max_length=64),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
) -> dict[str, Any]:
    items, total = registry.list_services(
        query=query, tag=tag, page=page, page_size=page_size
    )
    projects = registry.projects_by_service()
    # 资源汇总：一次查窗口聚合，按服务的绑定组件分摊到行（无绑定的服务不出数值）
    store: Store = registry.store
    metrics_by_key = store.latest_container_metrics(window_minutes=15)
    key_to_service = {
        key: svc_id
        for key, (svc_id, _required, _label) in registry.binding_map().items()
    }
    service_metrics: dict[str, dict[str, Any]] = {}
    for key, entry in metrics_by_key.items():
        svc_id = key_to_service.get(key)
        if svc_id is None:
            continue
        bucket = service_metrics.setdefault(
            svc_id,
            {
                "mem_bytes": [],
                "mem_pct": None,
                "mem_limit": None,
                "cpu": [],
                "samples": 0,
                "last_sampled_at": None,
            },
        )
        if entry["mem_p95_bytes"] is not None:
            bucket["mem_bytes"].append(int(entry["mem_p95_bytes"]))
        # 内存占用率取各容器里最紧张的那个（离自身上限最近）
        pct = entry.get("mem_p95_percent")
        if pct is not None and (bucket["mem_pct"] is None or pct > bucket["mem_pct"]):
            bucket["mem_pct"] = float(pct)
            bucket["mem_limit"] = entry.get("mem_limit_bytes")
        if entry.get("cpu_median_percent") is not None:
            bucket["cpu"].append(float(entry["cpu_median_percent"]))
        bucket["samples"] += int(entry.get("sample_count") or 0)
        last = entry.get("last_sampled_at")
        if last is not None and (bucket["last_sampled_at"] is None or last > bucket["last_sampled_at"]):
            bucket["last_sampled_at"] = last
    payload = []
    for item in items:
        detail_status = projector.status_for(item.id)
        bucket = service_metrics.get(item.id)
        mem_values = bucket["mem_bytes"] if bucket else []
        cpu_values = bucket["cpu"] if bucket else []
        payload.append(
            item.model_copy(
                update={
                    "status": detail_status,
                    "projects": projects.get(item.id, []),
                    "metrics_summary": MetricsSummary(
                        # 内存取各容器之和：服务占多少内存是合计，不是最重那个容器
                        mem_p95_bytes=sum(mem_values) if mem_values else None,
                        mem_p95_percent=bucket["mem_pct"] if bucket else None,
                        mem_limit_bytes=bucket["mem_limit"] if bucket else None,
                        # CPU 取各容器之和（占单核口径，多容器服务可 >100%）
                        cpu_median_percent=(
                            round(sum(cpu_values), 2) if cpu_values else None
                        ),
                        sample_count=bucket["samples"] if bucket else None,
                        last_sampled_at=bucket["last_sampled_at"] if bucket else None,
                    ),
                }
            ).model_dump()
        )
    return {
        "items": payload,
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.post("/services", response_model=ServiceDetail, status_code=status.HTTP_201_CREATED)
def create_service(
    payload: ServiceCreate,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> ServiceDetail:
    detail = registry.create_service(payload)
    return detail


@router.get("/services/{service_id}", response_model=ServiceDetail)
def get_service(
    service_id: str,
    registry: Annotated[Registry, Depends(get_registry)],
    projector: Annotated[StatusProjector, Depends(get_status_projector)],
) -> ServiceDetail:
    detail = registry.get_service(service_id)
    components = projector.components_for(service_id)
    detail.components = components
    detail.status = projector.status_for(service_id, components=components)
    return detail


@router.patch("/services/{service_id}", response_model=ServiceDetail)
def patch_service(
    service_id: str,
    payload: ServicePatch,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
    projector: Annotated[StatusProjector, Depends(get_status_projector)],
) -> ServiceDetail:
    registry.update_service(service_id, payload)
    detail = registry.get_service(service_id)
    components = projector.components_for(service_id)
    detail.components = components
    detail.status = projector.status_for(service_id, components=components)
    return detail


@router.delete("/services/{service_id}")
def delete_service(
    service_id: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    return registry.delete_service(service_id)


# ---- 组件绑定 ---------------------------------------------------------------


@router.put("/services/{service_id}/primary-endpoint", response_model=EndpointRecord)
def upsert_primary_endpoint(
    service_id: str,
    payload: PrimaryEndpointInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> EndpointRecord:
    """登记/更新主入口：只收 URL，类型与是否查证书由后端按 URL 判定。"""
    return registry.upsert_primary_endpoint(service_id, payload.url)


@router.post("/services/{service_id}/components/{source_key}/required")
def set_component_required(
    service_id: str,
    source_key: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
    required: bool = Query(default=True),
    label: str | None = Query(default=None, max_length=120),
) -> dict[str, Any]:
    registry.set_component_required(service_id, source_key, required, label)
    return {"ok": True}


@router.delete("/services/{service_id}/components/{source_key}")
def unbind_component(
    service_id: str,
    source_key: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    registry.unbind_component(service_id, source_key)
    return {"ok": True}


@router.put("/components/{source_key}/override")
def set_override(
    source_key: str,
    payload: ComponentOverrideInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    registry.set_override(source_key, payload)
    return {"ok": True}


# ---- 入口 -------------------------------------------------------------------


@router.post(
    "/services/{service_id}/endpoints",
    response_model=EndpointRecord,
    status_code=status.HTTP_201_CREATED,
)
def add_endpoint(
    service_id: str,
    payload: EndpointInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> EndpointRecord:
    return registry.add_endpoint(service_id, payload)


@router.put(
    "/services/{service_id}/endpoints/{endpoint_id}",
    response_model=EndpointRecord,
)
def update_endpoint(
    service_id: str,
    endpoint_id: str,
    payload: EndpointInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> EndpointRecord:
    return registry.update_endpoint(service_id, endpoint_id, payload)


@router.delete("/services/{service_id}/endpoints/{endpoint_id}")
def delete_endpoint(
    service_id: str,
    endpoint_id: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    registry.delete_endpoint(service_id, endpoint_id)
    return {"ok": True}


# ---- 手工端口 ---------------------------------------------------------------


@router.post(
    "/services/{service_id}/port-notes",
    response_model=PortNoteRecord,
    status_code=status.HTTP_201_CREATED,
)
def add_port_note(
    service_id: str,
    payload: PortNoteInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> PortNoteRecord:
    return registry.add_port_note(service_id, payload)


@router.delete("/services/{service_id}/port-notes/{note_id}")
def delete_port_note(
    service_id: str,
    note_id: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    registry.delete_port_note(service_id, note_id)
    return {"ok": True}


# ---- GitHub 仓库 ------------------------------------------------------------


@router.api_route(
    "/services/{service_id}/release-source",
    methods=["PUT", "POST"],  # POST 兼容旧前端缓存（upsert 语义已统一为 PUT）
    response_model=ReleaseSourceRecord,
)
def set_release_source(
    service_id: str,
    payload: ReleaseSourceInput,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> ReleaseSourceRecord:
    return registry.set_release_source(service_id, payload)


@router.delete("/services/{service_id}/release-source")
def delete_release_source(
    service_id: str,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    registry.delete_release_source(service_id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# 发现
# ---------------------------------------------------------------------------


@router.get("/discovery")
def discovery_list(
    discovery: Annotated[DiscoveryService, Depends(get_discovery)],
    project: str = Query(default="", max_length=128),
    state: str = Query(default="", max_length=32),
    ignored: bool | None = Query(default=None),
    include_ephemeral: bool = Query(default=False),
    bound: bool | None = Query(default=None),
) -> dict[str, Any]:
    items = discovery.candidates(
        project=project,
        state=state,
        ignored=ignored,
        include_ephemeral=include_ephemeral,
        bound=bound,
    )
    available, error = discovery.scan_available()
    return {
        "items": [item.model_dump() for item in items],
        "docker_available": available,
        "docker_error": error,
        "last_success_at": discovery.last_success_at(),
        "counts": discovery.counts(),
        "projects": sorted(
            {
                item.project
                for item in items
                if item.project
            }
        ),
    }


@router.post("/discovery/import")
def discovery_import(
    payload: DiscoveryImportRequest,
    _: WriteDep,
    discovery: Annotated[DiscoveryService, Depends(get_discovery)],
    store: Annotated[Store, Depends(get_store)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> dict[str, Any]:
    result = discovery.import_components(payload)
    result["registry_revision"] = store.registry_revision
    return result


@router.patch("/discovery/decisions")
def discovery_decisions(
    payload: DiscoveryDecisionRequest,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
) -> dict[str, Any]:
    revision = registry.set_ignored(payload.source_keys, payload.ignored)
    return {"registry_revision": revision, "updated": len(payload.source_keys)}


@router.post("/discovery/scan")
async def discovery_scan(
    _: WriteDep,
    jobs: Annotated[JobManager, Depends(get_jobs)],
) -> JSONResponse:
    job, dedup = jobs.create(RefreshKind.DOCKER, None)
    import asyncio

    asyncio.create_task(jobs.run(job.id))
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={**job.model_dump(), "deduplicated": dedup},
    )


# ---------------------------------------------------------------------------
# 端口总览
# ---------------------------------------------------------------------------


@router.get("/resources/ports")
def resource_ports(
    resources: Annotated[ResourceProjector, Depends(get_resources)],
    only_registered: bool = Query(default=False),
    query: str = Query(default="", max_length=200),
    protocol: str = Query(default="", max_length=8),
) -> dict[str, Any]:
    return resources.ports(
        only_registered=only_registered, query=query, protocol=protocol
    )


@router.get("/resources/domains")
def resource_domains(
    resources: Annotated[ResourceProjector, Depends(get_resources)],
    query: str = Query(default="", max_length=200),
) -> dict[str, Any]:
    return resources.domains(query=query)


@router.get("/resources/certificates")
def resource_certificates(
    resources: Annotated[ResourceProjector, Depends(get_resources)],
    query: str = Query(default="", max_length=200),
) -> dict[str, Any]:
    return resources.certificates(query=query)


@router.get("/resources/metrics")
def resources_metrics(
    store: Annotated[Store, Depends(get_store)],
    window_minutes: int = Query(default=15, ge=1, le=1440),
) -> dict[str, Any]:
    """全部容器资源聚合（窗口内采样：内存 P95、CPU 均值），一次全量。

    未采样/窗口内无数据的容器不在返回里，前端按 source_key 关联可空处理。
    """
    return {
        "window_minutes": window_minutes,
        "metrics": store.latest_container_metrics(window_minutes=window_minutes),
    }


# ---------------------------------------------------------------------------
# Release
# ---------------------------------------------------------------------------


@router.get("/services/{service_id}/releases", response_model=ReleaseListResponse)
def service_releases(
    service_id: str,
    registry: Annotated[Registry, Depends(get_registry)],
    checker: Annotated[Checker, Depends(get_checker)],
) -> ReleaseListResponse:
    source = registry.get_release_source_for_service(service_id)
    if source is None:
        return ReleaseListResponse(source=None, items=[], check=None)
    items = checker.releases.releases_for_source(
        source.id, source.owner, source.repo
    )
    state = checker.releases.sync_state(source.owner, source.repo) or {}
    return ReleaseListResponse(
        source=source,
        items=[
            ReleaseView(
                owner=item["owner"],
                repo=item["repo"],
                release_id=int(item["release_id"]),
                tag=item["tag"],
                name=item["name"],
                published_at=item["published_at"],
                body=item["body"],
                html_url=item["html_url"],
                read=bool(item["read"]),
            )
            for item in items
        ],
        check=checker.checks.get(
            target_type="service", target_id=service_id, check_kind="releases"
        ),
        truncated=bool(state.get("truncated")),
        latest_release_id=state.get("latest_release_id"),
    )


@router.post("/services/{service_id}/releases/read")
def mark_releases_read(
    service_id: str,
    payload: ReleaseReadRequest,
    _: WriteDep,
    registry: Annotated[Registry, Depends(get_registry)],
    checker: Annotated[Checker, Depends(get_checker)],
) -> dict[str, Any]:
    source = registry.get_release_source_for_service(service_id)
    if source is None:
        raise not_found("该服务未关联 GitHub 仓库")
    updated = checker.releases.mark_read(source.id, payload.release_ids)
    return {"updated": updated}


# ---------------------------------------------------------------------------
# 刷新任务
# ---------------------------------------------------------------------------


@router.post("/refresh")
async def refresh(
    payload: RefreshRequest,
    _: WriteDep,
    jobs: Annotated[JobManager, Depends(get_jobs)],
) -> JSONResponse:
    job, dedup = jobs.create(payload.kind, payload.target_id)
    if not dedup:
        import asyncio

        asyncio.create_task(jobs.run(job.id))
    body = job.model_dump()
    body["deduplicated"] = dedup
    return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=body)


@router.get("/jobs/{job_id}", response_model=RefreshJobView)
def get_job(
    job_id: str,
    jobs: Annotated[JobManager, Depends(get_jobs)],
) -> RefreshJobView:
    return jobs.get(job_id)


@router.get("/jobs")
def list_jobs(
    jobs: Annotated[JobManager, Depends(get_jobs)],
    limit: int = Query(default=20, ge=1, le=100),
) -> dict[str, Any]:
    return {"items": [job.model_dump() for job in jobs.list(limit=limit)]}


# ---------------------------------------------------------------------------
# 备份
# ---------------------------------------------------------------------------


@router.get("/backup/export")
def backup_export(
    store: Annotated[Store, Depends(get_store)]
) -> JSONResponse:
    payload = export_payload(store)
    body = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    return JSONResponse(
        content=payload,
        headers={
            "Content-Disposition": 'attachment; filename="service-manager-backup.json"',
        },
    )


@router.post("/backup/preview", response_model=BackupPreviewResponse)
async def backup_preview(
    _: WriteDep,
    store: Annotated[Store, Depends(get_store)],
    file: UploadFile | None = None,
    request: Request = None,  # type: ignore[assignment]
) -> BackupPreviewResponse:
    raw = await _read_upload(file, request)
    try:
        result = preview(store, raw)
    except BackupError as exc:
        from src.errors import ApiError

        raise ApiError(400, exc.code, exc.message) from exc
    return BackupPreviewResponse(
        digest=result.digest,
        registry_revision=result.registry_revision,
        counts=result.counts,
        current_counts=result.current_counts,
        warnings=result.warnings,
    )


@router.post("/backup/restore")
async def backup_restore(
    _: WriteDep,
    store: Annotated[Store, Depends(get_store)],
    settings: Annotated[Settings, Depends(get_settings)],
    digest: Annotated[str, Form()],
    registry_revision: Annotated[int, Form()],
    confirm: Annotated[bool, Form()] = False,
    file: UploadFile | None = None,
    request: Request = None,  # type: ignore[assignment]
) -> dict[str, Any]:
    """恢复：multipart 里带文件 + digest/revision/confirm 三个表单字段。

    与 /backup/preview 共用同一文件字节；digest 与 revision 必须与预览时一致，
    否则拒绝（防止「预览的是 A、恢复的是 B」）。
    """
    raw = await _read_upload(file, request)
    try:
        parsed = preview(store, raw)
        result = restore(
            store,
            payload=parsed.payload,
            expected_digest=digest,
            expected_revision=registry_revision,
            raw=raw,
            confirm=confirm,
            data_dir=settings.data_dir,
        )
    except BackupError as exc:
        from src.errors import ApiError

        raise ApiError(400, exc.code, exc.message) from exc
    return result


async def _read_upload(file: UploadFile | None, request: Request | None) -> bytes:
    if file is not None:
        raw = await file.read(MAX_UPLOAD_BYTES + 1)
    elif request is not None:
        raw = await request.body()
    else:
        raise bad_request("缺少上传文件")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise too_large(f"文件超过 {MAX_UPLOAD_BYTES // 1024 // 1024} MiB")
    if not raw:
        raise bad_request("上传文件为空")
    return raw
