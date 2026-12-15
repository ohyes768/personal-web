package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.storage.AesGcmCipher
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import javax.crypto.AEADBadTagException

class AesGcmCipherTest {
    private val cipher = AesGcmCipher(AesGcmCipher.randomKey())

    @Test fun roundTripsUtf8AndEmptyInput() {
        val secret = "令牌-with-emoji-🔐"
        assertArrayEquals(secret.toByteArray(), cipher.decrypt(cipher.encrypt(secret.toByteArray())))
        assertArrayEquals(ByteArray(0), cipher.decrypt(cipher.encrypt(ByteArray(0))))
    }

    @Test fun usesFreshIvSoCiphertextsDiffer() {
        val bytes = "same".toByteArray()
        assertNotEquals(cipher.encrypt(bytes), cipher.encrypt(bytes))
        assertEquals(bytes.toList(), cipher.decrypt(cipher.encrypt(bytes)).toList())
    }

    @Test(expected = AEADBadTagException::class)
    fun tamperingIsDetected() {
        val chars = cipher.encrypt("secret".toByteArray()).toCharArray()
        // Flip a byte in the middle of the IV so every changed bit is significant.
        chars[chars.size / 2] = if (chars[chars.size / 2] == 'A') 'B' else 'A'
        cipher.decrypt(chars.concatToString())
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsTruncatedInput() {
        cipher.decrypt("AAAA")
    }
}
