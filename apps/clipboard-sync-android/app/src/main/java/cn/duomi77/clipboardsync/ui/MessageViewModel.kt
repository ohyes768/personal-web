package cn.duomi77.clipboardsync.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import cn.duomi77.clipboardsync.BuildConfig
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.messages.InboxMessage
import cn.duomi77.clipboardsync.messages.MessagePriority
import cn.duomi77.clipboardsync.messages.MessageRetention
import cn.duomi77.clipboardsync.messages.MessageSyncEngine
import cn.duomi77.clipboardsync.messages.NoopMessageAlertDispatcher
import cn.duomi77.clipboardsync.network.ApiResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

sealed interface MessageFilter {
    data object All : MessageFilter
    data object Unread : MessageFilter
    data class Channel(val name: String) : MessageFilter
}

class MessageViewModel : ViewModel() {
    val allMessages: StateFlow<List<InboxMessage>> = Graph.messages.messages

    val unreadCount: StateFlow<Int> = allMessages
        .map { list -> list.count { it.isUnread } }
        .stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    /** Dynamic business channels derived purely from existing messages; no hardcoded alert bucket. */
    val channels: StateFlow<List<String>> = allMessages
        .map { list -> list.map { it.channel }.filter { it.isNotBlank() }.distinct() }
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val _filter = MutableStateFlow<MessageFilter>(MessageFilter.All)
    val filter: StateFlow<MessageFilter> = _filter.asStateFlow()

    val filteredMessages: StateFlow<List<InboxMessage>> = combine(allMessages, _filter) { list, active ->
        when (active) {
            MessageFilter.All -> list
            MessageFilter.Unread -> list.filter { it.isUnread }
            is MessageFilter.Channel -> list.filter { it.channel == active.name }
        }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val _refreshing = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = _refreshing.asStateFlow()

    private val _hint = MutableStateFlow<String?>(null)
    val hint: StateFlow<String?> = _hint.asStateFlow()

    fun selectFilter(filter: MessageFilter) {
        _filter.value = filter
    }

    fun markRead(id: String) {
        viewModelScope.launch(Dispatchers.IO) {
            Graph.messages.markRead(id)
            Graph.messageNotifier.cancel(id)
        }
    }

    fun markAllRead() {
        viewModelScope.launch(Dispatchers.IO) {
            Graph.messages.markAllRead()
            Graph.messageNotifier.cancelAll()
        }
    }

    fun getById(id: String): InboxMessage? =
        allMessages.value.firstOrNull { it.id == id } ?: Graph.messages.getById(id)

    fun refresh(silentIfUnconfigured: Boolean = false) {
        val settings = Graph.settings()
        if (!settings.isComplete || !settings.hasNotifyTopic) {
            if (!silentIfUnconfigured) {
                _hint.value = "请先在设置中配置服务器与消息通知主题"
            }
            return
        }
        if (_refreshing.value) return
        _refreshing.value = true
        _hint.value = null
        viewModelScope.launch {
            val outcome = withContext(Dispatchers.IO) { Graph.syncMessagesOnce(settings) }
            _refreshing.value = false
            when (outcome) {
                is MessageSyncEngine.Outcome.Synced -> {
                    DiagLog.log("msg-sync", "inserted=${outcome.inserted} purged=${outcome.purged}")
                    if (!silentIfUnconfigured && outcome.inserted == 0) {
                        _hint.value = "已是最新消息"
                    }
                }
                is MessageSyncEngine.Outcome.Failed -> {
                    DiagLog.log("msg-sync", outcome.label)
                    if (!silentIfUnconfigured) {
                        _hint.value = "刷新失败：${outcome.label}"
                    }
                }
                null -> Unit
            }
        }
    }

    fun clearHint() {
        _hint.value = null
    }

    /** Debug-only helper to exercise real SQLite persistence, channels, lock-screen redaction and deep links. */
    fun simulateDebugPush(onDone: (String) -> Unit) {
        if (!BuildConfig.DEBUG) return
        viewModelScope.launch {
            val now = System.currentTimeMillis()
            val suffix = UUID.randomUUID().toString().take(6)
            val samples = listOf(
                InboxMessage(
                    id = "sim_task_$suffix",
                    channel = "任务",
                    priority = MessagePriority.URGENT,
                    sensitive = false,
                    title = "task-web 每日体检：1 项任务超时",
                    summary = "fund-m120-push 连续 2 次超时（HTTP 504），建议检查上游接口或容器出口网络。",
                    body = "近 24 小时共执行 **14 项**定时任务，其中 **1 项异常**：\n\n" +
                        "- `fund-m120-push`：连续 2 次超时（HTTP 504）\n" +
                        "- 最近成功时间：昨天 15:02\n\n" +
                        "> 建议检查 NAS 容器出口网络或上游行情接口是否限流。",
                    source = "task-web-daily-check",
                    createdAtMillis = now,
                ),
                InboxMessage(
                    id = "sim_invest_$suffix",
                    channel = "投资",
                    priority = MessagePriority.NORMAL,
                    sensitive = false,
                    title = "今日新股申购：沪市 1 只",
                    summary = "申购代码 787xxx · 发行价 28.40 元 · 15:00 前完成申购。",
                    body = "**科创板新股**今日开放申购：\n\n" +
                        "- 申购代码：`787xxx`\n" +
                        "- 发行价：**28.40 元**（市盈率 24.6x）\n" +
                        "- 截止时间：今日 **15:00**\n\n" +
                        "[查看发行公告](https://www.sse.com.cn)",
                    source = "a-stock-push",
                    createdAtMillis = now - 60_000L,
                ),
                InboxMessage(
                    id = "sim_private_$suffix",
                    channel = "私密",
                    priority = MessagePriority.NORMAL,
                    sensitive = true,
                    title = "持仓速览 · 周度汇总",
                    summary = "本周权益变动 +1.24%，现金仓位 18%，偏离度在阈值内。",
                    body = "本周组合整体运行平稳（已启用**锁屏自动脱敏**）：\n\n" +
                        "| 类别 | 占比 |\n| --- | --- |\n| 红利 | 45% |\n| 宽基 | 37% |\n| 现金 | 18% |",
                    source = "wealth_push",
                    createdAtMillis = now - 120_000L,
                ),
                InboxMessage(
                    id = "sim_brief_$suffix",
                    channel = "简报",
                    priority = MessagePriority.SILENT,
                    sensitive = false,
                    title = "黄金走势日报 · 偏强震荡",
                    summary = "沪金 628.4（+0.6%），美元回落支撑短线，维持逢低分批观点。",
                    body = "沪金主力收报 **628.4 元/克（+0.6%）**，伦敦金企稳 2645 美元。\n\n> 短线偏强震荡，关注 620 支撑。",
                    source = "hermes-gold-price",
                    createdAtMillis = now - 180_000L,
                ),
            )
            val result = withContext(Dispatchers.IO) {
                val engine = MessageSyncEngine(
                    fetcher = { _, _ -> ApiResult.Success(cn.duomi77.clipboardsync.messages.MessagesPage(null, emptyList()), 200) },
                    repository = Graph.messages,
                    getCursor = { null },
                    setCursor = {},
                    notifier = Graph.messageNotifier,
                )
                engine.deliverLocal(samples)
            }
            onDone("已写入 ${result.inserted} 条模拟消息，触发 ${result.notified} 条系统通知（1 强提醒 / 2 普通含私密脱敏 / 1 静默）")
        }
    }

    /** Purges expired local records (>7 days) when foregrounding. */
    fun purgeExpired() {
        viewModelScope.launch(Dispatchers.IO) {
            Graph.messages.purgeOlderThan(MessageRetention.cutoffMillis(System.currentTimeMillis()))
        }
    }
}
