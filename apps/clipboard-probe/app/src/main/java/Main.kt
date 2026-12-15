package local.clipprobe

import android.app.*
import android.content.*
import android.graphics.Color
import android.nfc.NfcAdapter
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.Tag
import android.nfc.tech.Ndef
import java.util.concurrent.atomic.AtomicBoolean
import android.os.*
import android.util.Log
import android.widget.*
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

private val Context.state get() = getSharedPreferences("probe", Context.MODE_PRIVATE)
private val Context.clip get() = getSystemService(ClipboardManager::class.java)

private fun Context.report(message: String) {
    Log.i("ClipProbe", message)
    state.edit().putString("result", message).apply()
}

private fun Context.writeMarker(label: String) {
    val marker = "CLIP-TEST-" + UUID.randomUUID()
    state.edit().putString("expected", marker).apply()
    val data = ClipData.newPlainText("测试", marker)
    data.description.extras = PersistableBundle().apply {
        putBoolean("android.content.extra.IS_SENSITIVE", true)
    }
    clip.setPrimaryClip(data)
    val locked = getSystemService(KeyguardManager::class.java).isDeviceLocked
    val screen = getSystemService(PowerManager::class.java).isInteractive
    report("$label · 已请求写入 · 锁定=$locked · 亮屏=$screen")
}

class Main : Activity() {
    private var writer: AlertDialog? = null
    private lateinit var result: TextView
    private var pendingNfc = false
    private val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> refresh() }

    override fun onCreate(bundle: Bundle?) {
        super.onCreate(bundle)
        pendingNfc = intent.action == NfcAdapter.ACTION_NDEF_DISCOVERED
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (24 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
        }
        fun line(value: String, size: Float) = TextView(this).apply {
            text = value
            textSize = size
            setTextColor(Color.rgb(23, 55, 69))
            setPadding(0, 24, 0, 32)
            column.addView(this)
        }
        fun button(title: String, action: () -> Unit) {
            column.addView(Button(this).apply {
                text = title
                setOnClickListener {
                    runCatching(action).onFailure { report("失败 · " + it.javaClass.simpleName) }
                }
            })
        }
        line("剪贴板验证", 27f)
        button("写入 NFC 贴纸") { startWriter() }
        line("贴纸只需写一次。验证时点「写入测试标记」，回到桌面再碰贴纸。", 16f)
        result = line("", 17f)
        line("测试标记会覆盖手机剪贴板。写贴纸不会。", 14f)
        button("写入测试标记") { writeMarker("前台") }
        button("核对测试标记") { verify("前台") }
        button("10 秒后后台写入") {
            report("请返回桌面或锁屏，10 秒后写入")
            Handler(mainLooper).postDelayed({
                if (hasWindowFocus()) report("仍在前台，已跳过")
                else runCatching { applicationContext.writeMarker("延时") }
                    .onFailure { report("写入失败 · " + it.javaClass.simpleName) }
            }, 10000)
        }
        button("启动 USB 推送测试（60 秒）") {
            startForegroundService(Intent(this, Probe::class.java))
        }
        button("停止推送测试") { stopService(Intent(this, Probe::class.java)) }
        setContentView(ScrollView(this).apply { addView(column) })
    }

    private fun startWriter() {
        val adapter = NfcAdapter.getDefaultAdapter(this)
        if (adapter == null || !adapter.isEnabled) return report("请先开启 NFC")
        val claimed = AtomicBoolean()
        val dialog = AlertDialog.Builder(this)
            .setTitle("写入 NFC 贴纸")
            .setMessage("请将手机背面贴近空白贴纸，保持不动，直到提示成功。")
            .setNegativeButton("取消", null)
            .show()
        writer = dialog
        dialog.setOnDismissListener {
            claimed.set(true)
            adapter.disableReaderMode(this)
            writer = null
        }
        try {
            adapter.enableReaderMode(this, { tag ->
                if (!claimed.compareAndSet(false, true)) return@enableReaderMode
                val status = runCatching { writeSticker(tag) }
                    .getOrDefault("未能确认写入，请贴稳后重试")
                runOnUiThread {
                    if (writer === dialog) {
                        dialog.dismiss()
                        report(status)
                        Toast.makeText(this, status, Toast.LENGTH_SHORT).show()
                    }
                }
            }, NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
                NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V, null)
        } catch (e: RuntimeException) {
            dialog.dismiss()
            report("无法启动写卡，请检查 NFC 设置")
        }
    }

    private fun writeSticker(tag: Tag): String {
        val target = NdefMessage(NdefRecord.createMime("application/vnd.local.clipprobe", "send".toByteArray()))
        val ndef = Ndef.get(tag) ?: return "请使用已格式化为 NDEF 的空白贴纸"
        ndef.use {
            it.connect()
            val current = it.ndefMessage
            if (current == target) return "贴纸已配置，无需重复写入"
            if (current != null && current.records.any { record -> record.tnf != NdefRecord.TNF_EMPTY })
                return "贴纸已有内容，未覆盖"
            if (!it.isWritable) return "贴纸为只读，请换一张"
            if (it.maxSize < target.toByteArray().size) return "贴纸容量不足"
            it.writeNdefMessage(target)
            return if (it.ndefMessage == target) "贴纸写入成功，已核对" else "核对失败，请重试"
        }
    }

    override fun onPause() {
        writer?.dismiss()
        super.onPause()
    }

    override fun onStart() {
        super.onStart()
        state.registerOnSharedPreferenceChangeListener(listener)
        refresh()
    }

    override fun onStop() {
        state.unregisterOnSharedPreferenceChangeListener(listener)
        super.onStop()
        Log.i("ClipProbe", "页面已停止")
    }

    private fun refresh() {
        result.text = state.getString("result", "等待测试") + "\n" + state.getString("sse", "")
    }

    override fun onWindowFocusChanged(focused: Boolean) {
        super.onWindowFocusChanged(focused)
        if (focused && pendingNfc) {
            pendingNfc = false
            verify("NDEF")
        }
    }

    private fun verify(source: String) {
        val expected = state.getString("expected", null) ?: return report("请先写入测试标记")
        if (!hasWindowFocus()) return report("未获得焦点")
        runCatching {
            val data = clip.primaryClip
            val match = data != null && data.itemCount > 0 && data.getItemAt(0).text?.toString() == expected
            report("$source · " + if (match) "标记匹配" else "未匹配或不可读")
        }.onFailure { report("读取失败 · " + it.javaClass.simpleName) }
    }
}

class Probe : Service() {
    @Volatile private var running = false
    private fun status(value: String) {
        Log.i("ClipProbe", value)
        state.edit().putString("sse", value).apply()
    }

    override fun onBind(intent: Intent?) = null
    override fun onStartCommand(intent: Intent?, flags: Int, id: Int): Int {
        if (running) return START_NOT_STICKY
        running = true
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel("usb", "USB 测试", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, Notification.Builder(this, "usb")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("正在验证本地推送").build())
        Thread {
            val conn = URL("http://127.0.0.1:18763/events").openConnection() as HttpURLConnection
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 4000
                conn.readTimeout = 8000
                conn.setRequestProperty("Accept", "text/event-stream")
                conn.inputStream.bufferedReader().use { reader ->
                    for (i in 1..12) {
                        if (!running) return@Thread
                        check(reader.readLine() == "data: $i" && reader.readLine() == "")
                        if (!running) return@Thread
                        status("USB SSE · $i / 12")
                    }
                }
            } catch (e: Exception) {
                if (running) status("USB 连接失败 · " + e.javaClass.simpleName)
            } finally {
                conn.disconnect()
                if (running) stopSelf()
            }
        }.start()
        return START_NOT_STICKY
    }
    override fun onDestroy() {
        running = false
        super.onDestroy()
    }
}
