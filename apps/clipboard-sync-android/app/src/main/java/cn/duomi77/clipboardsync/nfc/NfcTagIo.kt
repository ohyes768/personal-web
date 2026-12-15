package cn.duomi77.clipboardsync.nfc

import android.content.Intent
import android.nfc.NfcAdapter
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.Tag
import android.nfc.tech.Ndef
import cn.duomi77.clipboardsync.BuildConfig

/** Reads the launch intent of an NDEF dispatch into the pure verifier's input shape. */
object NfcIntents {
    /** `(mime lower-cased, payload)` for every MIME record in every NDEF message of [intent]; empty when none. */
    fun mimeRecords(intent: Intent): List<Pair<String, ByteArray>> {
        val messages = intent.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, NdefMessage::class.java) ?: return emptyList()
        return messages.flatMap { it.records.asIterable() }
            .filter { it.tnf == NdefRecord.TNF_MIME_MEDIA }
            .map { it.toMimeType()?.lowercase().orEmpty() to it.payload }
    }
}

/** Writes / inspects stickers. Must be called off the main thread (NFC I/O blocks). */
object NfcTagIo {
    sealed interface Inspect {
        data object Blank : Inspect
        data class Ours(val bindingId: ByteArray) : Inspect
        data class Other(val summary: String) : Inspect
    }

    sealed interface Write {
        data object Written : Write
        data object NeedsOverwrite : Write
        data class Failed(val reason: String) : Write
    }

    fun inspect(tag: Tag): Inspect {
        val ndef = Ndef.get(tag) ?: return Inspect.Other("不是 NDEF 标签")
        return runCatching { ndef.use { n -> n.connect(); read(n) } }
            .getOrElse { Inspect.Other("读取失败：${it.javaClass.simpleName}") }
    }

    /**
     * Writes [bindingId] plus an Android Application Record so the system dispatches straight to
     * this app instead of showing "which app should open this tag". Refuses to overwrite any
     * existing content unless [allowOverwrite].
     */
    fun write(tag: Tag, bindingId: ByteArray, allowOverwrite: Boolean, packageName: String = BuildConfig.APPLICATION_ID): Write {
        val ndef = Ndef.get(tag) ?: return Write.Failed("请使用已格式化为 NDEF 的空白贴纸")
        val target = NdefMessage(
            arrayOf(
                NdefRecord.createMime(TagPayload.MIME, TagPayload.encode(bindingId)),
                NdefRecord.createApplicationRecord(packageName),
            ),
        )
        return runCatching {
            ndef.use { n ->
                n.connect()
                when (read(n)) {
                    is Inspect.Ours -> if (!allowOverwrite) return Write.NeedsOverwrite
                    is Inspect.Other -> if (!allowOverwrite) return Write.NeedsOverwrite
                    Inspect.Blank -> Unit
                }
                if (!n.isWritable) return Write.Failed("贴纸为只读，请换一张")
                if (n.maxSize < target.byteArrayLength) return Write.Failed("贴纸容量不足")
                n.writeNdefMessage(target)
                val readBack = read(n) as? Inspect.Ours
                if (readBack?.bindingId?.contentEquals(bindingId) == true) Write.Written else Write.Failed("写入后核对失败，请贴稳后重试")
            }
        }.getOrElse {
            cn.duomi77.clipboardsync.diag.DiagLog.log("nfc_write", "failed: ${it.javaClass.name}: ${it.message}")
            Write.Failed("写入失败：${it.javaClass.simpleName}: ${it.message?.take(120)}")
        }
    }

    private fun read(n: Ndef): Inspect {
        val current = n.ndefMessage ?: return Inspect.Blank
        // The AAR is routing metadata; it never makes a sticker "ours" or "foreign".
        val records = current.records.filter { it.tnf != NdefRecord.TNF_EMPTY && !it.isApplicationRecord() }
        if (records.isEmpty()) return Inspect.Blank
        if (records.size == 1 && records[0].tnf == NdefRecord.TNF_MIME_MEDIA && records[0].toMimeType()?.equals(TagPayload.MIME, ignoreCase = true) == true) {
            val decoded = TagPayload.decode(records[0].payload)
            if (decoded is TagPayload.Decoded.Valid) return Inspect.Ours(decoded.bindingId)
        }
        val summary = records.joinToString(", ") { r ->
            when (r.tnf) {
                NdefRecord.TNF_MIME_MEDIA -> r.toMimeType() ?: "MIME"
                NdefRecord.TNF_ABSOLUTE_URI, NdefRecord.TNF_WELL_KNOWN -> "URI/文本"
                else -> "记录"
            }
        }
        return Inspect.Other(summary)
    }

    private fun NdefRecord.isApplicationRecord(): Boolean =
        tnf == NdefRecord.TNF_EXTERNAL_TYPE && String(type, Charsets.US_ASCII).equals("android.com:pkg", ignoreCase = true)
}
