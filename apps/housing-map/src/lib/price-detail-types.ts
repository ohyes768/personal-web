// 签约价月度序列（价格详情页）契约，对齐后端
// `GET /api/communities/{id}/signed-history` 与
// `GET /api/communities/{id}/auction-history`。
//
// 缺失一律 null，不编造字段；kind 明确区分签约与挂牌，两者不可混排。

export interface SignedPricePoint {
  month: string;              // "YYYY-MM"；后端已保证只含合法月份
  unit_price_yuan: number;    // 整数元/㎡
}

export interface SignedPriceReference {
  kind: 'signed' | 'listing'; // listing 是挂牌兜底，必须如实标注
  unit_price_yuan: number;
  month: string | null;       // 挂牌价没有成交月份概念，恒为 null
  captured_at: string | null;
  captured_date: string | null;
  source_url: string | null;
  stale: boolean;             // 超过 30 天未成功更新
}

export interface SignedHistory {
  community_id: string;
  community_name: string | null; // 后端按台账补出；页面标题用它而不是裸 id
  available: boolean;         // false = 采集过但没有任何有效月度签约点
  as_of: string;
  reference: SignedPriceReference | null;
  history_deal: Omit<SignedPriceReference, 'kind'> | null; // 过期签约，仅历史参考
  records: SignedPricePoint[];
  stats: {
    month_count: number;
    latest_month: string | null;
    earliest_month: string | null;
    median_unit_price_yuan: number | null;
  };
}

// 按钮顺序即渲染顺序: 普约在前, 法拍在后 (用户习惯签约价优先)。
export const SOURCE_LABELS = { signed: '普通签约', auction: '法拍成交' } as const;
export type PriceSource = keyof typeof SOURCE_LABELS;

// 来源参数: 缺失/非法一律回退普通签约（签约价优先的用户习惯），
// 只有显式 source=auction 才打开法拍视图。
export function parseSource(value: string | null): PriceSource {
  return value === 'auction' ? 'auction' : 'signed';
}
