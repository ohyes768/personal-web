/**
 * 费率明细行（fund-select 复用）
 *
 * 数据源：FundDetail.fees（后端 FundFees ORM 字段映射）
 * RowDetailDrawer（股票）+ RowDetailDrawerBond（债基）共用
 */
import type { FundFees } from './types';

export interface FeeRow {
  key: keyof FundFees;
  label: string;
  suffix?: string;
}

export const FEE_ROWS: FeeRow[] = [
  { key: 'fee_buy_small',   label: '申购费(小额档)' },
  { key: 'fee_redeem_lt7d',  label: '赎回 <7天' },
  { key: 'fee_redeem_7d_1y', label: '赎回 7天~1年' },
  { key: 'fee_redeem_ge1y',  label: '赎回 ≥1年' },
  { key: 'fee_redeem_ge7d',  label: '赎回 ≥7天' },
  { key: 'fee_mgmt',         label: '管理费',     suffix: '/年' },
  { key: 'fee_custody',      label: '托管费',     suffix: '/年' },
  { key: 'fee_service',      label: '销售服务费', suffix: '/年' },
];

/** 赎回费率字段（顺序 = 持有期从短到长，构成非重叠阶梯） */
const REDEEM_KEYS = ['fee_redeem_lt7d', 'fee_redeem_7d_1y', 'fee_redeem_ge1y', 'fee_redeem_ge7d'] as const;

/** 调用方只需传赎回相关字段（两个抽屉的 detail.fees 都是 FundFees | null） */
export type FeeRowsFees = Pick<FundFees, (typeof REDEEM_KEYS)[number]> | null | undefined;

/**
 * F3：按实际费率过滤展示行。
 * 基金公告只有两档（<7天 / ≥7天）或三档（<7天 / 7天~1年 / ≥1年），字段空 ≠ 没采集到：
 * 把空的赎回档从表里去掉，表上就是干净的非重叠阶梯（≥7天 与 7天~1年 不再并列）。
 * 管理费/托管费/服务费保留 '-'（空 = 未披露，需要可见）。
 */
export function getVisibleFeeRows(fees: FeeRowsFees): FeeRow[] {
  if (!fees) return FEE_ROWS;
  const hasRedemption = REDEEM_KEYS.some(k => fees[k] != null);
  if (!hasRedemption) return FEE_ROWS;
  return FEE_ROWS.filter(row => !REDEEM_KEYS.includes(row.key as (typeof REDEEM_KEYS)[number]) || fees[row.key as (typeof REDEEM_KEYS)[number]] != null);
}
