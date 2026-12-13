"""DSH frontmatter 兼容性预检（design D6）。

DSH（`dsh-skill-filesystem`）对目录 bundle 的 frontmatter 有硬性要求：
必须有 kebab-case 的 `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）与非空
`description`，不满足时**整条 Skill 静默丢弃**（仅一条 warn 日志），
模型目录里完全不可见。Hermes 侧登记允许中文 name / 缺 description，
因此对 `dsh` 目标发布前必须预检，否则会出现「发布成功但 DSH 里看不到」。

解析刻意复用 `registry.parse_skill_md_frontmatter()`（只读前 4096 字
节的单行标量），不引入 PyYAML——与 DSH 的真实 YAML 解析存在已知差异
（多行块标量、引号转义等），本预检只拦明确违规、宁可漏放不误拦，DSH
仍是最终裁判。块标量指示符（`|`、`>` 及其变体）按 design 处理：
`description` 视为存在；`name` 视为不合法（块标量不可能是 kebab 名）。
"""

from __future__ import annotations

import re
from pathlib import Path

from src.services.registry import parse_skill_md_frontmatter

# DSH 的 skill name 规则（dsh-skill src/index.ts SKILL_NAME）
_DSH_NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
# YAML 块标量指示符（含 |、> 与 chomping/缩进指示变体）
_BLOCK_SCALAR_RE = re.compile(r"^[|>][+-]?[0-9]*$")


def _scalar_value(value: str) -> str:
    """去掉成对引号；单引号内的 '' 转义还原为单引号。"""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        body = value[1:-1]
        if value[0] == "'":
            return body.replace("''", "'")
        return body
    return value


def dsh_compat_issue(source: Path) -> str | None:
    """返回 DSH 不兼容原因；None 表示预检通过（DSH 仍是最终裁判）。"""
    skill_md = Path(source) / "SKILL.md"
    meta = parse_skill_md_frontmatter(skill_md)
    if not meta:
        return "SKILL.md 缺少可识别的 frontmatter（需要 --- 围栏内的 name 与 description 单行标量）"
    name = meta.get("name")
    if name is None or _BLOCK_SCALAR_RE.match(name.strip()):
        return "frontmatter 缺少 name 或 name 是多行块标量（DSH 要求 kebab-case 单行标量）"
    if not _DSH_NAME_RE.match(_scalar_value(name.strip())):
        return f"name {name.strip()!r} 不符合 DSH 的 kebab-case 规则（小写字母/数字，连字符分隔）"
    description = meta.get("description")
    if description is None or _BLOCK_SCALAR_RE.match(description.strip()):
        return "frontmatter 缺少 description 或 description 是多行块标量（DSH 要求非空单行标量）"
    if not _scalar_value(description.strip()).strip():
        return "frontmatter 的 description 为空（DSH 要求非空）"
    return None
