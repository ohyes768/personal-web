/**
 * ReportAgeBadge — 报告年龄徽章（评级/估值报告共用）
 *
 * 报告是按当时价格生成的，越老参考价值越低。徽章按评估日期距今分三档着色：
 *   ≤30 天   灰色「评估 2026-12-12」
 *   30–90 天 黄色「… · 已 2 个月」
 *   >90 天   红色「… · 已 7 个月 ⚠」（提示该重新评估）
 * 与一眼财经手机速览的年龄分档口径一致（30/90 天阈值）。
 */

interface ReportAgeBadgeProps {
  date: string | null | undefined;
  /** 时间字段的中文名（如「评估」「截止」），默认「评估」 */
  label?: string;
}

function ageInfo(date: string | null | undefined): { days: number; text: string } | null {
  if (!date) return null;
  const t = Date.parse(date);
  if (!Number.isFinite(t)) return null;
  const days = Math.max(0, Math.floor((Date.now() - t) / 86400000));
  if (days <= 30) return { days, text: '' };
  const months = Math.max(1, Math.round(days / 30.4));
  return { days, text: `已 ${months} 个月${days > 90 ? ' ⚠' : ''}` };
}

export function ReportAgeBadge({ date, label = '评估' }: ReportAgeBadgeProps) {
  const info = ageInfo(date);
  if (!date || !info) return null;
  const fmt = date.slice(0, 10);
  const color = info.days > 90 ? '#c0564a' : info.days > 30 ? '#b47a0a' : 'inherit';
  const bold = info.days > 30;
  return (
    <span style={{ color, fontWeight: bold ? 700 : 400, fontSize: 14 }}>
      {label} {fmt}
      {info.text ? ` · ${info.text}` : ''}
    </span>
  );
}
