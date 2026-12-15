# clipboard-sync-android

手机 ⇄ Windows 电脑剪贴板同步的 Android 端（Kotlin + Compose）。中转服务为 `backend/clipboard-sync`（NAS Go 服务），对端为 `apps/clipboard-sync-windows`。设计稿见 `.trellis/tasks/12-15-clipboard-sync-android/research/`。

## 里程碑

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 可行性探针（`apps/clipboard-probe`） | 完成 |
| M1 | 手动发送 / 手动接收闭环、设置、诊断 | 完成（真机验证待 USB 安装授权） |
| M2 | NFC 贴纸触发发送 | 未开始 |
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
network/    ClipboardApi（OkHttp + kotlinx.serialization，sealed ApiResult，不跟随重定向）
clipboard/  PayloadValidator（1..262144 字节、无 NUL）、系统剪贴板读写（标记敏感）
sync/       ReceiveEngine：latest → 校验 from/id/有效期 → 写剪贴板 → ACK，按 id 去重
storage/    Keystore AES/GCM 加密的凭据存储（排除备份）
diag/       100 条环形诊断日志（不含正文、令牌）
ui/         发送 / 接收 / 设置 / 诊断
```

## 安全约束

- 令牌只以 Keystore 密文落盘；release 仅允许 `https://`；永不跟随重定向、不忽略证书。
- 剪贴板正文不持久化、不写日志；诊断页只记录状态码 / 错误码 / 阶段。
