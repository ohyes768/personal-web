package cn.duomi77.clipboardsync.network

import kotlinx.serialization.Serializable

/** Wire format of the NAS clipboard-sync service. Field names are part of the HTTP contract. */
@Serializable
data class SendRequest(val request_id: String, val text: String)

@Serializable
data class MessageResponse(
    val id: String,
    /** Absent on POST responses (the sender already knows who it is); present on GET latest. */
    val from: String = "",
    val text: String? = null,
    val created_at: String,
    val expires_at: String,
)

@Serializable
data class ErrorResponse(val error: String)
