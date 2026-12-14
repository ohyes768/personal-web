# ClipboardSync Windows 客户端

NFC 剪贴板同步方案的 Windows 端常驻托盘客户端，采用纯 Go + Win32 原生 API 实现（零 CGO、单文件免安装、无黑框窗口）。

## 核心能力

- **系统托盘常驻**：单实例运行（再次启动自动唤起设置窗口），支持 Explorer 重启自动恢复托盘图标。
- **全局快捷键发送**：默认 `Ctrl+Alt+V`（`MOD_NOREPEAT`），按快捷键立即读取 `CF_UNICODETEXT` 并发送至 NAS；支持在设置窗口录制组合键，更换时先验证并注册新热键再释放旧热键。
- **防误覆盖自动接收**：按固定周期串行轮询 NAS；写入剪贴板前校验 `GetClipboardSequenceNumber`，首次启动 / 锁屏解锁 / 休眠唤醒 / 恢复自动接收 / 断网重连后首次有效查询仅提示不自动覆盖，避免覆盖本机已有剪贴板内容。
- **安全与隐私边界**：
  - 仅允许填写纯 `https://` 源地址（禁止路径、查询参数、账号信息与重定向），始终校验系统根证书。
  - 电脑专用令牌仅保存在当前用户的 **Windows 凭据管理器**（目标名 `ClipboardSync:<origin>`），绝不写入 `config.json` 或日志。
  - `%LOCALAPPDATA%\ClipboardSync\` 仅保存无敏感信息的配置、去重状态与限量轮转脱敏日志（单文件 1 MiB，保留 3 份，不记录剪贴板内容、令牌和空轮询 204）。
- **无管理员登录自启与卸载清理**：在当前用户启动目录维护 `ClipboardSync.lnk` 快捷方式（移动可执行文件后自动修复路径）；支持设置页内或命令行一键卸载清理。

## 目录结构

```text
apps/clipboard-sync-windows/
├── cmd/clipboard-sync/         # 主程序入口、应用编排与卸载清理模式
├── internal/
│   ├── api/                    # NAS HTTPS 客户端、严格响应校验与模拟 NAS（MockNAS）
│   ├── clipboard/              # 剪贴板抽象、UTF-16 转换、序列号校验与 Win32 非阻塞原语
│   ├── config/                 # config.json / state.json 原子存储、Windows 凭据管理器、脱敏轮转日志
│   ├── desktop/                # Win32 隐藏窗口、消息循环、SetTimer 剪贴板调度、托盘、热键、设置窗、自启、网络监听
│   └── sync/                   # 单槽发送重试、串行接收防覆盖、丢 ACK 去重与会话/休眠/断网状态机
├── scripts/
│   ├── build.ps1               # 编译无控制台单文件 clipboard-sync.exe
│   └── uninstall-cleanup.ps1   # 卸载清理脚本
└── README.md
```

## 编译与测试

在 `apps/clipboard-sync-windows` 目录下执行：

```powershell
# 运行静态检查与全量单元测试（默认使用 MockClipboard 与 MockNAS，不污染本机剪贴板）
go vet ./...
go test ./...

# 如需手工验证真实 Windows 剪贴板读写（会临时修改本机剪贴板）
$env:CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST = "1"
go test -v ./internal/clipboard ./cmd/clipboard-sync

# 编译无控制台窗口的单文件可执行程序（输出至 dist\clipboard-sync.exe）
.\scripts\build.ps1
```

或直接使用 Go 命令构建：

```powershell
$env:CGO_ENABLED = "0"
$env:GOOS = "windows"
$env:GOARCH = "amd64"
go build -trimpath -ldflags="-s -w -H=windowsgui" -o dist\clipboard-sync.exe ./cmd/clipboard-sync
```

## 首次使用

1. 运行 `clipboard-sync.exe`，首次启动会自动弹出 **ClipboardSync 设置** 窗口。
2. 填写 NAS 服务的 HTTPS 源地址（例如 `https://clip.example.com`）与电脑专用令牌。
3. 点击 **测试连接** 确认 HTTPS 连接状态与认证状态均正常，然后点击 **保存**。
4. 日常操作：
   - 电脑 → 手机：复制文本后按 `Ctrl+Alt+V`（或右键托盘菜单点 **发送当前文本**）。
   - 手机 → 电脑：自动接收开启时会自动写入并弹出托盘提示；如当前有待确认内容，点击通知气泡或托盘菜单中的 **点击接收手机新内容** 即可手动接收。

## 卸载与清理

两种方式均可安全清理（不会影响其他程序的凭据或系统剪贴板历史）：

1. 在设置窗口点击左下角 **卸载清理...**，按提示确认后退出，再删除 `clipboard-sync.exe`。
2. 或运行命令行清理模式 / 清理脚本：

```powershell
# 仅移除开机自启与本应用在 Windows 凭据管理器中的令牌
.\dist\clipboard-sync.exe --uninstall-cleanup

# 同时删除 %LOCALAPPDATA%\ClipboardSync 本地配置、状态与日志目录
.\dist\clipboard-sync.exe --uninstall-cleanup --clear-local-data

# 或直接执行 PowerShell 辅助脚本
.\scripts\uninstall-cleanup.ps1 -ClearLocalData
```
