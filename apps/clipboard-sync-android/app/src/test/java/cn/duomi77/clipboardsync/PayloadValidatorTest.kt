package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.clipboard.PayloadValidator
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PayloadValidatorTest {
    @Test fun rejectsEmptyAndNull() {
        assertTrue(PayloadValidator.validate("") is PayloadValidator.Result.Invalid)
        assertTrue(PayloadValidator.validate("a\u0000b") is PayloadValidator.Result.Invalid)
    }

    @Test fun countsUtf8BytesNotChars() {
        val result = PayloadValidator.validate("中".repeat(100))
        assertEquals(300, (result as PayloadValidator.Result.Valid).utf8Bytes)
    }

    @Test fun enforcesByteLimit() {
        val exactly = "a".repeat(PayloadValidator.MAX_BYTES)
        assertTrue(PayloadValidator.validate(exactly) is PayloadValidator.Result.Valid)
        assertTrue(PayloadValidator.validate(exactly + "a") is PayloadValidator.Result.Invalid)
        assertTrue(PayloadValidator.validate("中".repeat(87382)) is PayloadValidator.Result.Invalid) // 262146 bytes
    }

    @Test fun requestIdAndMessageIdFormats() {
        assertTrue(PayloadValidator.isValidRequestId("smoke-phone-1"))
        assertTrue(PayloadValidator.isValidRequestId("550e8400-e29b-41d4-a716-446655440000"))
        assertFalse(PayloadValidator.isValidRequestId("has space"))
        assertFalse(PayloadValidator.isValidRequestId("a".repeat(65)))
        assertTrue(PayloadValidator.isValidMessageId("0123456789abcdef0123456789abcdef"))
        assertFalse(PayloadValidator.isValidMessageId("0123456789ABCDEF0123456789ABCDEF"))
        assertFalse(PayloadValidator.isValidMessageId("0123456789abcdef"))
    }
}
