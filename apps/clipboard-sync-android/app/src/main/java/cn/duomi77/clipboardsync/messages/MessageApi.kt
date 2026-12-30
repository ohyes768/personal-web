package cn.duomi77.clipboardsync.messages

import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ErrorResponse
import cn.duomi77.clipboardsync.network.ServerException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException

fun interface MessageFetcher {
    fun fetchMessages(since: String?, limit: Int): ApiResult<MessagesPage>

    companion object {
        const val DEFAULT_LIMIT = 50
    }
}

/**
 * Thin synchronous client for `GET /api/v1/messages?since=<cursor>&limit=50`.
 * Follows the same security invariants as ClipboardApi: https in release, no redirects, no secret logs.
 */
class MessageApi(
    private val http: OkHttpClient,
    baseUrl: String,
    private val token: String,
    private val allowCleartext: Boolean = false,
    private val now: () -> Long = System::currentTimeMillis,
) : MessageFetcher {
    private val base = baseUrl.trim().trimEnd('/')
    private val json = Json { ignoreUnknownKeys = true }

    init {
        val scheme = SCHEME.find(base)?.groupValues?.get(1)?.lowercase()
        require(base.isNotEmpty() && scheme != null) { "server url is empty or has no scheme" }
        require(scheme == "https" || (scheme == "http" && allowCleartext)) { "server url must use https" }
        require(!base.contains('@')) { "server url must not embed credentials" }
        require(token.isNotBlank()) { "token is blank" }
    }

    fun fetchMessages(since: String?): ApiResult<MessagesPage> =
        fetchMessages(since, MessageFetcher.DEFAULT_LIMIT)

    override fun fetchMessages(since: String?, limit: Int): ApiResult<MessagesPage> {
        val urlBuilder = "$base$PATH_MESSAGES".toHttpUrlOrNull()?.newBuilder()
            ?: return ApiResult.Failure(ServerException(0, "invalid_url", null))
        if (!since.isNullOrBlank()) {
            urlBuilder.addQueryParameter("since", since.trim())
        }
        urlBuilder.addQueryParameter("limit", limit.coerceIn(1, 200).toString())

        val request = Request.Builder()
            .url(urlBuilder.build())
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/json")
            .get()
            .build()

        val response: Response = try {
            http.newCall(request).execute()
        } catch (e: IOException) {
            return ApiResult.NetworkFailure(e)
        }
        response.use { r ->
            val text = r.body?.string().orEmpty()
            if (r.code == 204) {
                return ApiResult.Success(MessagesPage(cursor = since, messages = emptyList()), r.code)
            }
            if (r.code != 200) {
                return ApiResult.Failure(ServerException(r.code, parseErrorCode(text), retryAfter(r)))
            }
            val dto = try {
                json.decodeFromString(MessagesPageDto.serializer(), text)
            } catch (e: SerializationException) {
                return ApiResult.Failure(ServerException(r.code, "malformed_response", null))
            } catch (e: IllegalArgumentException) {
                return ApiResult.Failure(ServerException(r.code, "malformed_response", null))
            }
            val fallbackNow = now()
            val mapped = dto.messages.mapNotNull { item -> mapItem(item, fallbackNow) }
            val nextCursor = dto.cursor?.trim()?.takeIf { it.isNotEmpty() } ?: since
            return ApiResult.Success(
                MessagesPage(cursor = nextCursor, messages = mapped, hasMore = dto.hasMore),
                r.code,
            )
        }
    }

    private fun mapItem(item: MessageItemDto, fallbackNow: Long): InboxMessage? {
        val id = item.id.trim()
        if (id.isEmpty()) return null
        val channel = item.channel.trim().ifEmpty { MessageRetention.DEFAULT_CHANNEL }
        val body = MessageSummary.truncateBodyUtf8(item.body.trim())
        val title = item.title.trim().ifEmpty { MessageSummary.fromBody(body, 28).ifEmpty { channel } }
        val summary = MessageSummary.resolve(item.summary, body)
        val createdAt = MessageFormatting.parseTimestamp(item.createdAt, fallbackNow)
        return InboxMessage(
            id = id,
            channel = channel,
            priority = MessagePriority.fromWire(item.priority),
            sensitive = item.sensitive,
            title = title,
            summary = summary,
            body = body,
            source = item.source.trim(),
            createdAtMillis = createdAt,
            readAtMillis = null,
        )
    }

    private fun parseErrorCode(body: String): String? =
        try {
            json.decodeFromString(ErrorResponse.serializer(), body).error.takeIf { it.isNotBlank() }
        } catch (_: SerializationException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        }

    private fun retryAfter(r: Response): Long? = r.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it >= 0 }

    companion object {
        const val PATH_MESSAGES = "/api/v1/messages"
        private val SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*)://")
    }
}
