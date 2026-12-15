package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.NtfyEvent
import cn.duomi77.clipboardsync.network.NtfyEvents
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NtfyEventsTest {
    @Test fun parsesStreamLines() {
        assertEquals(NtfyEvent.Open, NtfyEvents.parse("""{"id":"x","time":1,"event":"open","base_url":"https://n"}"""))
        assertEquals(NtfyEvent.Keepalive, NtfyEvents.parse("""{"id":"x","time":2,"event":"keepalive"}"""))
        assertEquals(
            NtfyEvent.Message("cb", "clipboard_available"),
            NtfyEvents.parse("""{"id":"x","time":3,"event":"message","topic":"cb","message":"clipboard_available","title":"t"}"""),
        )
        assertEquals(NtfyEvent.Other, NtfyEvents.parse("""{"event":"something_else"}"""))
        assertEquals(NtfyEvent.Other, NtfyEvents.parse("not json"))
        assertNull(NtfyEvents.parse("   "))
    }
}
