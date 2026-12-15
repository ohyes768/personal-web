# M1 design

## Stack (与 family-parking-android 对齐)

AGP 8.11.1 · Kotlin 2.2.21 · Gradle 8.14 · compose-bom 2025.05.01 · activity-compose 1.10.1 · lifecycle 2.9.1 · OkHttp 4.12.0 · kotlinx-serialization-json 1.7.1 · coroutines 1.10.2 · JUnit 4.13.2 + MockWebServer 4.12.0 + kotlinx-coroutines-test。

compileSdk 37 需要 `android.suppressUnsupportedCompileSdk=37`（AGP 8.11 对更高 compileSdk 仅告警）；本机 SDK 缺 platform 37 与 cmdline-tools，执行前先安装。

## Modules (single `:app`, package `local.clipboardsync`)

```
app/src/main/java/local/clipboardsync/
├── MainActivity.kt              // NavHost: Send / Receive / Settings / Diagnostics
├── ui/{send,receive,settings,diagnostics}/
├── network/
│   ├── ClipboardApi.kt          // OkHttp 调用 + 错误映射
│   ├── Dto.kt                   // @Serializable SendRequest / MessageResponse / ErrorResponse
│   └── ServerException.kt       // httpStatus, errorCode, retryAfterSec
├── clipboard/PayloadValidator.kt
├── clipboard/ClipboardWriter.kt // ClipboardManager 写入 + EXTRA_IS_SENSITIVE（接口化便于单测）
├── sync/ReceiveEngine.kt        // latest → validate → write → ack，去重（纯 Kotlin，可单测）
├── storage/CredentialStore.kt   // 接口 + KeystoreCredentialStore（AES/GCM，SharedPreferences，备份排除）
└── diag/DiagLog.kt              // 环形日志 StateFlow
```

## Key decisions

- **Keystore 直连而非 EncryptedSharedPreferences**：`security-crypto` 已弃用；自写 60 行 AES/GCM 封装（alias `clipboard_sync_master`，`setUserAuthenticationRequired(false)`），密文 base64 存 `SharedPreferences`，文件名加入 `dataExtractionRules` / `fullBackupContent` 排除。
- **协议层返回 sealed result**：`ApiResult<T> = Success(data, httpStatus) | Failure(ServerException) | NetworkFailure(cause)`，UI 只消费 sealed 类型，便于测试且避免异常穿透 Compose。
- **ReceiveEngine 注入 writer 与 lastWrittenId 存储**：去重逻辑在 JVM 单测覆盖；Android 实现用 `ClipboardManager`。
- **HTTPS 约束**：`BuildConfig.DEBUG` 时放行 `http://`（仅限本机联调），release 强制 `https://`；OkHttp `followRedirects(false)`，默认信任链。
- **导航**：`navigation-compose` 不引入，用 `rememberSaveable` + 简单枚举切换，减少依赖。

## Risks

- AGP 8.11 + compileSdk 37 的兼容性（仅告警，若编译报错则改用 `platforms;android-36` 并在 M4 前升级 AGP）。
- `android.permission.DISPATCH_NFC_MESSAGE` 是否存在于 API 37（M2 处理；M1 不涉及）。
