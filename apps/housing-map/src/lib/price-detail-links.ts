// 价格详情页与地图页之间的链接构造（纯函数，无副作用、不依赖组件）。
//
// 单独成文件是为了让卡片组件只依赖这一小段链接逻辑，不必引入整个详情页
// 组件（含图表与 CSS module）；页面与卡片共用同一份 URL 规则，避免两边
// 拼出不同的参数名。

import type { PriceSource } from './price-detail-types';

const BASE_PATH = '/map';

// 地图页的返回上下文: 只保存"哪个小区、从哪个来源来的"，不传价格。
// 价格一律由详情页重新查询，避免 URL 里带过期数字。
export interface MapReturnState {
  communityId: string;
  source: PriceSource;
}

export function buildDetailUrl(communityId: string, source: PriceSource, options: {
  month?: string | null;
  record?: string | null;
} = {}, basePath = '/map/prices'): string {
  const params = new URLSearchParams({ community: communityId, source });
  // month/record 只用于"突出显示卡片引用的那一条"，缺失时不出现在 URL 里。
  if (options.month) params.set('month', options.month);
  if (options.record) params.set('record', options.record);
  // basePath 可替换: 应用内页签用当前 pathname（如 /map/），独立分享页用默认值。
  return `${basePath}?${params.toString()}`;
}

export function buildMapReturnUrl(state: MapReturnState | null): string {
  const params = new URLSearchParams();
  if (state) {
    params.set('community', state.communityId);
    params.set('source', state.source);
  }
  const query = params.toString();
  return `${BASE_PATH}/${query ? `?${query}` : ''}`;
}
