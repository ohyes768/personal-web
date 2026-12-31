package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.messages.MessageFormatting
import cn.duomi77.clipboardsync.messages.MessageSummary
import cn.duomi77.clipboardsync.ui.InlineToken
import cn.duomi77.clipboardsync.ui.MarkdownBlock
import cn.duomi77.clipboardsync.ui.MarkdownParser
import cn.duomi77.clipboardsync.ui.SmartLinkResolver
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

class MarkdownParserTest {
    @Test fun parsesShortNotificationMarkdownBlocks() {
        val md = """
            ## 今日概览
            **科创板**开放申购，详情见 [上交所](https://www.sse.com.cn)

            - 代码：`787xxx`
            - 价格：28.40 元

            > 折价安全边际较好

            | 类别 | 占比 |
            | --- | --- |
            | 红利 | 45% |
            | 现金 | 18% |
        """.trimIndent()

        val blocks = MarkdownParser.parseBlocks(md)
        assertEquals(5, blocks.size)
        assertEquals(MarkdownBlock.Heading(2, "今日概览"), blocks[0])
        assertTrue(blocks[1] is MarkdownBlock.Paragraph)
        assertEquals(MarkdownBlock.BulletList(listOf("代码：`787xxx`", "价格：28.40 元")), blocks[2])
        assertEquals(MarkdownBlock.Quote(listOf("折价安全边际较好")), blocks[3])
        assertEquals(
            MarkdownBlock.Table(
                headers = listOf("类别", "占比"),
                rows = listOf(listOf("红利", "45%"), listOf("现金", "18%")),
            ),
            blocks[4],
        )
    }

    @Test fun parsesInlineFormattingAndBareLinks() {
        val tokens = MarkdownParser.parseInlines("查看 **报告** 与 `code`：https://example.com/a。")
        assertEquals(
            listOf(
                InlineToken.Plain("查看 "),
                InlineToken.Bold("报告"),
                InlineToken.Plain(" 与 "),
                InlineToken.Code("code"),
                InlineToken.Plain("："),
                InlineToken.Link("https://example.com/a", "https://example.com/a"),
                InlineToken.Plain("。"),
            ),
            tokens,
        )
    }

    @Test fun stripsMarkdownForSummaryAndFormatsRelativeTime() {
        val summary = MessageSummary.fromBody("## 标题\n- **重点** [链接](https://a.test) `v1`")
        assertEquals("标题 重点 链接 v1", summary)

        val now = Instant.parse("2026-12-30T10:00:00Z").toEpochMilli()
        val sameDay = Instant.parse("2026-12-30T08:30:00Z").toEpochMilli()
        val yesterday = Instant.parse("2026-12-29T20:15:00Z").toEpochMilli()
        val older = Instant.parse("2026-12-26T09:05:00Z").toEpochMilli()

        assertEquals("08:30", MessageFormatting.formatListTime(sameDay, now, ZoneOffset.UTC))
        assertEquals("昨天 20:15", MessageFormatting.formatListTime(yesterday, now, ZoneOffset.UTC))
        assertEquals("12/26 09:05", MessageFormatting.formatListTime(older, now, ZoneOffset.UTC))
        assertEquals("7 天后自动清理", MessageFormatting.remainingDaysLabel(sameDay, now, zoneId = ZoneOffset.UTC))
        assertEquals("3 天后自动清理", MessageFormatting.remainingDaysLabel(older, now, zoneId = ZoneOffset.UTC))
    }

    @Test fun parsesCustomSchemeLinksAndResolvesDamaiAppDeepLink() {
        val tokens = MarkdownParser.parseInlines("直达 [大麦](damai://projectdetail?id=123)")
        assertEquals(
            listOf(
                InlineToken.Plain("直达 "),
                InlineToken.Link("大麦", "damai://projectdetail?id=123"),
            ),
            tokens,
        )

        assertEquals(
            listOf(
                "damai://V1/ProjectPage?id=1105638806714&itemId=1105638806714",
                "https://detail.damai.cn/item.htm?id=1105638806714",
            ),
            SmartLinkResolver.resolveLaunchUrls("https://detail.damai.cn/item.htm?id=1105638806714"),
        )
        assertEquals(
            listOf(
                "damai://V1/ProjectPage?id=1105638806714&itemId=1105638806714",
                "https://m.damai.cn/damai/detail/item.html?itemId=1105638806714",
            ),
            SmartLinkResolver.resolveLaunchUrls("https://m.damai.cn/damai/detail/item.html?itemId=1105638806714"),
        )
        assertEquals(
            listOf("https://example.com/a"),
            SmartLinkResolver.resolveLaunchUrls("https://example.com/a"),
        )
    }
}
