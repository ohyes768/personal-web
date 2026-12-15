# M2 implementation plan

1. 纯 Kotlin 层：`TagPayload` / `TagVerifier` / `RetryPolicy` / `SendJob` / `ClipboardGate` + 单测（含 1.5s 合并、30s 预算、取消、重建不重发）。
2. Android 层：`NfcTagWriter`、`TagBindingStore`、`NfcSendActivity` + `NfcSendViewModel`、Manifest。
3. UI：贴纸管理页（绑定 / 解绑 / 测试识别），设置页加入口；诊断事件。
4. 门槛：`testDebugUnitTest lintDebug assembleDebug`。
5. 真机：安装；本机 Go 服务 + `adb reverse`；adb 模拟 NDEF 拉起 → 验证发送、合并、旋转；实体贴纸视用户是否提供。
6. 收尾：README 里程碑表、提交计划确认。
