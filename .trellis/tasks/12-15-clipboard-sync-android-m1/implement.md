# M1 implementation plan

## Phase 0 — SDK 前置（环境）
1. 下载 `cmdline-tools;latest` 到 `%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest`，接受许可。
2. `sdkmanager "platforms;android-37.0"`。

## Phase 1 — 脚手架
- 从 `apps/family-parking-android` 复制 `gradlew*`、`gradle/wrapper/*`、`settings.gradle.kts`、`gradle.properties`、`libs.versions.toml` 并调整。
- `app/build.gradle.kts`、`AndroidManifest.xml`（allowBackup=false、dataExtractionRules、backup_rules、usesCleartextTraffic=false）、`MainActivity`、主题、字符串。
- 门槛：`./gradlew assembleDebug` 成功（空壳）。

## Phase 2 — 协议与校验层 + 单测
- `Dto.kt`、`ClipboardApi.kt`、`ServerException.kt`、`PayloadValidator.kt`。
- 测试：`PayloadValidatorTest`、`ClipboardApiTest`（MockWebServer 覆盖 201/200/204/400/401/429/ack 204/重定向不跟随/网络异常）。
- 门槛：`./gradlew testDebugUnitTest` 绿。

## Phase 3 — 存储与接收引擎
- `CredentialStore` + `KeystoreCredentialStore`（备份排除规则）。
- `ReceiveEngine` + `ReceiveEngineTest`（去重、过期、非法 from/id）。

## Phase 4 — UI
- 设置页（保存/测试连接）、发送页、接收页、诊断页；`DiagLog` 环形日志。
- 门槛：`./gradlew lintDebug assembleDebug` 绿。

## Phase 5 — 联调
- 本机 `go run ./cmd/clipboard-sync serve`（随机令牌），若真机已连接则安装 debug APK 跑手动闭环；否则记录待真机验证项。

## Phase 6 — 收尾
- 更新 `apps/clipboard-sync-android/README.md`（构建、运行、已知限制）。
- 向用户呈报提交计划（分批 commit），一次性确认后执行，不 amend、不 push。
