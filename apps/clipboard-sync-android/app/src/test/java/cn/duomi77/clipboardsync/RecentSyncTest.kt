package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.sync.RecentSync
import cn.duomi77.clipboardsync.sync.RecentSyncRecord
import cn.duomi77.clipboardsync.sync.RecentSyncStore
import cn.duomi77.clipboardsync.sync.SyncDirection
import cn.duomi77.clipboardsync.sync.SyncStatus
import cn.duomi77.clipboardsync.sync.previewOf
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecentSyncTest {
    private class FakeStore(var saved: List<RecentSyncRecord> = emptyList()) : RecentSyncStore {
        var serialized: String = ""
        var saves = 0
        override fun load(): List<RecentSyncRecord> = saved
        override fun save(records: List<RecentSyncRecord>) {
            saves++
            saved = records
            serialized = Json.encodeToString(records)
        }
    }

    private var clock = 1_000L
    private val store = FakeStore()
    private fun recent(s: RecentSyncStore = store) = RecentSync(s, now = { clock })

    @Test fun keepsOnlyNewestFiveAndDropsEvictedPreviews() {
        val r = recent()
        repeat(6) { i -> clock += 10; r.sendUploaded("id$i", "text$i") }
        val keys = r.records.value.map { it.key }
        assertEquals(listOf("out:id5", "out:id4", "out:id3", "out:id2", "out:id1"), keys)
        val seqs = r.records.value.map { it.seq }
        assertEquals(seqs.sortedDescending(), seqs)
        assertNull(r.preview("out:id0"))
        assertEquals("text5", r.preview("out:id5"))
        assertEquals(5, store.saved.size)
    }

    @Test fun pendingThenWrittenUpdatesSameRow() {
        val r = recent()
        r.receivePending("m1")
        assertEquals(SyncStatus.PENDING_UNLOCK, r.records.value.single().status)
        assertFalse(r.records.value.single().hasPreview)
        assertNull(r.preview("in:m1"))
        clock = 5_000L
        val long = "字".repeat(60)
        r.receiveWritten("m1", long, acked = true)
        val row = r.records.value.single()
        assertEquals("in:m1", row.key)
        assertEquals(SyncDirection.TO_PHONE, row.direction)
        assertEquals(SyncStatus.WRITTEN, row.status)
        assertTrue(row.hasPreview)
        assertEquals(5_000L, row.atMillis)
        assertEquals("字".repeat(40), r.preview("in:m1"))
    }

    @Test fun repeatedWrittenDoesNotAddRow() {
        val r = recent()
        r.receiveWritten("m1", "a", acked = true)
        r.receiveWritten("m1", "a", acked = true)
        assertEquals(1, r.records.value.size)
    }

    @Test fun unackedThenAckedAndUnknownAckIgnored() {
        val r = recent()
        r.receiveWritten("m1", "a", acked = false)
        assertEquals(SyncStatus.WRITTEN_UNACKED, r.records.value.single().status)
        r.receiveAcked("m1")
        assertEquals(SyncStatus.WRITTEN, r.records.value.single().status)
        r.receiveAcked("unknown")
        assertEquals(1, r.records.value.size)
    }

    @Test fun pendingDoesNotDowngradeWritten() {
        val r = recent()
        r.receiveWritten("m1", "a", acked = true)
        r.receivePending("m1")
        assertEquals(SyncStatus.WRITTEN, r.records.value.single().status)
        assertEquals("a", r.preview("in:m1"))
    }

    @Test fun previewKeepsSurrogatePairsIntact() {
        assertEquals("中文短句", previewOf("中文短句"))
        val emoji = "😀".repeat(50)
        val p = previewOf(emoji)
        assertEquals(40, p.codePointCount(0, p.length))
        assertEquals("😀".repeat(40), p)
        val mixed = "a" + "😀".repeat(39) + "bcdef"
        val q = previewOf(mixed)
        assertEquals(40, q.codePointCount(0, q.length))
        assertFalse(Character.isHighSurrogate(q.last()))
        val longText = "x".repeat(100_000)
        assertEquals(40, previewOf(longText).length)
        for (s in listOf(p, q)) {
            assertFalse(Character.isLowSurrogate(s.first()))
            assertFalse(Character.isHighSurrogate(s.last()))
        }
    }

    @Test fun sendFailedHasNoPreviewAndIsIdempotent() {
        val r = recent()
        r.sendFailed("req1", "网络错误")
        r.sendFailed("req1", "网络错误")
        val row = r.records.value.single()
        assertEquals("out:req1", row.key)
        assertEquals(SyncDirection.TO_PC, row.direction)
        assertEquals(SyncStatus.UPLOAD_FAILED, row.status)
        assertFalse(row.hasPreview)
        assertEquals("网络错误", row.reason)
        assertNull(r.preview("out:req1"))
    }

    @Test fun sendUploadedIsIdempotent() {
        val r = recent()
        r.sendUploaded("s1", "a")
        r.sendUploaded("s1", "a")
        assertEquals(SyncStatus.UPLOADED, r.records.value.single().status)
    }

    @Test fun persistsWithoutTextAndRestoresWithoutPreview() {
        val sample = "SAMPLE-不含敏感信息"
        val r = recent()
        clock = 42L
        r.receiveWritten("m1", sample, acked = true)
        r.sendUploaded("s1", sample)
        assertFalse(store.serialized.contains("SAMPLE"))
        assertFalse(store.serialized.contains("不含敏感信息"))

        val restored = RecentSync(store, now = { clock })
        assertEquals(r.records.value, restored.records.value)
        val row = restored.records.value.first { it.key == "in:m1" }
        assertEquals(42L, row.atMillis)
        assertEquals(SyncDirection.TO_PHONE, row.direction)
        assertEquals(SyncStatus.WRITTEN, row.status)
        assertTrue(row.hasPreview)
        assertNull(restored.preview("in:m1"))
        assertNull(restored.preview("out:s1"))
    }

    @Test fun restoredRowsKeepNewerSeqForNewRecords() {
        val r = recent()
        r.sendUploaded("a", "x")
        val restored = RecentSync(store, now = { clock })
        restored.sendUploaded("b", "y")
        assertEquals(listOf("out:b", "out:a"), restored.records.value.map { it.key })
    }

    @Test fun clearEmptiesRecordsStoreAndPreviews() {
        val r = recent()
        r.receiveWritten("m1", "a", acked = true)
        r.sendUploaded("s1", "b")
        r.clear()
        assertTrue(r.records.value.isEmpty())
        assertTrue(store.saved.isEmpty())
        assertNull(r.preview("in:m1"))
        assertNull(r.preview("out:s1"))
        // Late ack for a cleared row must not resurrect it.
        r.receiveAcked("m1")
        assertTrue(r.records.value.isEmpty())
        assertTrue(RecentSync(store).records.value.isEmpty())
    }

    @Test fun storeFailureDoesNotThrow() {
        val failing = object : RecentSyncStore {
            override fun load(): List<RecentSyncRecord> = throw IllegalStateException("boom")
            override fun save(records: List<RecentSyncRecord>) = throw IllegalStateException("boom")
        }
        val r = RecentSync(failing, now = { clock })
        r.sendUploaded("s1", "a")
        r.clear()
        assertTrue(r.records.value.isEmpty())
    }
}
