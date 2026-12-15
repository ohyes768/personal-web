# Clipboard Sync Android App

## Goal

自研 Android App（Kotlin + Compose），通过 NAS 上的 Go 中转服务（`backend/clipboard-sync`）与 ntfy，实现手机 ⇄ Windows 电脑的剪贴板同步：NFC 贴纸触发发送、ntfy 推送触发自动接收。本任务为父任务，持有总体需求与里程碑地图，具体交付由子任务完成。

## Source documents

设计稿已复制到 `research/`（来源 `F:\personal-projects\study\docs\`）：
- `research/clipboard-sync-design.md` — 总体架构与安全原则
- `research/clipboard-sync-android-plan.md` — Android 端完整规范（本任务的权威需求）
- `research/clipboard-sync-nas-plan.md` — NAS Go 服务接口契约（已实现，见 `backend/clipboard-sync/README.md`）
- `research/clipboard-sync-windows-plan.md` — Windows 客户端（已实现，`apps/clipboard-sync-windows`）

## Requirements (parent-level)

- R1 协议：Bearer 鉴权；`POST /api/v1/clipboard`、`GET /api/v1/clipboard/latest`、`POST /api/v1/clipboard/{id}/ack`；错误体 `{"error":"<code>"}`；消息 TTL 300 秒、收件箱单条覆盖。
- R2 安全：凭据用 Android Keystore 加密存储并排除备份；仅 HTTPS、不跟随重定向、不忽略证书；剪贴板正文、令牌、Authorization 不得持久化或写入日志。
- R3 稳定性：发送 ≤30s 重试、1.5s 内触发合并；接收按 id 去重、先写剪贴板再 ACK；断线退避重连并在重连后补查。
- R4 平台约束：minSdk 33、target/compile 37；后台写剪贴板依赖 `dataSync` 前台服务并处理 `onTimeout`；NFC 使用 ACTION_NDEF_DISCOVERED 专用 Activity + `DISPATCH_NFC_MESSAGE` 权限。
- R5 交付：debug APK（M1–M3）与签名 release APK（M4）。

## Child tasks

| 子任务 | 交付 | 状态 |
| --- | --- | --- |
| `12-14-clipboard-probe` (M0) | 可行性探针：前台/后台写剪贴板、NFC 启动、SSE 保活 | 已完成（结论见 `apps/clipboard-probe/README.md`） |
| `12-15-clipboard-sync-android-m1` | 项目脚手架、设置页（Keystore 凭据）、手动发送、手动接收（拉取→校验→写入→ACK）、诊断、协议单测 | 待开发 |
| M2 NFC 发送（待建） | NDEF 贴纸拉起 App → 等待焦点 → 读剪贴板 → 发送 | 未开始 |
| M3 自动接收（待建） | ntfy JSON 流 + 前台服务 + 退避重连 + 补查 | 未开始 |
| M4 发布（待建） | 签名配置、release APK、安装说明 | 未开始 |

## Cross-child acceptance

- [ ] 真机（REDMI K90 Pro Max / Android 17）上完成一次 手机→电脑 与 电脑→手机 的端到端同步，NAS 日志无正文泄露。
- [ ] 所有里程碑 `testDebugUnitTest`、`lintDebug`、`assembleDebug` 通过。

## Out of scope

- NAS 服务与 Windows 客户端的功能改动（已有实现）。
- 非纯文本（图片、文件）剪贴板。
