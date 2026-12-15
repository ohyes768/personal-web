package cn.duomi77.clipboardsync.network

import java.io.IOException

sealed interface ApiResult<out T> {
    data class Success<T>(val data: T, val httpStatus: Int) : ApiResult<T>
    data class Failure(val error: ServerException) : ApiResult<Nothing>
    data class NetworkFailure(val cause: IOException) : ApiResult<Nothing>
}

enum class ErrorKind { VALIDATION, CREDENTIALS, RATE_LIMITED, SERVER, PROTOCOL, NETWORK }

class ServerException(
    val httpStatus: Int,
    val errorCode: String?,
    val retryAfterSec: Long?,
) : IOException("HTTP $httpStatus${errorCode?.let { " $it" } ?: ""}") {

    val kind: ErrorKind
        get() = when {
            httpStatus == 401 || httpStatus == 403 -> ErrorKind.CREDENTIALS
            httpStatus == 429 -> ErrorKind.RATE_LIMITED
            httpStatus == 400 || httpStatus == 413 || httpStatus == 415 -> ErrorKind.VALIDATION
            httpStatus in 300..399 -> ErrorKind.PROTOCOL
            httpStatus >= 500 -> ErrorKind.SERVER
            else -> ErrorKind.PROTOCOL
        }

    /** Human-readable label free of any sensitive content; safe for the diagnostics page. */
    val label: String
        get() = when (kind) {
            ErrorKind.VALIDATION -> "校验失败 HTTP $httpStatus${errorCode?.let { " ($it)" } ?: ""}"
            ErrorKind.CREDENTIALS -> "凭据错误 HTTP $httpStatus"
            ErrorKind.RATE_LIMITED -> "请求过于频繁 HTTP 429${retryAfterSec?.let { "，${it}s 后重试" } ?: ""}"
            ErrorKind.SERVER -> "服务端错误 HTTP $httpStatus"
            ErrorKind.PROTOCOL -> "协议异常 HTTP $httpStatus"
            ErrorKind.NETWORK -> "网络错误"
        }
}
