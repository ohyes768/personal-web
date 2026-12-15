package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.clipboard.ClipboardReaderWriter
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ReceiveEngineLockTest {
    private lateinit var server: MockWebServer
    private val written = mutableListOf<String>()
    private val requests = mutableListOf<String>()
    private var acked = false

    @Before fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}"
                return when {
                    request.path!!.endsWith("/ack") -> { acked = true; MockResponse().setResponseCode(204) }
                    acked -> MockResponse().setResponseCode(204)
                    else -> MockResponse().setResponseCode(200).setBody(
                        """{"id":"0123456789abcdef0123456789abcdef","from":"windows","text":"hello","created_at":"2026-12-15T00:00:00Z","expires_at":"${java.time.Instant.now().plusSeconds(300)}"}""",
                    )
                }
            }
        }
        server.start()
    }

    @After fun tearDown() = server.shutdown()

    @Test fun defersWhenWriteNotAllowedThenWritesAfterUnlock() {
        val clipboard = object : ClipboardReaderWriter {
            override fun readText(): String? = null
            override fun writeText(text: String) { written += text }
        }
        val engine = ReceiveEngine(ClipboardApi(HttpClients.create(), server.url("/").toString(), "t", allowCleartext = true), clipboard, { null }, {})

        assertEquals(ReceiveEngine.Outcome.Deferred(ID), engine.receiveOnce { false })
        assertTrue(written.isEmpty())
        assertEquals(listOf("GET /api/v1/clipboard/latest"), requests)

        val second = engine.receiveOnce { true }
        assertTrue(second is ReceiveEngine.Outcome.Written && second.acked)
        assertEquals(listOf("hello"), written)
    }

    private companion object {
        const val ID = "0123456789abcdef0123456789abcdef"
    }
}
