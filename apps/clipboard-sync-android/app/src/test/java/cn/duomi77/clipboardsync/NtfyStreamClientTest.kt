package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.network.OkHttpNtfyStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class NtfyStreamClientTest {
    /** A long-lived stream must not inherit the API client's 15 s read / 30 s call timeout: ntfy keeps idle at 45 s. */
    @Test fun streamClientHasNoReadOrCallTimeout() {
        val client = OkHttpNtfyStream.client(HttpClients.create())
        assertEquals(0, client.readTimeoutMillis)
        assertEquals(0, client.callTimeoutMillis)
        assertFalse(client.retryOnConnectionFailure)
        assertFalse(client.followRedirects)
        assertEquals(10_000, client.connectTimeoutMillis)
    }

    @Test fun buildsCommaJoinedMultiTopicUrl() {
        assertEquals(
            "https://ntfy.example.com/clip-topic,notify-topic/json",
            OkHttpNtfyStream.buildStreamUrl(
                "https://ntfy.example.com/",
                listOf(" clip-topic ", "notify-topic", "", "clip-topic"),
            ),
        )
        assertEquals(
            "https://ntfy.example.com/only-notify/json",
            OkHttpNtfyStream.buildStreamUrl("https://ntfy.example.com", listOf("", "only-notify")),
        )
    }
}
