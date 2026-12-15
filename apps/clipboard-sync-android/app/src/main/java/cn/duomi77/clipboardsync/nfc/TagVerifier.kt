package cn.duomi77.clipboardsync.nfc

/** Outcome of checking the sticker that launched the send screen. */
enum class TagCheck {
    /** Record present and binding id matches this installation. */
    MATCH,

    /** Record present but bound to another installation or malformed. */
    MISMATCH,

    /** Record present and well-formed, but this installation has no binding (cleared data). */
    NOT_BOUND,

    /** No NDEF messages / no record with our MIME type. Zero upload. */
    NOT_OURS,
}

object TagVerifier {
    fun isSimulation(debug: Boolean, verified: Boolean, hasTagData: Boolean): Boolean =
        debug && !verified && !hasTagData

    /**
     * Pure decision over the MIME records found in the launch intent.
     * [records] is `(mimeType lower-cased, payload)` for every MIME record in every message.
     */
    fun check(records: List<Pair<String, ByteArray>>, boundId: ByteArray?): TagCheck {
        val ours = records.filter { it.first == TagPayload.MIME }
        if (ours.isEmpty()) return TagCheck.NOT_OURS
        if (ours.size != 1) return TagCheck.MISMATCH
        val decoded = TagPayload.decode(ours.first().second)
        if (decoded !is TagPayload.Decoded.Valid) return TagCheck.MISMATCH
        if (boundId == null) return TagCheck.NOT_BOUND
        return if (decoded.bindingId.contentEquals(boundId)) TagCheck.MATCH else TagCheck.MISMATCH
    }
}
