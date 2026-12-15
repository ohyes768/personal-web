package cn.duomi77.clipboardsync.network

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.UUID

/**
 * Thin synchronous client for the NAS clipboard-sync service. Callers run it on Dispatchers.IO.
 * Results are sealed values rather than exceptions so Compose never sees a thrown IOException.
 */
interface ClipboardSender {
    fun send(text: String, requestId: String): ApiResult<MessageResponse>
}

class ClipboardApi(
    private val http: OkHttpClient,
    baseUrl: String,
    private val token: String,
    private val allowCleartext: Boolean = false,
) : ClipboardSender {
    private val base = baseUrl.trim().trimEnd('/')
    private val json = Json { ignoreUnknownKeys = true }

    init {
        val scheme = SCHEME.find(base)?.groupValues?.get(1)?.lowercase()
        require(base.isNotEmpty() && scheme != null) { "server url is empty or has no scheme" }
        require(scheme == "https" || (scheme == "http" && allowCleartext)) { "server url must use https" }
        require(!base.contains('@')) { "server url must not embed credentials" }
        require(token.isNotBlank()) { "token is blank" }
    }

    /** POST /api/v1/clipboard — 201 on first delivery, 200 on an idempotent replay. */
    override fun send(text: String, requestId: String): ApiResult<MessageResponse> {
        val body = json.encodeToString(SendRequest.serializer(), SendRequest(requestId, text)).toRequestBody(JSON)
        val request = authorized(PATH_CLIPBOARD).post(body).build()
        return call(request) { it in 200..299 }.decode(MessageResponse.serializer())
    }

    /** GET /api/v1/clipboard/latest — null when the inbox is empty (204). */
    fun latest(): ApiResult<MessageResponse?> {
        val request = authorized(PATH_LATEST).get().build()
        return call(request) { it == 200 || it == 204 }.decodeNullable(MessageResponse.serializer())
    }

    /** POST /api/v1/clipboard/{id}/ack — 204 whether deleted or already gone. */
    fun ack(id: String): ApiResult<Unit> {
        val request = authorized("$PATH_CLIPBOARD/$id/ack").post(EMPTY_BODY).build()
        return call(request) { it == 204 }.ignoreBody()
    }

    /** GET /health — unauthenticated liveness probe used by "测试连接". */
    fun health(): ApiResult<Boolean> {
        val request = Request.Builder().url("$base/health").get().build()
        return call(request) { it == 200 }.map { body -> body?.contains("\"status\":\"ok\"") == true }
    }

    private fun authorized(path: String): Request.Builder =
        Request.Builder()
            .url("$base$path")
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/json")

    /** Performs the call and returns the raw body (null for an empty one) on the expected status. */
    private fun call(request: Request, isSuccess: (Int) -> Boolean): ApiResult<String?> {
        val response: Response = try {
            http.newCall(request).execute()
        } catch (e: IOException) {
            return ApiResult.NetworkFailure(e)
        }
        response.use { r ->
            val text = r.body?.string().orEmpty()
            if (!isSuccess(r.code)) {
                return ApiResult.Failure(ServerException(r.code, parseErrorCode(text), retryAfter(r)))
            }
            return ApiResult.Success(text.ifEmpty { null }, r.code)
        }
    }

    private fun <T> ApiResult<String?>.decode(serializer: kotlinx.serialization.KSerializer<T>): ApiResult<T> =
        map { body ->
            json.decodeFromString(serializer, requireNotNull(body) { "empty body" })
        }

    private fun <T : Any> ApiResult<String?>.decodeNullable(serializer: kotlinx.serialization.KSerializer<T>): ApiResult<T?> =
        map { body -> body?.let { json.decodeFromString(serializer, it) } }

    private fun ApiResult<String?>.ignoreBody(): ApiResult<Unit> = map { }

    private fun <R> ApiResult<String?>.map(transform: (String?) -> R): ApiResult<R> = when (this) {
        is ApiResult.Success -> try {
            ApiResult.Success(transform(data), httpStatus)
        } catch (e: SerializationException) {
            ApiResult.Failure(ServerException(httpStatus, "malformed_response", null))
        } catch (e: IllegalArgumentException) {
            ApiResult.Failure(ServerException(httpStatus, "malformed_response", null))
        }
        is ApiResult.Failure -> this
        is ApiResult.NetworkFailure -> this
    }

    private fun parseErrorCode(body: String): String? =
        try {
            json.decodeFromString(ErrorResponse.serializer(), body).error.takeIf { it.isNotBlank() }
        } catch (e: SerializationException) {
            null
        } catch (e: IllegalArgumentException) {
            null
        }

    private fun retryAfter(r: Response): Long? = r.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it >= 0 }

    companion object {
        const val PATH_CLIPBOARD = "/api/v1/clipboard"
        const val PATH_LATEST = "/api/v1/clipboard/latest"
        private val JSON = "application/json; charset=utf-8".toMediaType()
        private val EMPTY_BODY: RequestBody = ByteArray(0).toRequestBody(null)
        private val SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*)://")
    }
}
