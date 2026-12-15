# Android clipboard sync M2: NFC tag triggers send

## Goal

绑定一张 NDEF 贴纸后，用户在其他应用复制文本、亮屏解锁状态下碰一下贴纸，即完成"读取剪贴板一次 → POST 到 NAS"，无需打开 App。未绑定/未知标签零上传。

## Requirements

- R1 贴纸管理页：显示 NFC 可用性、绑定状态；「绑定」（写入 MIME 记录 `application/vnd.clipboardsync.send`，载荷 = 版本 + 随机绑定 ID；已有内容须确认覆盖；写后回读核对；不锁卡）、「解绑」（清空本地绑定 ID，不改写贴纸）、「测试识别」（只校验标签，不读剪贴板、不发请求）。
- R2 专用 `NfcSendActivity`：`ACTION_NDEF_DISCOVERED` + 上述 MIME，`android:permission="android.permission.DISPATCH_NFC_MESSAGE"`，与手动入口分开；`singleTop` + `excludeFromRecents`；解锁且窗口获得焦点后才读取剪贴板，焦点超时（3s）或未解锁则提示并退出，不使用旧值。
- R3 发送：首次校验标签（绑定 ID 匹配），读取剪贴板一次 → `PayloadValidator` → `ClipboardApi.send`，`request_id` 为 UUID；仅对超时/5xx 在 30 秒内退避重试（1s/2s/4s/8s，上限 30s），400/401/403 不重试；201/200 均成功，提示"已发送到 NAS"；页面展示阶段与结果，成功后 1.5s 自动 `finish` 回到原应用。
- R4 去重与重建：同一贴纸 1.5s 内连续触发合并；旋转/重建不重复发送（发送状态放 ViewModel + 已发送的 request_id 保存在 `onSaveInstanceState`）；新的触发取消旧任务的重试。
- R5 互斥：读取剪贴板与（M3）接收写入共用一把 `ClipboardGate` 互斥锁；本里程碑只提供实现 + 单测，接收侧接入在 M3。
- R6 诊断：记录阶段（tag_checked / focused / read / send / retry / done / aborted）、HTTP 状态、错误码、耗时；不记录正文、绑定 ID、令牌。
- R7 单测：绑定载荷编解码、标签校验（匹配 / 不匹配 / 非 NDEF / 空消息）、重试策略（超时与 5xx 重试、4xx 不重试、30s 预算、新触发取消旧任务）、合并窗口、模拟重建不重发。
- R8 debug 便利：debug 构建下，Intent 无 `NdefMessage`（adb 模拟）视为"测试模式（无标签）"，页面醒目标注且不写诊断为真实发送；release 下无消息 = 未知标签，零上传。

## Acceptance Criteria

- [x] `./gradlew testDebugUnitTest lintDebug assembleDebug` 全绿（41 tests，lint 0 errors）。
- [x] adb 模拟（2026-12-15 真机，App 指向真实 NAS）：发送页 → 焦点 → 发送 → 自动返回；Windows 客户端 13:43:50 `clipboard received and written msg_id=6df269bb…` + ack 204；连续两次触发只发一次；空剪贴板不发送。注：adb 需 debug 清单移除 `DISPATCH_NFC_MESSAGE`（API 37 强制执行）。
- [x] 实体贴纸（2026-12-15）：绑定（两次贴近：覆盖确认 → 写入回读核对“贴纸已绑定并核对”）→ 用户在其他应用复制 → 碰贴纸 → Windows 客户端 14:30:37 `clipboard received and written msg_id=7ff75488…` + ack 204，电脑粘贴内容一致。未绑定/陌生贴纸不拉起属于 release 行为，待 M4 验证。
- [ ] 旋转屏幕不重复发送（单测覆盖重建不重发，真机未手动验证）；logcat 无正文 / 令牌 / 绑定 ID。

## 真机修复记录（2026-12-15）

- `NdefMessage(record, null)` vararg 传 null → NPE 崩溃，改为 `NdefMessage(arrayOf(record))`。
- NFC I/O 放到后台协程 → `SecurityException: Tag is out of date`；改为在 `ReaderCallback` 内同步读写，只把结果 post 到 UI。
- 仅 MIME 记录的贴纸 → HyperOS 弹"是否打开卡片"（山姆 App 等也声明处理 `*/*`）。写入 AAR 后不再询问，但 HyperOS 改为 launcher intent + `android.nfc.extra.TAG` 打开 App，不分发 NDEF intent；`MainActivity`（`singleTask`）读取该 Tag 校验后跳转 `NfcSendActivity`。14:45:52 一碰即发验证通过（Windows 14:45:51 收到，1109 字节）。
- 物理重复触碰在 ~2s 内重复分发：合并窗口由规范的 1.5s 放宽到 3s（`TriggerMerger.WINDOW_MS`），`MainActivity` 与 `NfcSendViewModel` 两层合并。

## Notes

实体贴纸测试依赖用户提供贴纸；无贴纸时以 adb 模拟 + 单测为门槛，实体验证顺延。
