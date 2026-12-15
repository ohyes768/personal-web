package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.ErrorKind
import cn.duomi77.clipboardsync.network.HttpClients
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class ClipboardApiTest {
    private lateinit var server: MockWebServer
    private val token = "t".repeat(43)
    private val client: OkHttpClient = HttpClients.create()

    @Before fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After fun tearDown() = server.shutdown()

    private fun api() = ClipboardApi(client, server.url("/").toString().trimEnd('/'), token, allowCleartext = true)

    @Test fun sendPostsBearerAndParses201() {
        server.enqueue(MockResponse().setResponseCode(201).setBody(SEND_RESPONSE))
        val result = api().send("第一行\nhttps://example.com/", "req-1")
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/clipboard", request.path)
        assertEquals("Bearer $token", request.getHeader("Authorization"))
        assertEquals("application/json", request.getHeader("Content-Type")?.substringBefore(';'))
        assertEquals("""{"request_id":"req-1","text":"第一行\nhttps://example.com/"}""", request.body.readUtf8())
        val success = result as ApiResult.Success
        assertEquals(201, success.httpStatus)
        assertEquals(ID, success.data.id)
        assertNull(success.data.text)
        assertEquals("", success.data.from)
    }

    @Test fun sendTreatsDedupeHit200AsSuccess() {
        server.enqueue(MockResponse().setResponseCode(200).setBody(SEND_RESPONSE))
        assertEquals(200, (api().send("hello", "req-hello") as ApiResult.Success).httpStatus)
    }

    @Test fun latestParsesMessageAndSendsAuthorization() {
        server.enqueue(MockResponse().setResponseCode(200).setBody(LATEST_RESPONSE))
        val result = api().latest()
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/v1/clipboard/latest", request.path)
        assertEquals("Bearer $token", request.getHeader("Authorization"))
        val message = (result as ApiResult.Success).data!!
        assertEquals(ID, message.id)
        assertEquals("windows", message.from)
        assertEquals("来自电脑", message.text)
    }

    @Test fun emptyInboxIs204AndNull() {
        server.enqueue(MockResponse().setResponseCode(204))
        val success = api().latest() as ApiResult.Success
        assertEquals(204, success.httpStatus)
        assertNull(success.data)
    }

    @Test fun ackIsPostWithoutBodyAnd204IsSuccess() {
        server.enqueue(MockResponse().setResponseCode(204))
        val result = api().ack(ID)
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/clipboard/$ID/ack", request.path)
        assertEquals(0, request.body.size)
        assertEquals(204, (result as ApiResult.Success).httpStatus)
    }

    @Test fun validationErrorCarriesErrorCode() {
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"invalid_request"}"""))
        val error = (api().send("", "req-") as ApiResult.Failure).error
        assertEquals(ErrorKind.VALIDATION, error.kind)
        assertEquals("invalid_request", error.errorCode)
        assertEquals(400, error.httpStatus)
    }

    @Test fun credentialErrorsAreClassified() {
        for (code in listOf(401, 403)) {
            server.enqueue(MockResponse().setResponseCode(code).setBody("""{"error":"unauthorized"}"""))
            assertEquals(ErrorKind.CREDENTIALS, (api().latest() as ApiResult.Failure).error.kind)
        }
    }

    @Test fun rateLimitExposesRetryAfter() {
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "7").setBody("""{"error":"rate_limited"}"""))
        val error = (api().send("x", "req-x") as ApiResult.Failure).error
        assertEquals(ErrorKind.RATE_LIMITED, error.kind)
        assertEquals(7L, error.retryAfterSec)
    }

    @Test fun redirectsAreNotFollowed() {
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", server.url("/elsewhere")))
        val result = api().latest() as ApiResult.Failure
        assertEquals(302, result.error.httpStatus)
        assertEquals(ErrorKind.PROTOCOL, result.error.kind)
        assertEquals(1, server.requestCount)
    }

    @Test fun malformedBodyIsAProtocolFailure() {
        server.enqueue(MockResponse().setResponseCode(200).setBody("{not json"))
        assertEquals("malformed_response", (api().latest() as ApiResult.Failure).error.errorCode)
    }

    @Test fun serverErrorWithoutJsonStillClassifies() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("<html>bad gateway</html>"))
        val error = (api().send("x", "req-x") as ApiResult.Failure).error
        assertEquals(ErrorKind.SERVER, error.kind)
        assertNull(error.errorCode)
    }

    @Test fun healthProbesWithoutAuthorization() {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"status":"ok"}"""))
        val result = api().health()
        val request = server.takeRequest()
        assertEquals("/health", request.path)
        assertNull(request.getHeader("Authorization"))
        assertEquals(true, (result as ApiResult.Success).data)
    }

    @Test fun unreachableServerIsNetworkFailure() {
        val dead = MockWebServer().also { it.start() }.apply { shutdown() }
        val result = ClipboardApi(client, dead.url("/").toString().trimEnd('/'), token, allowCleartext = true).latest()
        assertTrue(result is ApiResult.NetworkFailure)
    }

    @Test fun refusesCleartextAndEmbeddedCredentials() {
        assertTrue(runCatching { ClipboardApi(client, "http://10.0.0.5:8080", token) }.exceptionOrNull() is IllegalArgumentException)
        assertTrue(runCatching { ClipboardApi(client, "https://user:pw@example.test", token) }.isFailure)
        assertTrue(runCatching { ClipboardApi(client, "example.test", token) }.isFailure)
        assertTrue(runCatching { ClipboardApi(client, "https://example.test", " ") }.isFailure)
    }

    companion object {
        const val ID = "0123456789abcdef0123456789abcdef"
        const val SEND_RESPONSE =
            """{"id":"$ID","created_at":"2026-12-15T02:00:00Z","expires_at":"2026-12-15T02:05:00Z"}"""
        const val LATEST_RESPONSE =
            """{"id":"$ID","from":"windows","text":"来自电脑","created_at":"2026-12-15T02:00:00Z","expires_at":"2026-12-15T02:05:00Z"}"""
    }
}
