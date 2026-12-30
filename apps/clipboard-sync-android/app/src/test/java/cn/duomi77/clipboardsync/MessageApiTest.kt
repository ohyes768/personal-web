package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.messages.MessageApi
import cn.duomi77.clipboardsync.messages.MessagePriority
import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.HttpClients
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class MessageApiTest {
    private lateinit var server: MockWebServer

    @Before fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After fun tearDown() {
        server.shutdown()
    }

    @Test fun fetchesIncrementalMessagesAndDerivesFallbackSummary() {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """
                {
                  "cursor": "cur_2",
                  "messages": [
                    {
                      "id": "m1",
                      "channel": "投资",
                      "priority": "urgent",
                      "sensitive": true,
                      "title": "新股提醒",
                      "body": "**科创板**代码 `787xxx`，详见 [公告](https://example.com)",
                      "source": "a-stock-push",
                      "created_at": "2026-12-30T01:00:00Z"
                    },
                    {
                      "id": "m2",
                      "channel": "",
                      "priority": "unknown_level",
                      "title": "默认分类消息",
                      "summary": "显式摘要",
                      "body": "正文内容",
                      "created_at": "2026-12-30T01:05:00Z"
                    }
                  ]
                }
                """.trimIndent(),
            ),
        )

        val api = MessageApi(HttpClients.create(), server.url("/").toString(), "secret-token", allowCleartext = true)
        val result = api.fetchMessages(since = "cur_1", limit = 20)

        val req = server.takeRequest()
        assertEquals("GET", req.method)
        assertEquals("/api/v1/messages?since=cur_1&limit=20", req.path)
        assertEquals("Bearer secret-token", req.getHeader("Authorization"))

        assertTrue(result is ApiResult.Success)
        val page = (result as ApiResult.Success).data
        assertEquals("cur_2", page.cursor)
        assertEquals(2, page.messages.size)

        val m1 = page.messages[0]
        assertEquals("投资", m1.channel)
        assertEquals(MessagePriority.URGENT, m1.priority)
        assertTrue(m1.sensitive)
        assertEquals("科创板代码 787xxx，详见 公告", m1.summary)
        assertEquals("a-stock-push", m1.source)

        val m2 = page.messages[1]
        assertEquals("消息", m2.channel)
        assertEquals(MessagePriority.NORMAL, m2.priority)
        assertFalse(m2.sensitive)
        assertEquals("显式摘要", m2.summary)
    }

    @Test fun handles204AndMalformedJson() {
        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(MockResponse().setResponseCode(200).setBody("not-json"))

        val api = MessageApi(HttpClients.create(), server.url("/").toString(), "tok", allowCleartext = true)
        val empty = api.fetchMessages(since = "keep_me")
        assertTrue(empty is ApiResult.Success)
        assertEquals("keep_me", (empty as ApiResult.Success).data.cursor)
        assertTrue(empty.data.messages.isEmpty())

        val bad = api.fetchMessages(since = null)
        assertTrue(bad is ApiResult.Failure)
        assertEquals("malformed_response", (bad as ApiResult.Failure).error.errorCode)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsCleartextInReleaseMode() {
        MessageApi(HttpClients.create(), "http://127.0.0.1:8080", "tok", allowCleartext = false)
    }
}
