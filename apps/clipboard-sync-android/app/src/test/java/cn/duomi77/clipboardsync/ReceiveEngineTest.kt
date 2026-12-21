package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.clipboard.ClipboardReaderWriter
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.sync.RecentSync
import cn.duomi77.clipboardsync.sync.RecentSyncRecord
import cn.duomi77.clipboardsync.sync.RecentSyncRecorder
import cn.duomi77.clipboardsync.sync.RecentSyncStore
import cn.duomi77.clipboardsync.sync.SyncStatus
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class ReceiveEngineTest {
    private lateinit var server: MockWebServer
    private val written = mutableListOf<String>()
    private val requests = mutableListOf<String>()
    private var lastWrittenId: String? = null
    private var inbox: String? = null
    private var ackStatus = 204

    private val fakeClipboard = object : ClipboardReaderWriter {
        override fun readText(): String? = null
        override fun writeText(text: String) { written += text }
    }

    @Before fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}"
                return when (request.path) {
                    "/api/v1/clipboard/latest" ->
                        inbox?.let { MockResponse().setResponseCode(200).setBody(it) } ?: MockResponse().setResponseCode(204)
                    "/api/v1/clipboard/$ID/ack" -> MockResponse().setResponseCode(ackStatus)
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
    }

    @After fun tearDown() = server.shutdown()

    private val recentStore = object : RecentSyncStore {
        var saved: List<RecentSyncRecord> = emptyList()
        override fun load() = saved
        override fun save(records: List<RecentSyncRecord>) { saved = records }
    }
    private val recent = RecentSync(recentStore, now = { 0L })
    private val calls = mutableListOf<String>()
    private val recorder = object : RecentSyncRecorder {
        override fun receivePending(messageId: String) { calls += "pending $messageId"; recent.receivePending(messageId) }
        override fun receiveWritten(messageId: String, text: String, acked: Boolean) {
            calls += "written $messageId $acked"; recent.receiveWritten(messageId, text, acked)
        }
        override fun receiveAcked(messageId: String) { calls += "acked $messageId"; recent.receiveAcked(messageId) }
        override fun sendUploaded(serverId: String, text: String) { calls += "uploaded" }
        override fun sendFailed(requestId: String, reason: String) { calls += "sendFailed" }
    }

    private fun engine(now: String = "2026-12-15T02:01:00Z") = ReceiveEngine(
        api = ClipboardApi(HttpClients.create(), server.url("/").toString().trimEnd('/'), "t".repeat(43), allowCleartext = true),
        clipboard = fakeClipboard,
        lastWrittenId = { lastWrittenId },
        rememberWrittenId = { lastWrittenId = it },
        now = { Instant.parse(now) },
        recorder = recorder,
    )

    @Test fun simultaneousReceiversWriteOnceEvenWhenAckFails() {
        inbox = latest()
        ackStatus = 503
        val pool = Executors.newFixedThreadPool(2)
        val ready = CountDownLatch(2)
        try {
            val results = List(2) {
                val receiver = engine()
                pool.submit<ReceiveEngine.Outcome> {
                    receiver.receiveOnce {
                        ready.countDown()
                        ready.await(500, TimeUnit.MILLISECONDS)
                        true
                    }
                }
            }.map { it.get(5, TimeUnit.SECONDS) }
            assertEquals(1, results.count { it is ReceiveEngine.Outcome.Written })
            assertEquals(1, results.count { it is ReceiveEngine.Outcome.AlreadyWritten })
            assertEquals(1, written.size)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun lockedReceiveRecordsPendingOnly() {
        inbox = latest()
        assertEquals(ReceiveEngine.Outcome.Deferred(ID), engine().receiveOnce { false })
        assertEquals(listOf("pending $ID"), calls)
        assertEquals(emptyList<String>(), written)
        assertEquals(0, requests.count { it.endsWith("/ack") })
        val row = recent.records.value.single()
        assertEquals(SyncStatus.PENDING_UNLOCK, row.status)
        assertNull(recent.preview("in:$ID"))
    }

    @Test fun deferredThenUnlockedUpdatesSameRowWithPreview() {
        inbox = latest()
        engine().receiveOnce { false }
        val outcome = engine().receiveOnce { true } as ReceiveEngine.Outcome.Written
        assertTrue(outcome.acked)
        val row = recent.records.value.single()
        assertEquals(SyncStatus.WRITTEN, row.status)
        assertTrue(row.hasPreview)
        assertEquals("来自电脑", recent.preview("in:$ID"))
        assertEquals(listOf("pending $ID", "written $ID true"), calls)
    }

    @Test fun failedAckRecordsUnackedThenReAckCompletesSameRow() {
        inbox = latest()
        ackStatus = 500
        engine().receiveOnce()
        assertEquals(SyncStatus.WRITTEN_UNACKED, recent.records.value.single().status)
        ackStatus = 204
        engine().receiveOnce()
        assertEquals(SyncStatus.WRITTEN, recent.records.value.single().status)
        assertEquals(listOf("written $ID false", "acked $ID"), calls)
    }

    @Test fun alreadyWrittenWithFailedAckRecordsNothing() {
        inbox = latest()
        lastWrittenId = ID
        ackStatus = 500
        assertEquals(ReceiveEngine.Outcome.AlreadyWritten(ID, acked = false), engine().receiveOnce())
        assertEquals(emptyList<String>(), calls)
    }

    @Test fun emptyFailedAndRejectedRecordNothing() {
        assertEquals(ReceiveEngine.Outcome.Empty, engine().receiveOnce())
        inbox = latest(from = "phone")
        assertTrue(engine().receiveOnce() is ReceiveEngine.Outcome.Rejected)
        inbox = latest()
        assertTrue(engine(now = "2026-12-15T02:05:00Z").receiveOnce() is ReceiveEngine.Outcome.Rejected)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(500)
        }
        assertTrue(engine().receiveOnce() is ReceiveEngine.Outcome.Failed)
        assertEquals(emptyList<String>(), calls)
        assertTrue(recent.records.value.isEmpty())
    }

    @Test fun emptyInboxDoesNothing() {
        assertEquals(ReceiveEngine.Outcome.Empty, engine().receiveOnce())
        assertEquals(listOf("GET /api/v1/clipboard/latest"), requests)
    }

    @Test fun writesThenAcksInOrder() {
        inbox = latest()
        val outcome = engine().receiveOnce()
        assertEquals(listOf("来自电脑"), written)
        outcome as ReceiveEngine.Outcome.Written
        assertEquals(ID, outcome.id)
        assertEquals(12, outcome.bytes)
        assertEquals(true, outcome.acked)
        assertEquals(ID, lastWrittenId)
        assertEquals(listOf("GET /api/v1/clipboard/latest", "POST /api/v1/clipboard/$ID/ack"), requests)
    }

    @Test fun sameIdIsReAckedButNotRewritten() {
        inbox = latest()
        lastWrittenId = ID
        assertEquals(ReceiveEngine.Outcome.AlreadyWritten(ID, acked = true), engine().receiveOnce())
        assertEquals(emptyList<String>(), written)
        assertEquals(1, requests.count { it.endsWith("/ack") })
    }

    @Test fun failedAckIsReportedAndRememberedForReAck() {
        inbox = latest()
        ackStatus = 500
        val first = engine().receiveOnce() as ReceiveEngine.Outcome.Written
        assertEquals(false, first.acked)
        assertEquals(ID, lastWrittenId)
        ackStatus = 204
        assertEquals(ReceiveEngine.Outcome.AlreadyWritten(ID, acked = true), engine().receiveOnce())
        assertEquals(1, written.size)
    }

    @Test fun rejectsWrongSourceBadIdExpiredAndInvalidPayload() {
        inbox = latest(from = "phone")
        assertEquals(ReceiveEngine.Outcome.Rejected("来源异常: phone"), engine().receiveOnce())
        inbox = latest(id = "not-an-id")
        assertEquals(ReceiveEngine.Outcome.Rejected("消息 id 格式非法"), engine().receiveOnce())
        inbox = latest()
        assertEquals(ReceiveEngine.Outcome.Rejected("消息已过期"), engine(now = "2026-12-15T02:05:00Z").receiveOnce())
        inbox = latest(text = "")
        assertEquals(ReceiveEngine.Outcome.Rejected("内容为空"), engine().receiveOnce())
        inbox = latest(text = "a\u0000b")
        assertTrue(engine().receiveOnce() is ReceiveEngine.Outcome.Rejected)
        inbox = latest(expires = "not-a-time")
        assertEquals(ReceiveEngine.Outcome.Rejected("过期时间格式非法"), engine().receiveOnce())
        assertEquals(emptyList<String>(), written)
        assertNull(lastWrittenId)
        assertEquals(0, requests.count { it.endsWith("/ack") })
    }

    @Test fun serverFailureIsReportedWithoutWriting() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(401).setBody("""{"error":"unauthorized"}""")
        }
        assertEquals(ReceiveEngine.Outcome.Failed("凭据错误 HTTP 401"), engine().receiveOnce())
        assertEquals(emptyList<String>(), written)
    }

    companion object {
        const val ID = "0123456789abcdef0123456789abcdef"
        fun latest(
            from: String = "windows",
            text: String? = "来自电脑",
            id: String = ID,
            expires: String = "2026-12-15T02:05:00Z",
        ): String {
            val textField = text?.let { "\"text\":\"$text\"," }.orEmpty()
            return """{"id":"$id","from":"$from",${textField}"created_at":"2026-12-15T02:00:00Z","expires_at":"$expires"}"""
        }
    }
}
