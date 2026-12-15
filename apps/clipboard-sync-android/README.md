# clipboard-sync-android

手机 ⇄ Windows 电脑剪贴板同步的 Android 端（Kotlin + Compose）。中转服务为 `backend/clipboard-sync`（NAS Go 服务），对端为 `apps/clipboard-sync-windows`。设计稿见 `.trellis/tasks/12-15-clipboard-sync-android/research/`。

## 里程碑

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 可行性探针（`apps/clipboard-probe`） | 完成 |
| M1 | 手动发送 / 手动接收闭环、设置、诊断 | 完成（真机验证通过） |
| M2 | NFC 贴纸触发发送（贴纸管理、专用 Activity、焦点读取、重试/合并） | 完成（实体贴纸一碰即发真机验证通过） |
| M3 | ntfy 自动接收 + 前台服务 | 未开始 |
| M4 | 签名 release APK | 未开始 |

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
ui/         发送 / 接收 / 设置 / 诊断
```

## 安全约束

- 令牌只以 Keystore 密文落盘；release 仅允许 `https://`；永不跟随重定向、不忽略证书。
- 剪贴板正文不持久化、不写日志；诊断页只记录状态码 / 错误码 / 阶段。

## NFC 发送（M2）

1. 「贴纸」页 → 「绑定贴纸」→ 靠近空白 NDEF 贴纸；贴纸已有其他内容时弹出覆盖确认，确认后需**再次贴近**完成写入。写入自定义 MIME 记录 `application/vnd.clipboardsync.send`（版本 + 随机绑定 ID），回读核对后不锁卡。NFC 读写必须在 `ReaderCallback` 内同步完成，放到后台线程会得到 `Tag is out of date`。
2. 在任意应用复制文本，亮屏解锁状态下碰贴纸 → 系统拉起 `NfcSendActivity`（需 `DISPATCH_NFC_MESSAGE` 权限）→ 等待窗口焦点 → 读剪贴板一次 → POST；成功提示"已发送到 NAS"后 1.5s 自动返回原应用。
3. 未绑定 / 他人贴纸：提示后退出，零上传。3s 内连续触碰合并为一次；旋转不重发；进程被杀后只显示"上次发送被中断"。
4. 仅 debug 构建可用 adb 模拟（无标签，页面标注"测试模式"）：

   ```powershell
   adb shell am start -a android.nfc.action.NDEF_DISCOVERED -t application/vnd.clipboardsync.send -p cn.duomi77.clipboardsync
   ```
   Android 17 对 `DISPATCH_NFC_MESSAGE` 强制执行，adb shell（uid 2000）无法启动受保护的 Activity，因此 debug 清单对该 Activity 移除了权限（`app/src/debug/AndroidManifest.xml`）；release 保持权限，仅系统 NFC 分发可拉起。

### HyperOS（REDMI K90 Pro Max）实测行为与对策

- 贴纸只写 MIME 记录时，系统会弹"是否打开卡片"（山姆 App 等也声明处理 `*/*` NDEF）。对策：写入时追加 **Android Application Record（AAR）**，不再询问。
- HyperOS 对带 AAR 的标签**不分发 NDEF intent**，而是用 launcher intent 打开 App 并附带 `android.nfc.extra.TAG`。对策：`MainActivity`（`singleTask`）在 `onCreate/onNewIntent` 读取该 Tag、校验为本机绑定贴纸后跳转 `NfcSendActivity`；前台读卡仅作兜底（分发后贴纸未离开场强时不会再次上报）。
- 物理重复触碰会在 ~2s 内重复分发：合并窗口由规范的 1.5s 放宽到 3s（`TriggerMerger.WINDOW_MS`），`MainActivity` 与 `NfcSendViewModel` 两层合并。
