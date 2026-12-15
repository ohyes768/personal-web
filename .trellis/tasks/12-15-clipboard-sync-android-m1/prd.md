# Android clipboard sync M1: manual send/receive loop

## Goal

建立 `apps/clipboard-sync-android` 工程，打通"手动发送 / 手动接收"最小闭环，并把网络协议、载荷校验、凭据加密存储做成可单测的独立层，供 M2（NFC）与 M3（自动接收）直接复用。

## Requirements

- R1 工程：Kotlin + Compose Material3，minSdk 33 / target 37 / compile 37；工程结构与依赖版本对齐 `apps/family-parking-android`（AGP 8.11.1、Kotlin 2.2.21、Gradle 8.14、compose-bom 2025.05.01）；`allowBackup=false`、`usesCleartextTraffic=false`。
- R2 设置页：服务器地址、手机令牌、ntfy 地址/主题/令牌；保存后用 Android Keystore（AES/GCM）加密落盘并排除备份；"测试连接"调用 `GET /health`。
- R3 协议层（`network`）：OkHttp + kotlinx.serialization；仅允许 `https://`（debug 构建允许 `http://` 以便联调本机 Go 服务）；不跟随重定向；错误体解析为 `{"error": code}`；400/413/415 → 校验错误，401/403 → 凭据错误，429 → 读取 `Retry-After`。
- R4 载荷校验（`clipboard`）：非空、UTF-8 字节数 1..262144、不含 U+0000；`request_id` 使用 UUID（符合 `[A-Za-z0-9_-]{1,64}`）。
- R5 手动发送：点击按钮读取当前剪贴板（前台）→ 校验 → `POST`；展示 HTTP 状态 / 错误码 / 消息 id；成功 201 与去重命中 200 均视为成功。
- R6 手动接收：`GET latest` → 校验 `from=="windows"`、`id` 为 32 位十六进制、`expires_at` 未过期 → `ClipData.newPlainText` + `EXTRA_IS_SENSITIVE` 写入 → 记录 last-written id → `POST ack`；同一 id 重复拉取只补 ACK 不重写。
- R7 诊断页：内存环形日志（最近 100 条，仅状态码/错误码/阶段/耗时，禁止正文、令牌）、App 版本、上次写入 id。
- R8 单元测试：`PayloadValidator`、`ClipboardApi`（MockWebServer：201/200/204/400/401/429/ack 204/网络异常）、接收状态机（含去重）。
- R9 禁止：持久化或记录剪贴板正文、令牌、`Authorization`；引入 NAS/Windows 端改动。

## Acceptance Criteria

- [ ] `./gradlew testDebugUnitTest lintDebug assembleDebug` 全绿。
- [ ] 设置页保存后重启 App，凭据仍可解密使用；`adb shell bmgr`/备份规则确认凭据文件被排除。
- [ ] 本机运行 `go run ./cmd/clipboard-sync serve`，App（debug）手动发送一条文本后，用 `WINDOWS_TOKEN` 拉取可得到相同文本；反向 POST 后 App 手动接收写入剪贴板并 ACK，再次拉取返回 204。
- [ ] 诊断页与 logcat 中不出现正文、令牌。

## Notes

真机未连接时，以单测 + APK 构建作为本里程碑的交付门槛，真机验证顺延到 M2 前。
