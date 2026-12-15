# M2 design

## New files

```
nfc/TagPayload.kt        // 数据类 + 编解码：MimeRecord("application/vnd.clipboardsync.send", bytes)
                         // 格式：版本 u8(1) || 16 字节随机绑定 ID（Base64 存于 prefs，非机密）
nfc/TagVerifier.kt       // intent -> NdefMessage? -> 校验结果 Match / Mismatch / NotNdef / Empty
nfc/TagBindingStore.kt   // 绑定 ID 读写（SharedPreferences clipboard_sync_prefs，随备份无妨）
nfc/NfcTagWriter.kt      // 写入（Ndef.writeNdefMessage）+ 回读核对；封装为接口以便单测编解码
nfc/NfcSendActivity.kt   // 轻量发送页 + 焦点等待 + 流程编排
nfc/NfcSendViewModel.kt  // 持有 SendJob 状态，旋转不重发
sync/SendJob.kt          // 纯 Kotlin：读取 → 校验 → 发送 → 重试策略；注入 clock/api/clipboard
sync/RetryPolicy.kt      // 退避 1/2/4/8s，预算 30s，仅网络错误 / 5xx / 429
clipboard/ClipboardGate.kt // Mutex 封装，M3 复用
ui/settings/TagManagerScreen.kt
```

## Flow (NfcSendActivity)

1. `onCreate/onNewIntent` → 取 intent → `TagVerifier.verify`；非 Match：显示"未绑定标签"并 finish（release）；debug 无消息 → 测试模式标记。
2. 合并：`ClipboardSyncApp.lastLaunchAt`，距上次 < 1.5s 直接忽略。
3. 等待 `hasWindowFocus() && keyguard 未锁定`，轮询 100ms，上限 3s；超时 → "请解锁后重试"。
4. `SendJob.run()` 在 `ViewModel` 协程中：`ClipboardGate.withRead { clipboard.readText() }` → 校验 → send；失败按 `RetryPolicy` 重试同一快照与 request_id。
5. 成功/最终失败 → 显示结果 1.5s → `finish()`；`onSaveInstanceState` 保存 `request_id`，重建后若已有结果直接显示，不重发。

## Manifest

```xml
<uses-permission android:name="android.permission.NFC" />
<uses-feature android:name="android.hardware.nfc" android:required="false" />
<activity android:name=".nfc.NfcSendActivity" android:exported="true"
    android:launchMode="singleTop" android:excludeFromRecents="true"
    android:permission="android.permission.DISPATCH_NFC_MESSAGE"
    android:theme="@style/Theme.ClipboardSync">
  <intent-filter>
    <action android:name="android.nfc.action.NDEF_DISCOVERED" />
    <category android:name="android.intent.category.DEFAULT" />
    <data android:mimeType="application/vnd.clipboardsync.send" />
  </intent-filter>
</activity>
```
`DISPATCH_NFC_MESSAGE` 若 API 37 平台中不存在，lint 会报 UnknownPermission，届时以 `tools:ignore` 处理并记录。

## Risks

- HyperOS 对 NFC 分发的影响（Android 17 的 HTTP(S) 标签通知规则不适用于自定义 MIME）。
- 前台 Activity 焦点时序：探针已验证 ADB 模拟可拉起；实体标签待验证。
