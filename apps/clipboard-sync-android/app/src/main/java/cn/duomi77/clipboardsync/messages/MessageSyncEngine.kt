package cn.duomi77.clipboardsync.messages

import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.network.ApiResult

/**
 * Pulls incremental messages from NAS, prunes items older than 7 days, persists unseen items,
 * updates the cursor, and dispatches local notifications with anti-burst rules.
 */
class MessageSyncEngine(
    private val fetcher: MessageFetcher,
    private val repository: MessageRepository,
    private val getCursor: () -> String?,
    private val setCursor: (String?) -> Unit,
    private val notifier: MessageAlertDispatcher,
    private val now: () -> Long = System::currentTimeMillis,
) {
    sealed interface Outcome {
        data class Synced(val inserted: Int, val notified: Int, val purged: Int) : Outcome
        data class Failed(val label: String) : Outcome
    }

    fun syncOnce(limit: Int = MessageFetcher.DEFAULT_LIMIT): Outcome {
        val currentNow = now()
        val cutoff = MessageRetention.cutoffMillis(currentNow)
        val purged = repository.purgeOlderThan(cutoff)
        val allInserted = mutableListOf<InboxMessage>()

        var cursor = getCursor()
        for (pageIndex in 0 until MAX_PAGES_PER_SYNC) {
            when (val result = fetcher.fetchMessages(cursor, limit)) {
                is ApiResult.Success -> {
                    val fresh = result.data.messages.filter { it.createdAtMillis >= cutoff }
                    val inserted = repository.insertNew(fresh)
                    allInserted += inserted
                    val nextCursor = result.data.cursor?.trim()?.takeIf { it.isNotEmpty() }
                    val cursorAdvanced = nextCursor != null && nextCursor != cursor
                    if (nextCursor != null) {
                        cursor = nextCursor
                        setCursor(nextCursor)
                    }
                    if (!result.data.hasMore || !cursorAdvanced || result.data.messages.isEmpty()) {
                        break
                    }
                }
                is ApiResult.Failure -> {
                    if (allInserted.isNotEmpty()) {
                        dispatchBatch(allInserted)
                        return Outcome.Synced(inserted = allInserted.size, notified = buildNotificationPlan(allInserted).size, purged = purged)
                    }
                    return Outcome.Failed(result.error.label)
                }
                is ApiResult.NetworkFailure -> {
                    if (allInserted.isNotEmpty()) {
                        dispatchBatch(allInserted)
                        return Outcome.Synced(inserted = allInserted.size, notified = buildNotificationPlan(allInserted).size, purged = purged)
                    }
                    return Outcome.Failed("网络错误")
                }
            }
        }
        val plan = dispatchBatch(allInserted)
        return Outcome.Synced(inserted = allInserted.size, notified = plan.size, purged = purged)
    }

    private fun dispatchBatch(inserted: List<InboxMessage>): List<NotificationDispatch> {
        val plan = buildNotificationPlan(inserted)
        if (plan.isNotEmpty()) {
            notifier.notifyBatch(plan)
        }
        return plan
    }

    /** Inserts locally generated items (e.g. debug simulation) through the exact same dedupe & alert pipeline. */
    fun deliverLocal(items: List<InboxMessage>): Outcome.Synced {
        val currentNow = now()
        val cutoff = MessageRetention.cutoffMillis(currentNow)
        val purged = repository.purgeOlderThan(cutoff)
        val inserted = repository.insertNew(items.filter { it.createdAtMillis >= cutoff })
        val plan = buildNotificationPlan(inserted)
        if (plan.isNotEmpty()) {
            notifier.notifyBatch(plan)
        }
        DiagLog.log("msg-sim", "inserted=${inserted.size} notified=${plan.size}")
        return Outcome.Synced(inserted = inserted.size, notified = plan.size, purged = purged)
    }

    companion object {
        private const val MAX_PAGES_PER_SYNC = 5

        /**
         * Anti-burst notification policy:
         * - SILENT messages never post system notifications.
         * - All URGENT messages alert normally.
         * - When multiple NORMAL messages arrive in one batch, only the newest one vibrates/alerts;
         *   older NORMAL messages in the same batch are posted silently so reconnect/unlock never buzzes repeatedly.
         */
        fun buildNotificationPlan(inserted: List<InboxMessage>): List<NotificationDispatch> {
            val alertable = inserted
                .filter { it.priority != MessagePriority.SILENT && it.isUnread }
                .sortedBy { it.createdAtMillis }
            if (alertable.isEmpty()) return emptyList()

            val newestNormalId = alertable
                .filter { it.priority == MessagePriority.NORMAL }
                .maxByOrNull { it.createdAtMillis }
                ?.id

            return alertable.map { msg ->
                val silentAlert = msg.priority == MessagePriority.NORMAL && msg.id != newestNormalId
                NotificationDispatch(message = msg, silentAlert = silentAlert)
            }
        }
    }
}

data class NotificationDispatch(
    val message: InboxMessage,
    val silentAlert: Boolean = false,
)

interface MessageAlertDispatcher {
    fun notifyBatch(dispatches: List<NotificationDispatch>)
    fun cancel(messageId: String)
    fun cancelAll()
}

object NoopMessageAlertDispatcher : MessageAlertDispatcher {
    override fun notifyBatch(dispatches: List<NotificationDispatch>) = Unit
    override fun cancel(messageId: String) = Unit
    override fun cancelAll() = Unit
}
