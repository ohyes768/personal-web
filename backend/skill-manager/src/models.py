"""唯一 Pydantic 契约来源：注册表模型与共享枚举（design 3.1）。

后续任务的发布计划、API 请求/响应模型也在此文件追加，禁止散落定义。
"""

from enum import StrEnum
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator

# discover_local 等非 Pydantic 场景复用同一 pattern，避免两处正则漂移
SKILL_ID_PATTERN = r"^[a-z0-9][a-z0-9-]{0,62}$"
SkillId = Annotated[str, Field(pattern=SKILL_ID_PATTERN)]
Tag = Annotated[str, Field(min_length=1, max_length=40)]


class SkillSource(StrEnum):
    LOCAL = "local"
    GITHUB = "github"


class TargetKey(StrEnum):
    HERMES = "hermes"
    WINDOWS_CODEX = "windows-codex"
    WINDOWS_CLAUDE = "windows-claude"


TargetKind = Literal["link", "export"]
# dsh：NAS 上 DSH 的固定用户根（~/.dsh/skills），单根覆盖 web/desktop 两个
# profile（共用同一 DSH 配置根，见 .trellis/tasks/12-13-skill-manager-dsh-target）。
INSTALL_TARGET_PATTERN = r"^(hermes(?::profile:[a-z0-9][a-z0-9-]{0,62})?|dsh)$"
InstallTargetId = Annotated[str, Field(pattern=INSTALL_TARGET_PATTERN)]
PublishTargetId = Annotated[str, Field(pattern=r"^(hermes(?::profile:[a-z0-9][a-z0-9-]{0,62})?|dsh|windows-codex|windows-claude)$")]


def is_install_target(target: str) -> bool:
    return target == "hermes" or target == "dsh" or target.startswith("hermes:profile:")


class InstallTargetConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: InstallTargetId
    name: str = Field(min_length=1, max_length=100)
    profile_name: str = Field(min_length=1, max_length=100)
    skills_root: Path


class InstallTarget(BaseModel):
    id: str
    provider: Literal["hermes", "dsh"] = "hermes"
    profile_name: str
    name: str
    install_path: str
    configured: bool
    available: bool
    unavailable_reason: str = ""
    editable: bool = False
    deletable: bool = False
    removed: bool = False
    active_installation_count: int = 0
    config_revision: int = 1


class CreateInstallTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile_name: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    password: str


class RenameInstallTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    expected_revision: int = Field(ge=1)
    password: str


class RemoveInstallTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=1)
    password: str


def target_kind(target: str) -> TargetKind:
    return "link" if is_install_target(target) else "export"



class ExportTargetFields(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    name: Annotated[str, Field(min_length=1, max_length=100)]
    install_path: Annotated[str, Field(max_length=500)] = ""
    notes: Annotated[str, Field(max_length=2000)] = ""
    enabled: bool = True


class ExportTarget(ExportTargetFields):
    id: SkillId
    deployment_count: int = 0


class CreateExportTarget(ExportTargetFields):
    id: SkillId


class UpdateExportTarget(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    name: Annotated[str | None, Field(min_length=1, max_length=100)] = None
    install_path: Annotated[str | None, Field(max_length=500)] = None
    notes: Annotated[str | None, Field(max_length=2000)] = None
    enabled: bool | None = None

    @model_validator(mode="after")
    def reject_null(self) -> "UpdateExportTarget":
        if any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("target fields cannot be null")
        return self


class ExportTargetList(BaseModel):
    items: list[ExportTarget] = []


class ExportRequest(BaseModel):
    target: SkillId


class RegistrySkill(BaseModel):
    """SQLite 登记表 `registry_skill` 单条目。

    - `source=local`：`path` 是源库内相对目录，必须含 `SKILL.md`（目录级校验在 RegistryService）。
    - `source=github`：`repository` 必填，`path` 是仓库内相对目录，可为 `.`；
      `shared_paths` 为旧登记兼容字段，直链安装不拷贝这些资源。
    - 去重/排序 tags 与路径穿越拒绝由 RegistryService 负责，模型只守字段契约。
    """

    id: SkillId
    name: Annotated[str, Field(min_length=1)]
    source: SkillSource
    path: Annotated[str, Field(min_length=1)]
    repository: HttpUrl | None = None
    tags: list[Tag] = []
    summary: str = ""
    status: Literal["active", "deprecated"] = "active"
    # 编排型 skill 的依赖清单（skill id 列表）；design 3.1 之外的可选扩展字段
    depends_on: list[SkillId] = []
    # github 条目专用：随行共享资源（仓库根相对路径）；local 条目必须为空。
    # 相对性/穿越校验在 RegistryService（与 path 同口径），模型只守 source 归属
    shared_paths: list[str] = []

    @model_validator(mode="after")
    def _validate_source_specific_fields(self) -> "RegistrySkill":
        if self.source is SkillSource.GITHUB and self.repository is None:
            raise ValueError("github skill requires repository")
        if self.source is SkillSource.LOCAL and self.repository is not None:
            raise ValueError("local skill must not carry repository")
        if self.source is SkillSource.LOCAL and self.shared_paths:
            raise ValueError("local skill must not carry shared_paths")
        return self


class PublishItem(BaseModel):
    """单次发布输入（Publisher 服务层内部对象）。

    `source` 由服务端从注册表/缓存解析；Task 5 的 API 请求模型不得接受
    调用方传入文件系统路径（R5）。
    """

    skill_id: SkillId
    target: PublishTargetId
    source: Path
    revision: str = ""


class PublishResultItem(BaseModel):
    """单项发布/回滚结果；批量接口以逐项结果表达部分成功（design 7）。"""

    skill_id: str
    target: PublishTargetId
    status: Literal["success", "blocked", "error"]
    action: Literal["add", "update", "none"] = "none"
    error: str = ""


class PublishBatchResult(BaseModel):
    items: list[PublishResultItem] = []


class ScanCandidate(BaseModel):
    """`POST /api/skills/github/scan` 返回的候选 Skill 目录。

    `path` 是仓库内相对 posix 路径（仓库根为 "."）；`name`/`description`
    取自候选 SKILL.md frontmatter（缺失降级：name 退回目录名、description
    留空），供批量登记 UI 预填。是否登记由管理员决定。
    """

    path: Annotated[str, Field(min_length=1)]
    name: str = ""
    description: str = ""


class ScanTopLevelEntry(BaseModel):
    """仓库根顶层目录/文件清单项（scan 结果，供 shared_paths 勾选）。"""

    path: str
    is_dir: bool


class ScanOutcome(BaseModel):
    """`GitCacheService.scan()` 的结构化结果（design R4）。

    `referenced_paths` 是候选 SKILL.md 文本中引用到的顶层路径（粗匹配，
    仅作 UI 预选，不作登记校验）。
    """

    revision: str = ""
    candidates: list[ScanCandidate] = []
    top_level: list[ScanTopLevelEntry] = []
    referenced_paths: list[str] = []


class UpdateInfo(BaseModel):
    """`POST /api/skills/check-updates` 的单项结果（design 3.2 github_check）。

    只反映检查时点的快照：远端 HEAD/tags、本地缓存 revision 与二者差异；
    检查动作本身不 fetch/clone、不变更缓存内容（R3）。
    """

    skill_id: str
    repository: str
    remote_revision: str
    remote_tags: list[str] = []
    cached_revision: str = ""
    has_update: bool = False
    checked_at: str


# ---------- API 请求/响应契约（design 7 / Task 5） ----------
# 密码只出现在请求体中，服务端常量时间比较后立即丢弃（R5）；
# 带密码模型与公开 plan 模型分开定义。


class AdminPasswordRequest(BaseModel):
    """仅含密码的写操作请求体（回滚、下架）。"""

    password: str


class ScanRequest(BaseModel):
    """`POST /api/skills/github/scan`：扫描候选目录并保留可复用仓库缓存。"""

    repository: str


TaskKind = Literal["scan", "register", "register_batch", "clone_cache"]
TaskState = Literal["running", "done", "error"]


class AsyncTaskCreatedResponse(BaseModel):
    """`202` 响应：GitHub clone 类操作已转为后台任务（PRD R1-R3）。

    scan / register / register_batch / clone 四个 POST 共用；进度与结果经
    `GET /api/skills/github/tasks/{task_id}` 轮询获取。
    """

    task_id: str
    kind: TaskKind


class RegisterBatchResultItem(BaseModel):
    """批量登记任务快照的逐项结果（部分成功语义，design R1）。"""

    skill_id: str
    status: Literal["success", "error"]
    error: str = ""


class TaskSnapshot(BaseModel):
    """`GET /api/skills/github/tasks/{task_id}` 的任务快照（PRD R4）。

    字段与 `src.services.task_manager.TaskSnapshot`（冻结 dataclass）一一
    对应；`candidates`/`top_level`/`referenced_paths` 仅 scan 任务
    state=done 时非空；`results` 仅 register_batch 任务非空。管理密码只
    存在于同步请求体内，绝不进入快照（AC5）。
    """

    task_id: str
    kind: TaskKind
    repository: str
    skill_id: str | None = None
    state: TaskState
    stage: str
    progress_percent: int | None = None
    progress_detail: str = ""
    error_code: str | None = None
    error_message: str | None = None
    created_at: str
    updated_at: str
    revision: str = ""
    candidates: list[ScanCandidate] = []
    top_level: list[ScanTopLevelEntry] = []
    referenced_paths: list[str] = []
    results: list[RegisterBatchResultItem] = []


class GithubRegisterItem(BaseModel):
    """批量登记请求的单项候选（design R1）。

    与单条登记请求字段一致；skill id 由服务端逐项派生。
    """

    path: Annotated[str, Field(min_length=1)]
    name: Annotated[str, Field(min_length=1)]
    tags: list[Tag] = []
    summary: str = ""


class RegisterGithubBatchRequest(BaseModel):
    """`POST /api/skills/github/batch`：一次登记同一仓库的多个候选目录。

    `shared_paths` 顶层共享，整批各条目一致（合集仓库的根级共享资源
    通常不随候选变化）。
    """

    password: str
    repository: str
    shared_paths: list[str] = []
    items: Annotated[list[GithubRegisterItem], Field(min_length=1)]


class RegisterGithubSkillRequest(BaseModel):
    """`POST /api/skills/github`：登记管理员选定的候选目录。

    skill id 由服务端从仓库与路径派生（design 3.1），不接受调用方指定。
    """

    password: str
    repository: str
    path: Annotated[str, Field(min_length=1)]
    name: Annotated[str, Field(min_length=1)]
    tags: list[Tag] = []
    summary: str = ""
    shared_paths: list[str] = []


class CheckUpdatesRequest(BaseModel):
    """`POST /api/skills/check-updates`：空列表表示全部 GitHub Skill。"""

    skill_ids: list[SkillId] = []


class UpdateCheckItem(BaseModel):
    """更新检查逐项结果：单项失败不中断其余项。"""

    skill_id: str
    result: Literal["ok", "error"]
    info: UpdateInfo | None = None
    error: str = ""


class UpdateCheckResponse(BaseModel):
    items: list[UpdateCheckItem] = []


class TargetDeployment(BaseModel):
    """`GET /api/skills` 卡片内单个 target 的部署状态。"""

    status: str
    revision: str = ""
    published_at: str = ""
    link_target: str = ""
    # 账实核对：账本 active 但目标链接不存在；真实动作以计划预览目录扫描为准
    link_missing: bool = False
    stale: bool = False
    content_hash: str = ""


class SkillCard(BaseModel):
    """左栏 Skill 卡片：筛选所需全部字段 + 双 target 状态 + 更新标记。"""

    id: SkillId
    name: str
    source: SkillSource
    path: str
    repository: str | None = None
    tags: list[str] = []
    summary: str = ""
    status: str = "active"
    deployments: dict[str, TargetDeployment] = {}
    update: UpdateInfo | None = None
    # 本环境 GitHub 缓存目录缺失（local 来源恒 False）；True 时前端禁用
    # 发布入口，引导先调 POST /api/skills/github/{id}/clone 重建缓存
    cache_missing: bool = False
    # 本环境源库中登记目录缺失（github 来源恒 False）；True 时前端提示
    # 源缺失并禁用发布入口，登记条目本身保留（不自动删除）
    source_missing: bool = False


class SkillListResponse(BaseModel):
    items: list[SkillCard] = []


class QueueItemRequest(BaseModel):
    """右栏发布队列单项：skill + 选定目标（Hermes）。"""

    skill_id: SkillId
    targets: Annotated[list[PublishTargetId], Field(min_length=1)]


class PublishPlanRequest(BaseModel):
    """`POST /api/skills/publish/plan`：只读预览，绝不变更文件系统。"""

    items: list[QueueItemRequest] = []


class PublishRequest(PublishPlanRequest):
    """`POST /api/skills/publish`：与 plan 相同的 items + 管理密码。"""

    password: str


PlanAction = Literal["add", "update", "unchanged", "blocked"]


class PlanItem(BaseModel):
    """发布计划单项：action 分类与原因（design 4.2）。"""

    skill_id: str
    target: PublishTargetId
    action: PlanAction
    reason: str = ""
    current_revision: str = ""
    planned_revision: str = ""


class PlanResponse(BaseModel):
    items: list[PlanItem] = []


class UnpublishResponse(BaseModel):
    skill_id: str
    target: PublishTargetId
    status: Literal["removed"] = "removed"


class UpdateSkillTagsRequest(BaseModel):
    """`PATCH /api/skills/{skill_id}/tags`：单卡标签全量替换。

    标签维护不依赖源目录存在（源缺失条目同样可编辑），路径校验在
    RegistryService.update_skill_tags 中刻意绕过（见其 docstring）。
    """

    tags: list[Tag]


class UpdateSkillTagsResponse(BaseModel):
    skill_id: SkillId
    tags: list[str] = []


class DeleteSkillResponse(BaseModel):
    """`DELETE /api/skills/{skill_id}`：删除已登记 GitHub Skill。"""

    skill_id: str


class InstallCandidate(BaseModel):
    targets: list[InstallTargetId] | None = Field(default=None, min_length=1, max_length=20)
    path: str
    name: str
    tags: list[str] = []
    summary: str = ''


class InstallPreviewRequest(BaseModel):
    items: list[QueueItemRequest] | None = Field(default=None, max_length=100)
    target_ids: list[InstallTargetId] | None = Field(default=None, min_length=1, max_length=20)
    skill_ids: list[str] = Field(default_factory=list, max_length=100)
    scan_task_id: str | None = None
    candidates: list[InstallCandidate] = Field(default_factory=list, max_length=100)
    shared_paths: list[str] = Field(default_factory=list, max_length=100)


class InstallRequest(BaseModel):
    plan_id: str
    request_id: str = Field(min_length=1, max_length=100)
    password: str


