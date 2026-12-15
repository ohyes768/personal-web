# Android clipboard sync M3: ntfy auto-receive

## Goal

电脑按 `Ctrl+Alt+V` 后，手机无需碰贴纸、点通知或切回 App，即可在其他应用直接粘贴。App 自己维持一条 ntfy JSON 订阅，收到 `clipboard_available` 后拉取 → 校验 → 写剪贴板 → ACK。

## Requirements

- R1 订阅：仅当用户在首页开启自动接收后，启动前台服务（`dataSync` 类型，声明 `FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_DATA_SYNC` / `POST_NOTIFICATIONS`），维持**唯一一条** `GET {ntfyUrl}/{topic}/json` 连接（`Authorization: Bearer <订阅令牌>`）。解析 NDJSON：`open` → 已连接；`keepalive` → 更新活跃时间；`message` 且 `topic` 匹配且正文为 `clipboard_available` → 触发一次拉取；忽略其他事件。
- R2 串行接收：补查、提示、手动接收串行化；处理期间新提示合并为一次后续查询。复用 M1 `ReceiveEngine`（去重、ACK 规则不变）。
- R3 重连：断线后按 1/2/4/8/16/30/60 s 上限 + 0–20% 抖动退避；重连成功后先补查一次 `latest`；独立心跳看门狗（90 s 无任何事件视为断线）。ntfy 401/403 或证书异常 → 停止重试并在状态中指明"ntfy 凭据/证书错误"；网络恢复可提前重试。
- R4 锁屏暂缓：`KeyguardManager.isKeyguardLocked` 时不写入剪贴板、不 ACK；收到 `ACTION_USER_PRESENT` 后补查一次仍有效的消息，过期则不改变剪贴板。
- R5 互斥：写入走 `ClipboardGate.withWrite`，与 NFC 读取互斥。
- R6 状态通知：低优先级渠道，标题仅为「接收中 / 正在重连（第 n 次）/ 已停止 / ntfy 凭据错误」+「停止」操作；不含正文、令牌、主题。
- R7 系统时限与恢复：用户已开启时用 START_STICKY 允许系统尝试重建。超时停止并提醒，用户主动关闭不提醒。Android 13–14 开机尝试恢复，Android 15+ 开机用通知引导恢复，禁止绕过平台限制。
- R8 诊断与 UI：首页显示自动接收状态、开关与 NFC 绑定状态。手动发送和接收集中到诊断页，保留各自结果。lastWrittenId 持久化去重。
- R9 单测：NDJSON 解析、退避序列、订阅循环状态机（MockWebServer 流式响应：open → message → 断线 → 重连补查；401 停止；锁屏暂缓 + 解锁补查）。
- R10 不做：无限拉起、remoteMessaging 类型、通知中显示正文、关闭证书校验。

## Acceptance Criteria

- [x] `./gradlew testDebugUnitTest lintDebug assembleDebug` 全绿。
- [ ] 真机：开启自动接收后回桌面，电脑 `Ctrl+Alt+V`，手机在 5 s 内可直接粘贴（家庭 Wi-Fi，20 次统计成功数/中位/最慢）。
- [ ] 息屏/锁屏时电脑发送 → 解锁后可直接粘贴；已过期消息不覆盖剪贴板。
- [ ] Wi-Fi ↔ 移动网络切换后仅一条有效订阅，恢复后补查一次，消息最多写入一次。
- [ ] 通知、诊断、logcat 无正文 / 令牌 / 主题。

## Notes

真机 ntfy 外部地址 / 主题 / 只读订阅令牌由用户提供（NAS 生产环境）。
