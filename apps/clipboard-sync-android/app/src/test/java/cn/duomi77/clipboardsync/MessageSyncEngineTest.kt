package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.messages.InMemoryMessageRepository
import cn.duomi77.clipboardsync.messages.InboxMessage
import cn.duomi77.clipboardsync.messages.MessageAlertDispatcher
import cn.duomi77.clipboardsync.messages.MessageFetcher
import cn.duomi77.clipboardsync.messages.MessagePriority
import cn.duomi77.clipboardsync.messages.MessageRetention
import cn.duomi77.clipboardsync.messages.MessageSyncEngine
import cn.duomi77.clipboardsync.messages.MessagesPage
import cn.duomi77.clipboardsync.messages.NotificationDispatch
import cn.duomi77.clipboardsync.network.ApiResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageSyncEngineTest {
    private class RecordingDispatcher : MessageAlertDispatcher {
        val batches = mutableListOf<List<NotificationDispatch>>()
        override fun notifyBatch(dispatches: List<NotificationDispatch>) {
            batches += dispatches
        }
        override fun cancel(messageId: String) = Unit
        override fun cancelAll() = Unit
    }

    private fun msg(
        id: String,
        priority: MessagePriority,
        createdAt: Long,
        channel: String = "投资",
    ) = InboxMessage(
        id = id,
        channel = channel,
        priority = priority,
        sensitive = false,
        title = "Title $id",
        summary = "Summary $id",
        body = "Body $id",
        source = "task-web",
        createdAtMillis = createdAt,
    )

    @Test fun prunesExpiredDeduplicatesAndAppliesAntiBurstPlan() {
        val now = 1_767_000_000_000L
        val eightDaysAgo = now - MessageRetention.RETENTION_MS - 86_400_000L
        val repo = InMemoryMessageRepository(listOf(msg("old_local", MessagePriority.NORMAL, eightDaysAgo)))
        var cursor: String? = "c0"
        val dispatcher = RecordingDispatcher()

        val serverItems = listOf(
            msg("expired_remote", MessagePriority.URGENT, eightDaysAgo),
            msg("normal_older", MessagePriority.NORMAL, now - 60_000L),
            msg("normal_newer", MessagePriority.NORMAL, now - 10_000L),
            msg("urgent_item", MessagePriority.URGENT, now - 30_000L, channel = "任务"),
            msg("silent_item", MessagePriority.SILENT, now - 5_000L, channel = "简报"),
        )
        val fetcher = MessageFetcher { _, _ ->
            ApiResult.Success(MessagesPage(cursor = "c1", messages = serverItems), 200)
        }
        val engine = MessageSyncEngine(
            fetcher = fetcher,
            repository = repo,
            getCursor = { cursor },
            setCursor = { cursor = it },
            notifier = dispatcher,
            now = { now },
        )

        val first = engine.syncOnce()
        assertEquals(MessageSyncEngine.Outcome.Synced(inserted = 4, notified = 3, purged = 1), first)
        assertEquals("c1", cursor)
        assertEquals(4, repo.messages.value.size)
        assertTrue(repo.getById("old_local") == null)
        assertTrue(repo.getById("expired_remote") == null)

        // Check anti-burst plan: SILENT excluded; URGENT loud; only newest NORMAL loud.
        assertEquals(1, dispatcher.batches.size)
        val plan = dispatcher.batches.single().associateBy { it.message.id }
        assertFalse(plan.containsKey("silent_item"))
        assertEquals(false, plan["urgent_item"]?.silentAlert)
        assertEquals(true, plan["normal_older"]?.silentAlert)
        assertEquals(false, plan["normal_newer"]?.silentAlert)

        // Replay of the exact same server items must insert 0 and dispatch nothing.
        val second = engine.syncOnce()
        assertEquals(MessageSyncEngine.Outcome.Synced(inserted = 0, notified = 0, purged = 0), second)
        assertEquals(1, dispatcher.batches.size)
    }

    @Test fun paginatesWhenHasMoreAndConsolidatesAntiBurstAcrossPages() {
        val now = 1_767_000_000_000L
        val repo = InMemoryMessageRepository()
        var cursor: String? = null
        val dispatcher = RecordingDispatcher()
        val seenSince = mutableListOf<String?>()

        val fetcher = MessageFetcher { since, _ ->
            seenSince += since
            when (since) {
                null -> ApiResult.Success(
                    MessagesPage(
                        cursor = "inst:1",
                        hasMore = true,
                        messages = listOf(msg("p1_normal", MessagePriority.NORMAL, now - 120_000L)),
                    ),
                    200,
                )
                "inst:1" -> ApiResult.Success(
                    MessagesPage(
                        cursor = "inst:2",
                        hasMore = false,
                        messages = listOf(msg("p2_normal", MessagePriority.NORMAL, now - 10_000L)),
                    ),
                    200,
                )
                else -> ApiResult.Success(MessagesPage(cursor = since, hasMore = false, messages = emptyList()), 200)
            }
        }
        val engine = MessageSyncEngine(
            fetcher = fetcher,
            repository = repo,
            getCursor = { cursor },
            setCursor = { cursor = it },
            notifier = dispatcher,
            now = { now },
        )

        val outcome = engine.syncOnce(limit = 1)
        assertEquals(MessageSyncEngine.Outcome.Synced(inserted = 2, notified = 2, purged = 0), outcome)
        assertEquals(listOf(null, "inst:1"), seenSince)
        assertEquals("inst:2", cursor)
        assertEquals(1, dispatcher.batches.size)
        val plan = dispatcher.batches.single().associateBy { it.message.id }
        assertEquals(true, plan["p1_normal"]?.silentAlert)
        assertEquals(false, plan["p2_normal"]?.silentAlert)
    }
}
