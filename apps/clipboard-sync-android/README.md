# clipboard-sync-android

手机 ⇄ Windows 电脑剪贴板同步的 Android 端（Kotlin + Compose）。中转服务为 `backend/clipboard-sync`（NAS Go 服务），对端为 `apps/clipboard-sync-windows`。设计稿见 `.trellis/tasks/12-15-clipboard-sync-android/research/`。

## 日常怎么用

- **电脑 → 手机**：复制文字后按 `Ctrl+Alt+V`。电脑把文字发到 NAS，手机自动取回，直接粘贴即可。
- **手机 → 电脑**：解锁手机，复制文字，碰一下已绑定的 NFC 贴纸。通知补收不改变这个方向的操作。

**ntfy 只负责提醒，文字从 NAS 取。** 开启「自动接收」后，剪贴板同步通常通过自己的长连接收到提醒。如果长连接断了，官方 ntfy 仍能发出消息通知，且系统已连接「通知补收」服务，手机就能通过这条备用通道向 NAS 补查。两路同时收到同一条消息也只写一次。

锁屏或息屏时不会写入剪贴板。解锁后会补查最新消息，消息从发送起只保留 **5 分钟**，过期后需要在电脑上重新发送。系统强行停止或冻结应用时，两条通道都可能无法及时工作。

**2026-12-21 · REDMI K90 Pro Max**：已覆盖安装通知监听版，替换被系统拦截的旧广播方案。备用通道仍待单独验证：保持「自动接收」开启、通知补收显示「已连接」，仅停止主通道后从电脑发送测试文字。确认手机可粘贴，且「诊断」出现对应的 `ntfy-listener → written`。仅显示「已连接」不能证明补收成功。

## 里程碑

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 可行性探针（`apps/clipboard-probe`） | 完成 |
| M1 | 手动发送 / 手动接收闭环、设置、诊断 | 完成（真机验证通过） |
| M2 | NFC 贴纸触发发送（贴纸管理、专用 Activity、焦点读取、重试/合并） | 完成（实体贴纸一碰即发真机验证通过） |
| M3 | ntfy 自动接收 + 前台服务 | 已实现（此前 20/20 次在 5 秒内到达，已验证 5G 收件、锁屏延后及解锁补查，长期稳定性待验） |
| M4 | 签名 release APK | 未开始 |

## 后续工作（2026-12-15）

当前手机安装的是 Debug 版。优先验证日常不打开 APP 时的后台可靠性，再准备正式版。详见 [M3 真机记录与验收清单](../../.trellis/tasks/archive/2026-12/12-15-clipboard-sync-android-m3/verification.md)。

1. **后台稳定性**。连续运行至少 24 小时，验证 Wi-Fi 与 5G 双向切换、重启后通知和首次碰贴纸恢复、服务超时提醒。
2. **M4 正式发布**。配置签名，确认 Release 包不含调试模拟入口，构建并验证签名 APK。补充安装、升级及从 Debug 版迁移的说明，注明是否需要重新配对和绑定贴纸。
3. **可选优化**。优先考虑扫码配对，免填 5 个参数。其次考虑保存时自动测试连接、配对并授权后自动开启接收、下拉快捷发送。最后再评估精简设置与诊断按钮。这些提议尚未排期。

## 构建

```powershell
$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"   # AGP 8.11 需要 JDK 17+
.\gradlew.bat testDebugUnitTest lintDebug assembleDebug
```

需要 SDK 组件 `platforms;android-37.0`（compileSdk 37，AGP 8.11 仅告警，已在 `gradle.properties` 抑制）。APK 输出 `app/build/outputs/apk/debug/app-debug.apk`。

### 联调真实 Go 服务（可选）

```powershell
# 终端 1：启动 NAS 服务的本机副本
cd backend/clipboard-sync
$env:PHONE_TOKEN = "p" * 48; $env:WINDOWS_TOKEN = "w" * 48; $env:LISTEN_ADDR = "127.0.0.1:18080"
go run ./cmd/clipboard-sync serve

# 终端 2：跑 LiveServerSmokeTest（未设置以下变量时自动跳过）
cd apps/clipboard-sync-android
$env:CLIPBOARD_SYNC_URL = "http://127.0.0.1:18080"
$env:CLIPBOARD_SYNC_PHONE_TOKEN = "p" * 48; $env:CLIPBOARD_SYNC_WINDOWS_TOKEN = "w" * 48
.\gradlew.bat testDebugUnitTest --tests "*LiveServerSmokeTest"
```

真机上连接本机服务：`adb reverse tcp:18080 tcp:18080`，App 设置页填 `http://127.0.0.1:18080`（仅 debug 构建放行 http）。

## 结构

```
nfc/       TagPayload（版本 + 16 字节绑定 ID）、TagVerifier、NfcTagIo（读/写/回读核对）、NfcSendActivity/ViewModel
network/    ClipboardApi（OkHttp + kotlinx.serialization，sealed ApiResult，不跟随重定向）
clipboard/  PayloadValidator（1..262144 字节、无 NUL）、系统剪贴板读写（标记敏感）
sync/       ReceiveEngine：latest → 校验 from/id/有效期 → 写剪贴板 → ACK，按 id 去重
sync/       SendJob（同一 request_id 重试）、RetryPolicy（30s 预算，仅网络/5xx/429）、TriggerMerger（1.5s 合并）
storage/    Keystore AES/GCM 加密的凭据存储（排除备份）
diag/       100 条环形诊断日志（不含正文、令牌）
ui/         首页（自动接收状态与开关） / NFC 贴纸 / 设置 / 诊断（手动收发与日志）
```

## 安全约束

- 令牌只以 Keystore 密文落盘；release 仅允许 `https://`；永不跟随重定向、不忽略证书。
- 剪贴板正文不持久化、不写日志；诊断页只记录状态码 / 错误码 / 阶段。

## NFC 发送（M2）

1. 首页 → 「NFC 贴纸」 → 「绑定贴纸」→ 靠近空白 NDEF 贴纸；贴纸已有其他内容时弹出覆盖确认，确认后需**再次贴近**完成写入。写入自定义 MIME 记录 `application/vnd.clipboardsync.send`（版本 + 随机绑定 ID），回读核对后不锁卡。NFC 读写必须在 `ReaderCallback` 内同步完成，放到后台线程会得到 `Tag is out of date`。
2. 在任意应用复制文本，亮屏解锁状态下碰贴纸 → 系统拉起 `NfcSendActivity`（需 `DISPATCH_NFC_MESSAGE` 权限）→ 等待窗口焦点 → 读剪贴板一次 → POST；成功提示"已发送"后 1.5s 自动返回原应用。
3. 未绑定 / 他人贴纸：提示后退出，零上传。3s 内连续触碰合并为一次；旋转不重发；进程被杀后只显示"上次发送被中断"。
4. 仅 debug 构建可用 adb 模拟（无标签，页面标注"模拟触发"）：

   ```powershell
   adb shell am start -a android.nfc.action.NDEF_DISCOVERED -t application/vnd.clipboardsync.send -p cn.duomi77.clipboardsync
   ```
   Android 17 对 `DISPATCH_NFC_MESSAGE` 强制执行，adb shell（uid 2000）无法启动受保护的 Activity，因此 debug 清单对该 Activity 移除了权限（`app/src/debug/AndroidManifest.xml`）；release 保持权限，仅系统 NFC 分发可拉起。

### HyperOS（REDMI K90 Pro Max）实测行为与对策

- 贴纸只写 MIME 记录时，系统会弹"是否打开卡片"（山姆 App 等也声明处理 `*/*` NDEF）。对策：写入时追加 **Android Application Record（AAR）**，不再询问。
- HyperOS 对带 AAR 的标签**不分发 NDEF intent**，而是用 launcher intent 打开 App 并附带 `android.nfc.extra.TAG`。对策：`MainActivity`（`singleTask`）在 `onCreate/onNewIntent` 读取该 Tag、校验为本机绑定贴纸后跳转 `NfcSendActivity`；前台读卡仅作兜底（分发后贴纸未离开场强时不会再次上报）。
- 物理重复触碰会在 ~2s 内重复分发：合并窗口由规范的 1.5s 放宽到 3s（`TriggerMerger.WINDOW_MS`），`MainActivity` 与 `NfcSendViewModel` 两层合并。

## 自动接收（M3）

1. 「设置」页填写 ntfy 地址 / 主题 / **只读**订阅令牌（令牌用 Keystore 加密保存）。NAS 侧为手机单独签发只读令牌：`docker exec clipboard-ntfy ntfy token add -l phone clip-sub`；反向代理需对 ntfy 路径关闭 `proxy_buffering` 并把 `proxy_read_timeout` 调到 3600s（流式订阅是长连接，ntfy 每 45s 发一次 keepalive）。
2. 首页打开「自动接收」→ 授权通知 → 前台服务（`ReceiveService`，`specialUse` 类型）常驻一条 ntfy JSON 流；电脑 `Ctrl+Alt+V` 后手机收到事件 → 拉取 → 校验来源/有效期 → 写入剪贴板（敏感标记）→ ACK。状态栏常驻通知只显示连接状态，不含正文、主题、令牌。
3. 锁屏 / 息屏时不写入：事件缓存到解锁（`ACTION_USER_PRESENT`）后补查一次；服务端消息 5 分钟过期，过期消息不会覆盖剪贴板。断流按 1s→60s 退避重连，重连成功必做一次补查；`lastWrittenId` 持久化避免重复写入。
4. 开关状态持久化。进程被系统回收后由系统尝试重建服务，打开应用也会检查是否需要恢复。开机完成后，Android 13–14 尝试直接启动，Android 15+ 发恢复通知。也可以直接碰已绑定的 NFC 贴纸，应用先读取本次要发送的文本，再尝试恢复已开启但停止的自动接收，避免补查覆盖待发内容。服务异常时提示，主动关闭不提醒。通知需要授权，系统强杀、强行停止或冻结期间无法保证送达。
5. 默认网络变化会重建订阅。每轮订阅独立编号，迟到的旧事件不能结束新连接。心跳 90 秒无响应时取消连接，等待读取线程退出最多 2 秒。流客户端不复用普通请求的读超时与总超时。
6. 解锁时补查，收到息屏事件且持续至少 90 秒时额外重建订阅。写入前重新检查锁屏及亮屏状态。HyperOS 可能在后台冻结应用，即便前台服务通知仍在，冻结期间也无法处理网络和解锁事件。如需持续后台接收，可在系统「应用管理 → 剪贴板同步 → 省电策略」选「无限制」。消息仅保留 5 分钟，超时无法补收。
7. 可选：让官方 ntfy 订阅相同服务器和主题并允许其发布消息通知。首页点「ntfy 通知补收」→ 系统通知使用权 → 剪贴板同步，返回确认「已连接」。此权限可访问其他应用通知，和普通通知权限不同，可按原路径撤销，不影响长连接。关闭自动接收会停止两路自动写入，不会撤销系统权限。
8. 监听绑定及收到官方 ntfy 普通通知时补查 NAS，不依赖旧版隐式广播，不读取通知标题、正文或历史。无法按主题区分，其他 ntfy 主题也可能触发空查询。监听未绑定或 ntfy 未发布通知时无法保证补收。在「诊断」查看 `ntfy-listener`：`written` 表示此通道写入并确认，`empty` 或 `duplicate` 不代表独立补收成功。

## 手动排障

首页 → 诊断 → 手动收发。发送读取当前剪贴板，接收会用有效新消息覆盖手机剪贴板。两项均使用真实服务。
