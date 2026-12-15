package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.nfc.TagCheck
import cn.duomi77.clipboardsync.nfc.TagPayload
import cn.duomi77.clipboardsync.nfc.TagVerifier
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TagVerifierTest {
    private val id = TagPayload.newBindingId()
    private val ours = TagPayload.MIME to TagPayload.encode(id)

    @Test fun roundTripsAndHexRoundTrips() {
        val decoded = TagPayload.decode(TagPayload.encode(id)) as TagPayload.Decoded.Valid
        assertArrayEquals(id, decoded.bindingId)
        assertArrayEquals(id, TagPayload.fromHex(TagPayload.toHex(id)))
        assertNull(TagPayload.fromHex("zz"))
        assertNull(TagPayload.fromHex("abcd"))
    }

    @Test fun rejectsMalformedPayload() {
        assertTrue(TagPayload.decode(byteArrayOf(2) + id) is TagPayload.Decoded.Invalid)
        assertTrue(TagPayload.decode(id) is TagPayload.Decoded.Invalid)
        assertTrue(TagPayload.decode(ByteArray(17)) is TagPayload.Decoded.Invalid)
    }

    @Test fun checksBindingStates() {
        val other = TagPayload.MIME to TagPayload.encode(TagPayload.newBindingId())
        assertEquals(TagCheck.MATCH, TagVerifier.check(listOf(ours), id))
        assertEquals(TagCheck.MISMATCH, TagVerifier.check(listOf(ours, other), id))
        assertEquals(TagCheck.MISMATCH, TagVerifier.check(listOf(TagPayload.MIME to byteArrayOf(9)), id))
        assertEquals(TagCheck.NOT_BOUND, TagVerifier.check(listOf(ours), null))
        assertEquals(TagCheck.NOT_OURS, TagVerifier.check(listOf("application/vnd.local.clipprobe" to "send".toByteArray()), id))
        assertEquals(TagCheck.NOT_OURS, TagVerifier.check(emptyList(), id))
    }
}
