package cn.duomi77.clipboardsync.network

import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/** One `GET {ntfy}/{topic}/json` subscription. Blocks the calling thread until the stream ends. */
interface NtfyStream {
    /** Reads events until the server closes, an error occurs, or [cancel] is called. */
    fun open(onEvent: (NtfyEvent) -> Unit): StreamOutcome

    fun cancel()
}

class OkHttpNtfyStream(
    private val client: OkHttpClient,
    baseUrl: String,
    topics: List<String>,
    private val token: String,
) : NtfyStream {
    constructor(
        client: OkHttpClient,
        baseUrl: String,
        topic: String,
        token: String,
    ) : this(client, baseUrl, listOf(topic), token)

    private val streamUrl = buildStreamUrl(baseUrl, topics)
    @Volatile private var cancelled = false
    @Volatile private var call: Call? = null

    override fun open(onEvent: (NtfyEvent) -> Unit): StreamOutcome {
        val request = Request.Builder()
            .url(streamUrl)
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/x-ndjson")
            .get()
            .build()
        val c = client.newCall(request)
        call = c
        try {
            if (cancelled) return StreamOutcome.Closed
            c.execute().use { response ->
                if (!response.isSuccessful) return StreamOutcome.HttpError(response.code)
                val source = response.body?.source() ?: return StreamOutcome.Closed
                while (true) {
                    val line = source.readUtf8Line() ?: break
                    NtfyEvents.parse(line)?.let(onEvent)
                }
                return StreamOutcome.Closed
            }
        } catch (e: SSLException) {
            return StreamOutcome.TlsError
        } catch (e: IOException) {
            return StreamOutcome.Closed
        } finally {
            call = null
        }
    }

    override fun cancel() {
        cancelled = true
        call?.cancel()
    }

    companion object {
        fun buildStreamUrl(baseUrl: String, topics: List<String>): String {
            val base = baseUrl.trim().trimEnd('/')
            val joined = topics.map { it.trim() }.filter { it.isNotEmpty() }.distinct().joinToString(",")
            require(joined.isNotEmpty()) { "at least one ntfy topic is required" }
            return "$base/$joined/json"
        }

        /** Stream client: no read timeout (the watchdog lives in the loop), no redirects. */
        fun client(from: OkHttpClient): OkHttpClient = from.newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .build()
    }
}
