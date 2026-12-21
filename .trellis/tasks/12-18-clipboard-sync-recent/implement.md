# 实施计划：最近同步记录与内存短预览

范围以 `prd.md` 为准，技术边界以 `design.md` 为准。本文只规定顺序、接口、验证与检查门。所有改动限定在 `apps/clipboard-sync-android`，不改后端、NAS、Windows 端、ntfy 广播兜底与权限。

## 0. 起点约束

- `app/src/main/java/cn/duomi77/clipboardsync/background/NtfyPushReceiver.kt` 当前有未提交的本地修复：删除了不存在的导入 `cn.duomi77.clipboardsync.sync.ReceiveState`（实际类在 `background` 包内）。保留该删除，不回退。
- 工作区其他未提交内容（`.trellis/tasks/12-18-*` 的文档、`mobile-glance-housing` 的截图）与本任务无关，不纳入任何提交，也不删除。
- 不 `git commit`、不 `git push`、不安装 APK、不改 `.trellis/.developer`。

## 1. 数据模型与接口（先于 UI 固定）

新增 `sync/RecentSync.kt`，包名 `cn.duomi77.clipboardsync.sync`。以下签名是两个实现者之间的契约，不得随意改名。

```kotlin
enum class SyncDirection { TO_PHONE, TO_PC }

enum class SyncStatus(val label: String) {
    PENDING_UNLOCK("待解锁"),
    WRITTEN("已写入剪贴板"),
    WRITTEN_UNACKED("已写入剪贴板，回执未确认"),
    UPLOADED("已上传"),
    UPLOAD_FAILED("上传失败"),
}

@Serializable
data class RecentSyncRecord(
    val key: String,            // "in:<messageId>" 或 "out:<serverId | requestId>"，去重键
    val direction: SyncDirection,
    val status: SyncStatus,
    val atMillis: Long,         // 最后一次状态变化时间
    val seq: Long,              // 首次出现序号，决定行位置（最新在上）
    val hasPreview: Boolean,    // 是否曾有可提供预览的正文；正文本身不落盘
    val reason: String? = null, // 仅限固定错误标签（ServerException.label 或「网络错误」），不含响应体
)

/** 发送/接收路径的记录入口。所有方法不得抛异常给调用方（内部 runCatching，失败只记脱敏诊断）。 */
interface RecentSyncRecorder {
    fun receivePending(messageId: String)                       // 锁屏延后
    fun receiveWritten(messageId: String, text: String, acked: Boolean) // 实际写入；acked=false 为回执未确认
    fun receiveAcked(messageId: String)                         // 已写入行补回执，仅更新已有行，不新增
    fun sendUploaded(serverId: String, text: String)            // 上传成功，可提供预览
    fun sendFailed(requestId: String, reason: String)           // 上传失败（已进入网络阶段）
    object Noop : RecentSyncRecorder { /* 全部空实现 */ }
}

interface RecentSyncStore {
    fun load(): List<RecentSyncRecord>
    fun save(records: List<RecentSyncRecord>)  // 只包含 RecentSyncRecord 字段，不含正文
}

class RecentSync(
    private val store: RecentSyncStore,
    private val now: () -> Long = System::currentTimeMillis,
    private val capacity: Int = 5,
) : RecentSyncRecorder {
    val records: StateFlow<List<RecentSyncRecord>>   // seq 降序，最多 capacity 条
    fun preview(key: String): String?               // 仅内存；无则 null
    fun clear()                                     // 清空记录与全部预览，不触碰 ReceiveStateStore 与系统剪贴板
}

/** 预览：按 Unicode 代码点取前 40 个，绝不截断代理对。 */
internal fun previewOf(text: String): String
```

实现要点：
- 全部变更用 `synchronized(lock)` 串行；`records` 在锁内更新；每次变更后 `store.save` 全量写入。
- 预览仅放在进程内 `Map<String, String>`，按 key 保存；记录被淘汰或 `clear()` 时同步移除。
- `receiveWritten`：已存在同 key 行 → 更新状态为 WRITTEN / WRITTEN_UNACKED、`hasPreview=true`、时间更新、位置不变，并写入预览；不存在 → 新增（分配新 seq）。
- `receivePending`：同 key 已存在则不做任何改动（不把 WRITTEN 退回待解锁）；不存在则新增 PENDING_UNLOCK，`hasPreview=false`。
- `receiveAcked`：只对已存在行生效，且仅当当前为 WRITTEN_UNACKED 时改为 WRITTEN；不新增。
- `sendUploaded`：key=`out:<serverId>`；已存在同 key 则不新增（幂等）；否则新增 UPLOADED，`hasPreview=true`，写入预览。
- `sendFailed`：key=`out:<requestId>`；不存在则新增 UPLOAD_FAILED，`reason` 为传入标签，`hasPreview=false`；已存在则不新增。
- 淘汰：超过 capacity 时删除 seq 最小的行及其预览。
- 重启后：`load()` 恢复行；预览 Map 为空，UI 对 `hasPreview && preview(key)==null` 显示「预览已失效」。
- 接收路径的「空轮询 / 连接成功 / 仅推送到达」不调用任何 recorder 方法。

## 2. 任务分工与顺序

按 SOUL：实现分两个子代理并行，文件互不重叠；我负责合并、运行门禁、并派一个只读审查子代理。

**子代理 A（核心，sync 与数据路径）**：
1. 先写失败测试 `app/src/test/java/cn/duomi77/clipboardsync/RecentSyncTest.kt`，覆盖第 3 节的全部用例，确认先红后绿。
2. 实现 `sync/RecentSync.kt`（含 `previewOf`、`RecentSyncStore` 的 SharedPreferences 实现放在 `storage/RecentSyncStore.kt`，用 kotlinx.serialization，key `records`，prefs 名 `recent_sync`，`MODE_PRIVATE`）。
3. `ReceiveEngine`：新增构造参数 `recorder: RecentSyncRecorder = RecentSyncRecorder.Noop`（放在最后）。在 `handle` 中：Deferred → `receivePending`；Written → `receiveWritten(id, text, acked)`；AlreadyWritten 且 acked → `receiveAcked`；Rejected / Failed / Empty 不记录。补 `ReceiveEngineTest` 用例（见第 3 节）。
4. 接入三处调用方，传入 `recorder = Graph.recentSync`：`background/ReceiveService.kt`、`background/NtfyPushReceiver.kt`（保留既有导入修复）、`ui/AppViewModels.kt` 中 `ReceiveViewModel.receive()`。
5. `Graph`（`ClipboardSyncApp.kt`）新增 `lateinit var recentSync: RecentSync`，在 `init` 中以 `SharedPrefsRecentSyncStore(appContext)` 构造。
6. 发送路径：`ui/AppViewModels.kt` 的 `SendViewModel.send`：Success → `sendUploaded(result.data.id, text)`；Failure/NetworkFailure → `sendFailed(requestId, label)`。注意需把 requestId 提到局部变量。`nfc/NfcSendViewModel.kt` 的 `performSend`：拿到 `SendOutcome.Sent` → `sendUploaded(outcome.id, text)`；`Failed` → `sendFailed(requestId, outcome.label)`；`Cancelled` 不记录。记录调用放在 IO 线程，不影响既有状态机与重试。
7. 确保 `text`、预览不进入 `SavedStateHandle`、DiagLog、通知。

**子代理 B（UI，首页）**：只改 `ui/Screens.kt` 的 `HomeScreen`，并新增 `ui/RecentSyncViewModel.kt`。
- `RecentSyncViewModel : ViewModel`：暴露 `records = Graph.recentSync.records`、`preview(key) = Graph.recentSync.preview(key)`、`clear() = Graph.recentSync.clear()`。
- `HomeScreen`：在「自动接收」行与 `HorizontalDivider` 之后，新增「最近同步」区块：标题行 + 右侧「清空」`TextButton`（无记录时禁用）；无记录显示 Footnote「暂无同步记录」；最多 5 行，最新在上。
- 行文案：`时间 · 方向 · 状态`，方向为「电脑 → 手机」/「手机 → 电脑」；时间：最新一行且距今不足 60 秒显示「刚刚」，否则 `HH:mm`。状态用 `SyncStatus.label`；`reason` 非空时在状态后追加「（reason）」。
- 展开：只有 `hasPreview` 的行可点。展开态用 `remember { mutableStateOf<String?>(null) }` 保存 key，**不得**用 `rememberSaveable`。展开后显示 `preview(key)`，为 null 则显示「预览已失效」。
- 收起：`LifecycleEventEffect(Lifecycle.Event.ON_STOP) { expandedKey = null }`；离开首页时随组合销毁。
- 不改变「自动接收」的开关与状态文案逻辑。

## 3. 测试清单（先红后绿）

`RecentSyncTest`（纯 JVM，使用内存 fake store 与可控时钟）：
1. 连续 6 次 `sendUploaded` 后 records 只剩最新 5 条，seq 降序；被淘汰行的 `preview` 为 null。
2. `receivePending` 后 `receiveWritten` 同 id：行数不变，状态 WRITTEN，hasPreview=true，preview 为前 40 代码点。
3. 同 id 重复 `receiveWritten` 不新增行。
4. `receiveWritten(acked=false)` → WRITTEN_UNACKED；`receiveAcked` → WRITTEN；`receiveAcked` 对未知 id 不新增。
5. `receivePending` 对已 WRITTEN 的 id 不退回待解锁。
6. `previewOf`：中文、emoji（代理对）、超长文本各一例，结果代码点数 ≤ 40，且不以孤立高/低代理结尾。
7. `sendFailed` → UPLOAD_FAILED，hasPreview=false，preview 为 null，reason 保留；同 requestId 重复调用不新增。
8. 持久化：用样本文本（如 `SAMPLE-不含敏感信息`）写入后，store 保存的序列化结果不包含该文本；新建 `RecentSync` 读同一 store：行与时间、方向、状态恢复，`hasPreview` 为 true 但 preview 为 null。
9. `clear()`：records 为空、store 保存空列表、preview 清空；`ReceiveStateStore` 不被调用（用 fake 断言无关）。

`ReceiveEngineTest` 增补（沿用现有 MockWebServer 与 fake clipboard，传入 fake recorder）：
10. 锁屏（allowWrite 为 false）→ 记录 `receivePending`，未 ACK、未写入。
11. Deferred 后解锁再次拉取 → 同一行变为 WRITTEN 并带预览，ACK 成功。
12. ACK 失败 → WRITTEN_UNACKED；下一轮 AlreadyWritten 且 ACK 成功 → 补为 WRITTEN，行数不变。
13. Empty、Failed、Rejected 均不调用任何 recorder 方法。

既有测试全部保持通过（尤其 `ReceiveEngineLockTest`、`AutoReceiveLoopTest`、`NfcRecoveryTest`）。

## 4. 门禁命令（在应用目录执行）

```powershell
cd F:\personal-projects\personal-web\apps\clipboard-sync-android
$env:JAVA_HOME = "<JDK 17 路径>"   # README 要求 JDK 17+；当前 JAVA_HOME 指向 JDK 21，需先确认 17 的安装路径
.\gradlew.bat :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

- 产物：`app/build/outputs/apk/debug/app-debug.apk`，回报绝对路径。
- 检查合并清单：`app/build/intermediates/merged_manifests/debug` 中的 `NtfyPushReceiver` 等 receiver 声明未被误改；不新增 `POST_NOTIFICATIONS` 之外的权限。
- 检查诊断输出：grep 新增代码中的 `DiagLog.log` 调用，确认参数只含阶段名、状态码、固定标签，无正文、无 token。
- 检查通知：`ReceiveService` 的通知内容仍只包含 `ReceiveStatus.label`。

## 5. 审查门

- 子代理 A、B 各自完成后，我先跑第 4 节门禁，任一失败则回到对应子代理修复。
- 门禁通过后，派一个只读审查子代理（generalPurpose，明确「只读，不修改任何文件」）对照 `prd.md` 验收条件与第 3 节清单逐条检查，给出问题清单；有问题交回实现者修复，再复跑门禁。
- 审查不得包含 `git commit`、`git push`、安装。

## 6. 回滚点

- 记录层以独立文件 `sync/RecentSync.kt`、`storage/RecentSyncStore.kt`、`ui/RecentSyncViewModel.kt` 为主；若门禁反复失败，可回退这三处及上述五处调用点，保留 `NtfyPushReceiver.kt` 的导入修复。
- 不做数据迁移：回退后残留的 `recent_sync` prefs 文件无害，可忽略。

## 7. 待真机验证（本任务不执行安装）

以下项目只能在主人确认安装后于真机验证，回报时列为「待真机验证」：
- AC1：连续收发 6 条的首页实时更新与时间方向。
- AC2：锁屏期间的电脑→手机消息显示「待解锁」，解锁后同一行变为「已写入剪贴板」；重复推送不新增行。
- AC3：手机→电脑上传失败的行为；写入后回执失败的显示。
- AC4：中文、表情预览展开、离开首页与切后台收起、重启后「预览已失效」。
- AC5：通知与诊断中无正文；清空后重启仍为空；NFC 与手动发送/接收共用列表。
