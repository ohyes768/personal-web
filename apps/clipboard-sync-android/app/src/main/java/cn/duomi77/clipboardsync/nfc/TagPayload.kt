package cn.duomi77.clipboardsync.nfc

import java.security.SecureRandom

/**
 * NDEF MIME record carried by the bound sticker: `[version:1][bindingId:16]`.
 * The binding id is random (not a secret) and only ties one sticker to this installation.
 */
object TagPayload {
    const val MIME = "application/vnd.clipboardsync.send"
    const val VERSION: Byte = 1
    const val ID_LENGTH = 16

    private val random = SecureRandom()

    sealed interface Decoded {
        data class Valid(val bindingId: ByteArray) : Decoded
        data object Invalid : Decoded
    }

    fun newBindingId(): ByteArray = ByteArray(ID_LENGTH).also(random::nextBytes)

    fun encode(bindingId: ByteArray): ByteArray {
        require(bindingId.size == ID_LENGTH) { "binding id must be $ID_LENGTH bytes" }
        return byteArrayOf(VERSION) + bindingId
    }

    fun decode(payload: ByteArray): Decoded {
        if (payload.size != 1 + ID_LENGTH || payload[0] != VERSION) return Decoded.Invalid
        return Decoded.Valid(payload.copyOfRange(1, payload.size))
    }

    fun toHex(id: ByteArray): String = id.joinToString("") { "%02x".format(it) }

    fun fromHex(hex: String): ByteArray? {
        if (hex.length != ID_LENGTH * 2 || !hex.all { it in "0123456789abcdefABCDEF" }) return null
        return hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }
}
