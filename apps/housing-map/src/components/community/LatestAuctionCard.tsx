'use client';

import { useEffect, useState } from 'react';
import { fetchAuctionData, type AuctionHistory } from '../../lib/auction-types';
import { buildDetailUrl } from '../../lib/price-detail-links';
import { wanPerSquareMetre } from '../../lib/price-format';
import { date } from './CommunityAuctionHistory';

export function LatestAuctionCardContent({ data, loading, error, href }: { data?: AuctionHistory; loading?: boolean; error?: boolean; href?: string }) {
  const latest = data?.available ? data.records[0] : undefined;
  const price = latest?.deal_unit_price;
  // R4: 卡片单价统一万元/㎡ 两位小数，与详情页共用同一格式化实现。
  const wan = wanPerSquareMetre(price);
  const value = wan != null ? `${wan}万` : '—';
  const note = loading ? '加载中…' : error ? '暂时不可用' : !data?.available ? '尚未采集' : !latest ? '暂无成交' : `${date(latest.end_at)} · ${latest.area_m2 == null ? '面积未知' : `${latest.area_m2}㎡`}`;
  // 有记录即可进入详情；缺面积但仍有记录同样要能查看（R2 不回退到更早有单价的记录）。
  const linkable = Boolean(href && data?.available && latest);
  const body = <>
    <div className="stat-label">最近法拍成交</div>
    <div className="stat-value">{value}<span className="latest-auction-unit">{price != null ? '/㎡' : ''}</span></div>
  </>;
  const title = `已采集记录中最近一套的成交单价，来源标记成交，未核验付款或过户；${note}`;
  if (!linkable) {
    return <div className="stat-cell latest-auction-card" aria-label="最近法拍成交" title={title}>{body}</div>;
  }
  return <a className="stat-cell latest-auction-card latest-auction-link" href={href}
    aria-label={`最近法拍成交 ${value}${price != null ? '/㎡' : ''}，查看全部法拍成交记录`} title={`${title}；点击查看全部历史成交记录`}>
    {body}
    <span className="latest-auction-hint" aria-hidden="true">查看全部 ›</span>
  </a>;
}

export default function LatestAuctionCard({ communityId, refreshVersion }: { communityId: string; refreshVersion: number }) {
  const [state, setState] = useState<{ key: string; data?: AuctionHistory; error?: boolean } | null>(null);
  const key = `${communityId}/${refreshVersion}`;
  useEffect(() => {
    const controller = new AbortController();
    fetchAuctionData<AuctionHistory>(`communities/${encodeURIComponent(communityId)}/auction-history?period=all&area_band=all&page=1&page_size=1`, controller.signal)
      .then(data => { if (!controller.signal.aborted) setState({ key, data }); })
      .catch(() => { if (!controller.signal.aborted) setState({ key, error: true }); });
    return () => controller.abort();
  }, [communityId, refreshVersion, key]);
  const current = state?.key === key ? state : null;
  return <LatestAuctionCardContent data={current?.data} loading={!current} error={current?.error}
    href={buildDetailUrl(communityId, 'auction')} />
}
