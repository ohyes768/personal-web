package cn.duomi77.familyparking.share

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.text.TextUtils
import android.graphics.Typeface
import android.net.Uri
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import androidx.core.content.FileProvider
import androidx.core.graphics.createBitmap
import androidx.core.graphics.withTranslation
import java.io.File
import java.io.IOException

internal fun carBitmap(tint: Int): Bitmap {
    val image = createBitmap(440, 180)
    val canvas = Canvas(image)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    fun polygon(color: Int, vararg points: Int) {
        paint.color = color
        val path = Path().apply {
            moveTo(points[0].toFloat(), points[1].toFloat())
            for (i in 2 until points.size step 2) lineTo(points[i].toFloat(), points[i + 1].toFloat())
            close()
        }
        canvas.drawPath(path, paint)
    }
    paint.color = 0x22152D34
    canvas.drawOval(16f, 145f, 424f, 170f, paint)
    polygon(tint, 13,113, 28,92, 99,74, 160,26, 282,26, 346,70, 411,81, 426,112, 417,138, 14,138)
    val glass = 0xFF203942.toInt()
    polygon(glass, 118,74, 166,35, 216,35, 216,72)
    polygon(glass, 226,72, 226,35, 278,35, 329,70)
    polygon(0x55FFFFFF, 14,112, 418,92, 411,81, 104,78, 28,93)
    polygon(0xFFFFF7D2.toInt(), 22,101, 66,94, 54,108, 17,111)
    polygon(0xFFFF735F.toInt(), 383,85, 412,87, 419,102, 390,100)
    for (x in listOf(93f, 342f)) {
        paint.color = 0xFF142631.toInt()
        canvas.drawCircle(x, 128f, 36f, paint)
        paint.color = 0xFFD3DFE4.toInt()
        canvas.drawCircle(x, 128f, 22f, paint)
        paint.color = glass
        canvas.drawCircle(x, 128f, 12f, paint)
    }
    return image
}

internal fun pinBitmap(tint: Int, label: String?, density: Float): Bitmap {
    val w = if (label == null) 56 else 84
    val image = createBitmap((w * density).toInt(), (56 * density).toInt())
    val c = Canvas(image)
    c.scale(density, density)
    val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = tint }
    val x = w / 2f
    c.drawRoundRect(1f, 2f, w - 1f, 44f, 14f, 14f, p)
    c.drawPath(Path().apply { moveTo(x - 9, 42f); lineTo(x, 56f); lineTo(x + 9, 42f); close() }, p)
    p.color = Color.WHITE
    p.textAlign = Paint.Align.CENTER
    p.textSize = if (label == null) 25f else 14f
    p.typeface = Typeface.DEFAULT_BOLD
    c.drawText(label ?: "P", x, if (label == null) 32f else 28f, p)
    return image
}

internal fun parkingImage(
    map: Bitmap?, vehicle: String, capturedAt: String, note: String?,
    address: String, label: String, tint: Int, coordinates: String,
): Bitmap {
    val ink = Color.rgb(20, 47, 53)
    fun layout(value: String, size: Float, color: Int, lines: Int = 1): StaticLayout {
        val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            textSize = size
            typeface = if (size >= 40) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
        }
        return StaticLayout.Builder.obtain(value, 0, value.length, paint, 960)
            .setAlignment(Layout.Alignment.ALIGN_NORMAL).setIncludePad(false)
            .setMaxLines(lines).setEllipsize(TextUtils.TruncateAt.END).build()
    }
    val addressLine = layout(address, 46f, ink, lines = 2)
    val noteLines = note?.takeIf { it.isNotBlank() }?.let { layout(it, 41f, tint, lines = 3) }
    val timestamp = layout(capturedAt, 48f, ink)
    val addressTop = 1008
    val noteTop = addressTop + addressLine.height + 14
    val dividerTop = noteTop + (noteLines?.let { it.height + 14 } ?: 0) + 10
    val timeTop = dividerTop + 22
    val bitmap = createBitmap(1080, timeTop + timestamp.height + 32)
    val c = Canvas(bitmap)
    c.drawColor(Color.WHITE)
    fun StaticLayout.drawAt(y: Int) {
        c.withTranslation(60f, y.toFloat()) { this@drawAt.draw(this) }
    }
    val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { color = tint }
    c.drawRect(0f, 0f, 1080f, 14f, p)
    p.alpha = 27
    c.drawRect(0f, 14f, 1080f, 240f, p)
    p.alpha = 255
    layout(label, 35f, tint).drawAt(40)
    layout(vehicle, 74f, ink).drawAt(106)
    if (map != null) {
        c.drawBitmap(map, null, RectF(0f, 240f, 1080f, 976f), p)
    } else {
        p.color = Color.rgb(237, 243, 242)
        c.drawRect(0f, 240f, 1080f, 976f, p)
        layout("经纬度 · WGS84", 36f, Color.rgb(81, 102, 108)).drawAt(520)
        layout(coordinates, 62f, ink).drawAt(600)
    }
    addressLine.drawAt(addressTop)
    noteLines?.drawAt(noteTop)
    p.color = Color.LTGRAY
    c.drawRect(60f, dividerTop.toFloat(), 1020f, dividerTop + 2f, p)
    timestamp.drawAt(timeTop)
    return bitmap
}

internal fun shareFile(context: Context, image: Bitmap): Uri {
    val directory = File(context.cacheDir, "parking-shares").apply { mkdirs() }
    val expiry = System.currentTimeMillis() - 86_400_000
    directory.listFiles()?.filter { it.lastModified() < expiry }?.forEach { it.delete() }
    val file = File.createTempFile("parking-", ".png", directory)
    file.outputStream().use { output ->
        if (!image.compress(Bitmap.CompressFormat.PNG, 100, output)) throw IOException("PNG encoding failed")
    }
    return FileProvider.getUriForFile(context, "${context.packageName}.files", file)
}

internal fun shareIntent(context: Context, uri: Uri): Intent =
    Intent(Intent.ACTION_SEND).apply {
        setClassName("com.tencent.mm", "com.tencent.mm.ui.tools.ShareImgUI")
        type = "image/png"
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newUri(context.contentResolver, "停车位置", uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
