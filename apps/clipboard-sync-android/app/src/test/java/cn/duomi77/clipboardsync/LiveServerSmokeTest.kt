package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.clipboard.ClipboardReaderWriter
import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID

/**
 * End-to-end check against a real NAS Go service. Skipped unless these are set:
 *   CLIPBOARD_SYNC_URL (http://127.0.0.1:8080), CLIPBOARD_SYNC_PHONE_TOKEN, CLIPBOARD_SYNC_WINDOWS_TOKEN
 */
class LiveServerSmokeTest {
    private val url = System.getenv("CLIPBOARD_SYNC_URL").orEmpty()
    private val phoneToken = System.getenv("CLIPBOARD_SYNC_PHONE_TOKEN").orEmpty()
    private val windowsToken = System.getenv("CLIPBOARD_SYNC_WINDOWS_TOKEN").orEmpty()

    private val written = mutableListOf<String>()
    private val clipboard = object : ClipboardReaderWriter {
        override fun readText(): String? = null
        override fun writeText(text: String) { written += text }
    }

    @Test fun phoneSendsAndWindowsReceivesThenAcks() {
        assumeTrue(url.isNotEmpty() && phoneToken.length >= 43 && windowsToken.length >= 43)
        val phone = ClipboardApi(HttpClients.create(), url, phoneToken, allowCleartext = true)
        val windows = ClipboardApi(HttpClients.create(), url, windowsToken, allowCleartext = true)
        val marker = "live-" + UUID.randomUUID()
        val requestId = "live-" + UUID.randomUUID().toString().take(8)

        val send = phone.send(marker, requestId) as ApiResult.Success
        assertEquals(201, send.httpStatus)
        assertTrue(send.data.id.matches(Regex("[0-9a-f]{32}")))
        assertEquals(marker, (windows.latest() as ApiResult.Success).data!!.text)
        assertEquals(200, (phone.send(marker, requestId) as ApiResult.Success).httpStatus)
        assertEquals(204, (windows.ack(send.data.id) as ApiResult.Success).httpStatus)
        assertEquals(204, (windows.latest() as ApiResult.Success).httpStatus)
    }

    @Test fun windowsSendsAndPhoneEngineWritesAndAcks() {
        assumeTrue(url.isNotEmpty() && phoneToken.length >= 43 && windowsToken.length >= 43)
        val phone = ClipboardApi(HttpClients.create(), url, phoneToken, allowCleartext = true)
        val windows = ClipboardApi(HttpClients.create(), url, windowsToken, allowCleartext = true)
        val marker = "pc-" + UUID.randomUUID()
        assertEquals(201, (windows.send(marker, "live-pc-" + marker.takeLast(8)) as ApiResult.Success).httpStatus)

        var lastId: String? = null
        val engine = ReceiveEngine(phone, clipboard, { lastId }, { lastId = it })
        val outcome = engine.receiveOnce() as ReceiveEngine.Outcome.Written
        assertEquals(listOf(marker), written)
        assertTrue(outcome.acked)
        assertEquals(ReceiveEngine.Outcome.Empty, engine.receiveOnce())
    }
}
