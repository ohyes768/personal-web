package cn.duomi77.clipboardsync.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

sealed interface MarkdownBlock {
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class Paragraph(val text: String) : MarkdownBlock
    data class BulletList(val items: List<String>) : MarkdownBlock
    data class OrderedList(val items: List<Pair<String, String>>) : MarkdownBlock
    data class Quote(val lines: List<String>) : MarkdownBlock
    data class CodeBlock(val code: String) : MarkdownBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MarkdownBlock
    data object Divider : MarkdownBlock
}

sealed interface InlineToken {
    data class Plain(val text: String) : InlineToken
    data class Bold(val text: String) : InlineToken
    data class Italic(val text: String) : InlineToken
    data class Code(val text: String) : InlineToken
    data class Link(val label: String, val url: String) : InlineToken
}

/**
 * Zero-dependency lightweight Markdown parser tailored for short personal notifications
 * (headings, bold/italic, inline/fenced code, bullet/ordered lists, quotes, tables, clickable links).
 */
object MarkdownParser {
    private val HEADING_REGEX = Regex("""^(#{1,3})\s+(.+)$""")
    private val BULLET_REGEX = Regex("""^\s*[-*+]\s+(.+)$""")
    private val ORDERED_REGEX = Regex("""^\s*(\d+\.)\s+(.+)$""")
    private val DIVIDER_REGEX = Regex("""^\s*([-*_])\1{2,}\s*$""")
    private val TABLE_SEP_REGEX = Regex("""^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$""")
    private val INLINE_REGEX = Regex(
        """(`[^`]+`)|(\[([^\]]+)\]\(([a-zA-Z][a-zA-Z0-9+.-]*://[^)\s]+)\))|(\*\*([^*]+)\*\*)|(__([^_]+)__)|(\*([^*\n]+)\*)|(https?://[^\s<>)\]]+)""",
    )

    fun parseBlocks(markdown: String): List<MarkdownBlock> {
        val lines = markdown.replace("\r\n", "\n").split('\n')
        val blocks = mutableListOf<MarkdownBlock>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trim()
            if (trimmed.isEmpty()) {
                i++
                continue
            }
            if (trimmed.startsWith("```")) {
                val codeLines = mutableListOf<String>()
                i++
                while (i < lines.size && !lines[i].trim().startsWith("```")) {
                    codeLines += lines[i]
                    i++
                }
                if (i < lines.size) i++
                blocks += MarkdownBlock.CodeBlock(codeLines.joinToString("\n"))
                continue
            }
            if (DIVIDER_REGEX.matches(trimmed)) {
                blocks += MarkdownBlock.Divider
                i++
                continue
            }
            HEADING_REGEX.matchEntire(trimmed)?.let { m ->
                blocks += MarkdownBlock.Heading(m.groupValues[1].length, m.groupValues[2].trim())
                i++
                continue
            }
            if (line.contains('|') && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1])) {
                val headers = splitTableRow(line)
                i += 2
                val rows = mutableListOf<List<String>>()
                while (i < lines.size && lines[i].trim().isNotEmpty() && lines[i].contains('|')) {
                    rows += splitTableRow(lines[i])
                    i++
                }
                blocks += MarkdownBlock.Table(headers, rows)
                continue
            }
            if (trimmed.startsWith(">")) {
                val quoteLines = mutableListOf<String>()
                while (i < lines.size && lines[i].trim().startsWith(">")) {
                    quoteLines += lines[i].trim().removePrefix(">").trim()
                    i++
                }
                blocks += MarkdownBlock.Quote(quoteLines)
                continue
            }
            if (BULLET_REGEX.matches(line)) {
                val items = mutableListOf<String>()
                while (i < lines.size) {
                    val m = BULLET_REGEX.matchEntire(lines[i]) ?: break
                    items += m.groupValues[1].trim()
                    i++
                }
                blocks += MarkdownBlock.BulletList(items)
                continue
            }
            if (ORDERED_REGEX.matches(line)) {
                val items = mutableListOf<Pair<String, String>>()
                while (i < lines.size) {
                    val m = ORDERED_REGEX.matchEntire(lines[i]) ?: break
                    items += m.groupValues[1] to m.groupValues[2].trim()
                    i++
                }
                blocks += MarkdownBlock.OrderedList(items)
                continue
            }
            val paraLines = mutableListOf<String>()
            while (i < lines.size) {
                val cur = lines[i]
                val t = cur.trim()
                if (t.isEmpty() || t.startsWith("```") || t.startsWith(">") ||
                    HEADING_REGEX.matches(t) || BULLET_REGEX.matches(cur) ||
                    ORDERED_REGEX.matches(cur) || DIVIDER_REGEX.matches(t) ||
                    (cur.contains('|') && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1]))
                ) break
                paraLines += t
                i++
            }
            if (paraLines.isNotEmpty()) {
                blocks += MarkdownBlock.Paragraph(paraLines.joinToString("\n"))
            } else {
                i++
            }
        }
        return blocks
    }

    fun parseInlines(text: String): List<InlineToken> {
        val tokens = mutableListOf<InlineToken>()
        var cursor = 0
        for (match in INLINE_REGEX.findAll(text)) {
            if (match.range.first > cursor) {
                tokens += InlineToken.Plain(text.substring(cursor, match.range.first))
            }
            val full = match.value
            when {
                match.groups[1] != null -> tokens += InlineToken.Code(full.removeSurrounding("`"))
                match.groups[2] != null -> tokens += InlineToken.Link(match.groupValues[3], match.groupValues[4])
                match.groups[5] != null -> tokens += InlineToken.Bold(match.groupValues[6])
                match.groups[7] != null -> tokens += InlineToken.Bold(match.groupValues[8])
                match.groups[9] != null -> tokens += InlineToken.Italic(match.groupValues[10])
                match.groups[11] != null -> {
                    val cleaned = full.trimEnd('.', ',', ';', '!', '?', '。', '，', '；')
                    tokens += InlineToken.Link(cleaned, cleaned)
                    val trailing = full.substring(cleaned.length)
                    if (trailing.isNotEmpty()) tokens += InlineToken.Plain(trailing)
                }
            }
            cursor = match.range.last + 1
        }
        if (cursor < text.length) {
            tokens += InlineToken.Plain(text.substring(cursor))
        }
        return tokens
    }

    private fun splitTableRow(line: String): List<String> =
        line.trim().removePrefix("|").removeSuffix("|").split('|').map { it.trim() }
}

/**
 * Resolves web links into preferred native-app deep links while preserving the original URL as fallback.
 */
object SmartLinkResolver {
    private val DAMAI_PC_ITEM_REGEX = Regex("""^https?://detail\.damai\.cn/item\.htm\?(?:.*&)?id=(\d+)(?:&.*|#.*)?$""", RegexOption.IGNORE_CASE)
    private val DAMAI_M_ITEM_REGEX = Regex("""^https?://m\.damai\.cn/[^?\s]*\?(?:.*&)?(?:itemId|projectId|id)=(\d+)(?:&.*|#.*)?$""", RegexOption.IGNORE_CASE)

    fun resolveLaunchUrls(rawUrl: String): List<String> {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return emptyList()
        val damaiId = DAMAI_PC_ITEM_REGEX.matchEntire(trimmed)?.groupValues?.get(1)
            ?: DAMAI_M_ITEM_REGEX.matchEntire(trimmed)?.groupValues?.get(1)
        if (damaiId != null) {
            return listOf(
                "damai://V1/ProjectPage?id=$damaiId&itemId=$damaiId",
                trimmed,
            )
        }
        return listOf(trimmed)
    }
}

private fun openSmartLink(context: Context, rawUrl: String) {
    for (candidate in SmartLinkResolver.resolveLaunchUrls(rawUrl)) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(candidate)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(intent)
            return
        } catch (_: ActivityNotFoundException) {
            // App not installed or scheme unsupported; fall through to next candidate.
        } catch (_: SecurityException) {
            // Target activity not exported or restricted; fall through to web fallback.
        } catch (_: IllegalArgumentException) {
            // Malformed URI; try next candidate.
        }
    }
}

@Composable
fun MarkdownContent(
    markdown: String,
    modifier: Modifier = Modifier,
) {
    val palette = XinjiaThemeTokens.palette
    val context = LocalContext.current
    val linkListener = remember(context) {
        LinkInteractionListener { annotation ->
            val url = (annotation as? LinkAnnotation.Url)?.url ?: return@LinkInteractionListener
            openSmartLink(context, url)
        }
    }
    val blocks = remember(markdown) { MarkdownParser.parseBlocks(markdown) }

    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        blocks.forEach { block ->
            when (block) {
                is MarkdownBlock.Heading -> {
                    val style = when (block.level) {
                        1 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold)
                        2 -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.Bold)
                        else -> MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
                    }
                    Text(
                        text = buildInlineAnnotated(block.text, palette, linkListener),
                        style = style,
                        color = palette.ink,
                    )
                }
                is MarkdownBlock.Paragraph -> {
                    Text(
                        text = buildInlineAnnotated(block.text, palette, linkListener),
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 23.sp),
                        color = palette.ink,
                    )
                }
                is MarkdownBlock.BulletList -> {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        block.items.forEach { item ->
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text("•", color = palette.indigo, fontWeight = FontWeight.Bold)
                                Text(
                                    text = buildInlineAnnotated(item, palette, linkListener),
                                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
                                    color = palette.ink,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
                is MarkdownBlock.OrderedList -> {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        block.items.forEach { (num, item) ->
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    text = num,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = palette.indigo,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    text = buildInlineAnnotated(item, palette, linkListener),
                                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
                                    color = palette.ink,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
                is MarkdownBlock.Quote -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(topEnd = 10.dp, bottomEnd = 10.dp))
                            .background(palette.surfaceVariant)
                            .drawBehind {
                                drawLine(
                                    color = palette.indigo,
                                    start = Offset(0f, 0f),
                                    end = Offset(0f, size.height),
                                    strokeWidth = 3.dp.toPx(),
                                )
                            }
                            .padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 8.dp),
                    ) {
                        Text(
                            text = buildInlineAnnotated(block.lines.joinToString("\n"), palette, linkListener),
                            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 20.sp),
                            color = palette.inkSecondary,
                        )
                    }
                }
                is MarkdownBlock.CodeBlock -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(palette.surfaceVariant)
                            .border(1.dp, palette.line, RoundedCornerShape(10.dp))
                            .horizontalScroll(rememberScrollState())
                            .padding(10.dp),
                    ) {
                        Text(
                            text = block.code,
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 19.sp,
                            ),
                            color = palette.ink,
                        )
                    }
                }
                is MarkdownBlock.Table -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .border(1.dp, palette.line, RoundedCornerShape(10.dp))
                            .horizontalScroll(rememberScrollState()),
                    ) {
                        Row(
                            modifier = Modifier
                                .background(palette.surfaceVariant)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            block.headers.forEach { h ->
                                Text(
                                    text = buildInlineAnnotated(h, palette, linkListener),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = palette.ink,
                                )
                            }
                        }
                        block.rows.forEach { row ->
                            HorizontalDivider(color = palette.line)
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                horizontalArrangement = Arrangement.spacedBy(16.dp),
                            ) {
                                row.forEach { cell ->
                                    Text(
                                        text = buildInlineAnnotated(cell, palette, linkListener),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = palette.inkSecondary,
                                    )
                                }
                            }
                        }
                    }
                }
                MarkdownBlock.Divider -> HorizontalDivider(color = palette.line)
            }
        }
    }
}

private fun buildInlineAnnotated(
    text: String,
    palette: XinjiaPalette,
    linkListener: LinkInteractionListener,
): AnnotatedString {
    val tokens = MarkdownParser.parseInlines(text)
    val linkStyles = TextLinkStyles(
        style = SpanStyle(
            color = palette.indigo,
            fontWeight = FontWeight.Medium,
            textDecoration = TextDecoration.Underline,
        ),
    )
    return buildAnnotatedString {
        for (token in tokens) {
            when (token) {
                is InlineToken.Plain -> append(token.text)
                is InlineToken.Bold -> {
                    pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = palette.ink))
                    append(token.text)
                    pop()
                }
                is InlineToken.Italic -> {
                    pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                    append(token.text)
                    pop()
                }
                is InlineToken.Code -> {
                    pushStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            background = palette.surfaceVariant,
                            color = palette.indigo,
                            fontSize = 12.5.sp,
                        ),
                    )
                    append(" ${token.text} ")
                    pop()
                }
                is InlineToken.Link -> {
                    pushLink(
                        LinkAnnotation.Url(
                            url = token.url,
                            styles = linkStyles,
                            linkInteractionListener = linkListener,
                        ),
                    )
                    append(token.label)
                    pop()
                }
            }
        }
    }
}
