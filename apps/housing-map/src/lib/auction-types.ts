export type AuctionPeriod = '12m' | '24m' | 'all';
export type AuctionAreaBand = 'all' | 'lt90' | '90to144' | 'gte144';
export interface AuctionRound {
  source: string;
  auction_id: string;
  asset_id?: string | null;
  title: string;
  area_m2: number | null;
  area_source?: string | null;
  round: number | null;
  status: string;
  deal_price_yuan: number | null;
  start_price_yuan?: number | null;
  deal_unit_price: number | null;
  end_at: string | null;
  captured_at?: string;
  risk_notes?: Record<string, string>;
  source_url?: string | null;
  original_url?: string | null;
  identity_warning?: string | null;
}
export interface AuctionRecord extends AuctionRound {
  rounds: AuctionRound[];
  // 签约折价（12-14）：分母缺失为 null，前端显示「—」并注明原因，不编造
  discount?: SignedDiscount | null;
  // 评估价折价（12-14）：与签约折价独立计算、分开展示，不混算
  appraisal_discount?: AppraisalDiscount | null;
}
export interface SignedDiscount {
  ratio: number;             // 1 − 成交单价 ÷ 同小区同月签约均价
  signed_month: string;      // 分母所属月份
  signed_captured_at: string | null;
  signed_unit_price_yuan: number;
}
export interface AppraisalDiscount {
  ratio: number;             // 1 − 成交单价 ÷ 评估单价
  appraisal_unit_price_yuan: number;
}
export interface DiscountSummary {
  sample_count: number;      // 小区层成交单价可比样本数
  avg_ratio: number | null;  // 小区层平均折价率
  market_district?: '滨江' | '萧山';
  market_sample_count: number; // 同区跨小区样本数
  market_avg_ratio: number | null;
}
export interface AuctionHistory {
  community_id?: string;
  community_name?: string | null; // 后端按台账补出；标题用它而不是裸 id
  available: boolean;
  last_run: { complete: boolean; finished_at: string } | null;
  source: string;
  as_of: string;
  stats: {
    deal_property_count: number;
    unit_price_sample_count: number;
    median_unit_price_yuan: number | null;
    min_unit_price_yuan: number | null;
    max_unit_price_yuan: number | null;
    latest_end_at: string | null;
    sample_warning: string | null;
  };
  discount_summary?: DiscountSummary | null;
  records: AuctionRecord[];
  total: number;
  page: number;
  page_size: number;
}
export interface AuctionSummary {
  available: boolean;
  counts: Record<string, number>;
}
export interface AuctionListRecord extends AuctionRound {
  district?: string;
  coverage_street?: string | null;
  address?: string | null;
  start_at?: string | null;
  appraisal_price_yuan?: number | null;
  community_name?: string | null;
  community_id: string | null;
  community_display_name: string | null;
  association_status: 'matched' | 'unmatched';
  source_status?: string;
}
export interface AuctionListData {
  available: boolean;
  records: AuctionListRecord[];
  overall_total: number;
  total: number;
  page: number;
  page_size: number;
  last_run: { complete: boolean; finished_at: string } | null;
}
export async function fetchAuctionData<T>(path: string, signal?: AbortSignal, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/map/${path}`, { ...options, signal });
  const payload = await response.json();
  if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : '法拍数据暂时不可用');
  if (!payload.success || !('data' in payload)) throw new Error('法拍数据响应异常');
  return payload.data;
}
