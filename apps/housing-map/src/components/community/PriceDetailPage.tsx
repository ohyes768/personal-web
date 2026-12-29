'use client';

// 小区价格详情页（10-12-community-price-transactions）。
//
// 为什么是查询参数页而不是 /communities/[id]/prices：housing-map 前端
// 2026-11-30 起全量静态导出（next.config.js 的 output:'export'），动态路由段
// 在构建时无法枚举出全部小区 id，线上刷新会 404。`/map/prices?community=…&source=…`
// 同样满足"可分享、可刷新、浏览器返回"，且静态导出无额外成本。
//
// 两条硬约束（来自 task PRD）：
// - 卡片与详情口径必须一致：本页读的是与卡片同一个接口族，不另算一套价格。
// - 旧请求不得覆盖新小区：每次查询带 requestKey，只有当前 key 的响应能落地。

import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchAuctionData, type AuctionHistory, type AuctionRecord } from '../../lib/auction-types';
import { monthLabel } from '../../lib/price-freshness';
import { wanTotal, yuanPerSquareMetre } from '../../lib/price-format';
import { parseSource, SOURCE_LABELS, type PriceSource, type SignedHistory } from '../../lib/price-detail-types';
import { buildDetailUrl, buildMapReturnUrl } from '../../lib/price-detail-links';
import { date, riskLabels, statuses } from './CommunityAuctionHistory';
import { SignedTrendChart } from './SignedTrendChart';
import styles from './PriceDetailPage.module.css';


function Dash() {
  return <span aria-hidden="true">—</span>;
}

// 当前价格依据卡: 签约与挂牌分别标注, 过期签约不混进来。
function ReferenceCard({ reference, historyDeal, highlightMonth }: {
  reference: SignedHistory['reference'];
  historyDeal: SignedHistory['history_deal'];
  highlightMonth?: string | null;
}) {
  if (!reference) {
    return <div className={styles.card}>
      <div className={styles.cardLabel}>当前价格依据</div>
      <div className={styles.cardValue}><Dash /></div>
      <div className={styles.cardMeta}>暂无有效当前价</div>
    </div>;
  }
  const kindLabel = reference.kind === 'signed' ? '签约均价' : '挂牌均价（非成交）';
  const metaLines = [
    reference.kind === 'signed'
      ? `${monthLabel(reference.month) ?? '月份未知'}签约`
      : '挂牌价无成交月份',
    reference.captured_date ? `${reference.captured_date}采集` : '采集时间未知',
  ];
  if (reference.stale) metaLines.push('超过30天未更新');
  if (historyDeal) {
    metaLines.push(`历史参考 ${monthLabel(historyDeal.month) ?? '月份未知'} `
      + `${yuanPerSquareMetre(historyDeal.unit_price_yuan)} 元/㎡`);
  }
  const highlighted = reference.kind === 'signed' && highlightMonth != null
    && reference.month === highlightMonth;
  return <div className={`${styles.card} ${highlighted ? styles.highlight : ''}`}>
    <div className={styles.cardLabel}>{kindLabel}</div>
    <div className={styles.cardValue}>
      {yuanPerSquareMetre(reference.unit_price_yuan)}<small>元/㎡</small>
    </div>
    {metaLines.map(line => <div key={line} className={styles.cardMeta}>{line}</div>)}
  </div>;
}

function SignedView({ data, highlightMonth }: { data: SignedHistory; highlightMonth?: string | null }) {
  // 曲线读的是倒序 records，图上按时间正序画。
  const ascending = useMemo(
    () => [...data.records].sort((a, b) => a.month.localeCompare(b.month)),
    [data.records]);
  return <>
    <div className={styles.summary}>
      <ReferenceCard reference={data.reference} historyDeal={data.history_deal}
        highlightMonth={highlightMonth} />
      <div className={styles.card}>
        <div className={styles.cardLabel}>历史月份</div>
        <div className={styles.cardValue}>{data.available ? data.stats.month_count : <Dash />}<small>个月</small></div>
        <div className={styles.cardMeta}>
          {data.available
            ? `${data.stats.earliest_month} ~ ${data.stats.latest_month}`
            : '暂无历史月度数据'}
        </div>
      </div>
      <div className={styles.card}>
        <div className={styles.cardLabel}>历史中位单价</div>
        <div className={styles.cardValue}>
          {yuanPerSquareMetre(data.stats.median_unit_price_yuan) ?? <Dash />}
          {data.stats.median_unit_price_yuan != null && <small>元/㎡</small>}
        </div>
        <div className={styles.cardMeta}>仅作历史对照，不代表当前价</div>
      </div>
    </div>
    {data.available
      ? <>
        <SignedTrendChart points={ascending} highlightMonth={highlightMonth} />
        <div className={styles.tableWrap}>
          <table>
            <caption className={styles.statusLine}>月度签约均价（最新在前）</caption>
            <thead><tr><th scope="col">月份</th><th scope="col">签约均价</th></tr></thead>
            <tbody>
              {data.records.map(record => <tr key={record.month}
                data-highlight={record.month === highlightMonth ? 'true' : undefined}>
                <th scope="row">{monthLabel(record.month) ?? record.month}</th>
                <td>{yuanPerSquareMetre(record.unit_price_yuan)} 元/㎡</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </>
      : <p className={styles.empty}>
        暂无历史月度数据。当前价格依据见上方卡片
        {data.reference ? '；历史趋势需要至少 2 个月的采集记录才会绘出曲线。' : '。'}
      </p>}
    <details className={styles.notes}>
      <summary>口径说明</summary>
      <p className={styles.note}>
        数据来源：透明售房网小区月度签约均价。普通签约是月度均价，没有逐套成交记录，
        因此这里不提供单套面积与总价；同月多次采集取最新一次。
      </p>
      <p className={styles.note}>
        「当前价格依据」只采用成交月份在 6 个月内的签约价；超过 6 个月的签约归入历史参考，
        不参与当前比价。挂牌价没有成交月份，仅在无有效签约价时作为当前依据并明确标注。
      </p>
    </details>
  </>;
}

// 折价率文案：ratio>0 表示成交低于签约（折价），<0 表示高于签约（溢价）。
function discountText(ratio: number) {
  const pct = Math.round(Math.abs(ratio) * 100);
  return ratio >= 0 ? `−${pct}%` : `+${pct}%`;
}

function AuctionRecordCard({ record, highlighted }: { record: AuctionRecord; highlighted: boolean }) {
  const discount = record.discount;
  const discountTitle = discount
    ? `按 ${discount.signed_month} 签约均价 ${yuanPerSquareMetre(discount.signed_unit_price_yuan)} 元/㎡`
      + `${discount.signed_captured_at ? `（${date(discount.signed_captured_at)}采集）` : ''}折算；`
      + '法拍房与签约均价并非同户型，折价率仅供参考'
    : '成交时点无可比的同月签约均价（分母缺失），不作折价比较';
  const appraisal = record.appraisal_discount;
  return <article className={`${styles.card} ${highlighted ? styles.highlight : ''}`}>
    <div className={styles.cardLabel}>
      {record.round ? `${record.round}拍` : '轮次未知'}
      {' · '}{statuses[record.status] ?? '状态未知'}
      {highlighted && ' · 概况引用'}
    </div>
    <div className={styles.cardValue}>
      {record.deal_unit_price == null
        ? <Dash />
        : <>{yuanPerSquareMetre(record.deal_unit_price)}<small>元/㎡</small></>}
    </div>
    <div className={styles.cardMeta}>
      <div>成交总价 {record.deal_price_yuan == null ? '—' : `${wanTotal(record.deal_price_yuan)}万元`}</div>
      {/* 签约折价（12-14）：分母缺失显示「—」并在悬浮说明原因，不编造 */}
      <div title={discountTitle}>
        签约折价 {discount ? <strong>{discountText(discount.ratio)}</strong> : <Dash />}
        {appraisal && ` · 评估价 ${yuanPerSquareMetre(appraisal.appraisal_unit_price_yuan)} 元/㎡`}
        {appraisal && `（相对评估价 ${appraisal.ratio >= 0 ? '折价' : '溢价'} `
          + `${Math.round(Math.abs(appraisal.ratio) * 100)}%）`}
      </div>
      <div>{record.area_m2 == null ? '面积未知' : `${record.area_m2}㎡`} · 拍卖结束 {date(record.end_at)}</div>
      {record.source_url && <div>来源：来拍辅助数据 · 抓取 {date(record.captured_at)}</div>}
    </div>
    <details className={styles.notes}>
      <summary>房源事实与拍卖过程</summary>
      <dl className={styles.cardMeta}>
        <div>面积来源：{record.area_source ?? '未知'}</div>
        {Object.entries(riskLabels).map(([key, label]) => <div key={key}>{label}：{record.risk_notes?.[key] || '未知'}</div>)}
      </dl>
      {record.identity_warning && <p className={styles.note}>{record.identity_warning}</p>}
      <ol className={styles.note}>
        {record.rounds.map(round => <li key={`${round.source}-${round.auction_id}`}>
          {round.round ? `${round.round}拍` : '轮次未知'} · {statuses[round.status] ?? '状态未知'}
          {' · '}{date(round.end_at)}
          {round.deal_price_yuan != null
            ? ` · 成交 ${wanTotal(round.deal_price_yuan)}万元`
            : round.start_price_yuan != null ? ` · 起拍 ${wanTotal(round.start_price_yuan)}万元` : ''}
        </li>)}
      </ol>
    </details>
  </article>;
}

function AuctionView({ data, highlightRecordId }: {
  data: AuctionHistory;
  highlightRecordId?: string | null;
}) {
  if (!data.available) {
    return <p className={styles.empty}>尚未采集该小区的法拍数据。可返回地图查看其他价格依据。</p>;
  }
  if (!data.records.length) {
    return <p className={styles.empty}>暂无成交记录（当前展示全部历史、全部面积）。</p>;
  }
  return <>
    <div className={styles.warning}>
      来源标记成交，未核验付款或过户。当前为已采集记录，不代表区域全量；未知风险不代表无风险。
    </div>
    <div className={styles.statusLine}>
      成交房源 {data.stats.deal_property_count} 套
      {data.stats.median_unit_price_yuan != null
        && ` · 单价中位数 ${yuanPerSquareMetre(data.stats.median_unit_price_yuan)} 元/㎡`}
      {data.stats.latest_end_at && ` · 最新成交 ${date(data.stats.latest_end_at)}`}
      {data.stats.sample_warning && ` · ${data.stats.sample_warning}`}
    </div>
    {/* 折价概况（12-14）：小区样本 ≥2 才给小区平均，整体口径跨小区、不含流拍 */}
    {(() => {
      const summary = data.discount_summary;
      if (!summary || summary.market_sample_count === 0 || summary.market_avg_ratio == null) return null;
      const region = summary.market_district === '萧山' ? '萧山接壤街道' : '滨江整体';
      const market = `${region}平均${summary.market_avg_ratio >= 0 ? '折价' : '溢价'} `
        + `${Math.round(Math.abs(summary.market_avg_ratio) * 100)}%`
        + `（${summary.market_sample_count} 套成交单价可比样本，不含流拍）`;
      const community = summary.sample_count >= 2 && summary.avg_ratio != null
        ? `；本小区近 ${summary.sample_count} 套平均折价率 `
          + `${Math.round(Math.abs(summary.avg_ratio) * 100)}%`
          + `${summary.avg_ratio < 0 ? '（溢价）' : ''}`
        : summary.sample_count < 2 ? '；本小区折价样本不足 2 套，不给小区结论' : '';
      return <div className={styles.statusLine} title="口径：成交单价可比样本、不含流拍；法拍房与签约均价并非同户型。">{market}{community}</div>;
    })()}
    {data.records.map(record => <AuctionRecordCard key={`${record.source}-${record.auction_id}`}
      record={record}
      highlighted={highlightRecordId != null && record.auction_id === highlightRecordId} />)}
    {data.total > data.records.length && <p className={styles.note}>
      共 {data.total} 套，当前展示最近 {data.records.length} 套。
    </p>}
    <p className={styles.note}>
      采集更新 {date(data.last_run?.finished_at)} · {data.last_run?.complete ? '当次列表遍历完成' : '采集范围尚未完整遍历'}
    </p>
  </>;
}

// 页面主体（纯展示，便于测试渲染）。
export function PriceDetailView({ communityId, communityName, source, highlightMonth,
  highlightRecordId, onSource, onBack, signed, auction, loading, error, onRetry }: {
  communityId: string;
  communityName?: string | null;
  source: PriceSource;
  highlightMonth?: string | null;
  highlightRecordId?: string | null;
  onSource?: (next: PriceSource) => void;
  onBack?: () => void;
  signed?: SignedHistory;
  auction?: AuctionHistory;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const title = communityName || communityId;
  return <main className={styles.page}>
    <header className={styles.header}>
      <div>
        <h1>{title}</h1>
        <div className={styles.headerMeta}>价格详情 · 数据来源：透明售房网 / 来拍辅助数据</div>
      </div>
      {onBack
        ? <button type="button" className={styles.backLink} onClick={onBack}>← 返回地图</button>
        : <a className={styles.backLink} href={buildMapReturnUrl({ communityId, source })}>← 返回地图</a>}
    </header>

    <div className={styles.sourceSwitch} role="group" aria-label="价格来源">
      {(Object.keys(SOURCE_LABELS) as PriceSource[]).map(key => <button key={key} type="button"
        aria-pressed={source === key}
        onClick={() => onSource?.(key)}>{SOURCE_LABELS[key]}</button>)}
    </div>

    {error && <div className={styles.errorBox} role="alert">
      {error}
      {/* R9: 小区不存在时重试必然再 404, 给"去收录"指引而不是无意义的重试按钮 */}
      {error.includes('不在展示名录')
        ? <a href="/map" className={styles.backLink}>回地图，到「小区收录审核」先启动收录采集 →</a>
        : onRetry
          ? <button type="button" onClick={onRetry}>重试</button>
          : onBack && <button type="button" onClick={onBack}>返回地图</button>}
    </div>}
    {loading && <p className={styles.empty} role="status">正在加载价格详情…</p>}

    {!loading && !error && source === 'signed' && (signed
      ? <SignedView data={signed} highlightMonth={highlightMonth} />
      : <p className={styles.empty}>暂无签约数据。</p>)}

    {!loading && !error && source === 'auction' && (auction
      ? <AuctionView data={auction} highlightRecordId={highlightRecordId} />
      : <p className={styles.empty}>暂无法拍数据。</p>)}
  </main>;
}

// 带数据获取的外壳：URL 是唯一真源（刷新/复制链接/浏览器返回都走它）。
// 两种挂载形态:
// - 独立页 /map/prices（默认）: 返回地图是锚点整页导航;
// - 应用内「价格详情」页签: 传 basePath=当前 pathname + onBack 回调，
//   来源切换仍写 URL（pushState），返回由宿主切页签，不整页跳走。
export default function PriceDetailPage({ basePath = '/map/prices', onBack }: {
  basePath?: string;
  onBack?: () => void;
} = {}) {
  const [params, setParams] = useState<{ community: string; source: PriceSource } | null>(null);
  // 结果自带 key：loading 由"结果 key 是否等于当前 key"派生，
  // 这样 effect 里不需要同步 setState（会触发级联渲染），
  // 旧小区/旧来源的响应也天然被 key 不匹配挡掉。
  const [result, setResult] = useState<{
    key: string;
    signed?: SignedHistory;
    auction?: AuctionHistory;
    error?: string;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);

  // 首帧从 location 读取（静态导出没有服务端查询参数，只能用客户端读取）。
  useEffect(() => {
    const read = () => {
      const search = new URLSearchParams(window.location.search);
      setParams({ community: search.get('community') ?? '', source: parseSource(search.get('source')) });
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  const community = params?.community ?? '';
  // R9: Esc 返回地图——与 NewHouseDetail 同款, 页签页也响应键盘退出
  // R10: 页面上开着弹框时先关弹框, 不让一次 Esc 同时退两层
  useEffect(() => {
    if (!onBack) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.community-popup,[role="dialog"]')) return;
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack]);
  // 首帧(未读 URL 前)与缺参时同为签约优先, 与 parseSource 的兜底一致。
  const source = params?.source ?? 'signed';
  // 缺少小区参数是使用错误，不是加载中：直接派生，不用 effect 去写状态。
  const missingCommunity = params !== null && community === '';
  // F2: 独立页(/map/prices)没有小区参数是死胡同——没有返回入口、重试也没意义。
  // 直接送回地图首页，别把用户晾在空页上。应用内页签(onBack)不走这里，
  // 由宿主给"返回地图"按钮兜底。
  useEffect(() => {
    if (missingCommunity && !onBack && typeof window !== 'undefined') {
      window.location.replace('/map');
    }
  }, [missingCommunity, onBack]);
  const key = `${community}/${source}/${attempt}`;

  useEffect(() => {
    if (!community) return;
    const controller = new AbortController();
    const path = source === 'signed'
      ? `communities/${encodeURIComponent(community)}/signed-history`
      : `communities/${encodeURIComponent(community)}/auction-history?period=all&area_band=all&page=1&page_size=50`;
    fetchAuctionData<SignedHistory | AuctionHistory>(path, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        setResult(source === 'signed'
          ? { key, signed: data as SignedHistory }
          : { key, auction: data as AuctionHistory });
      })
      .catch((requestError: Error) => {
        if (controller.signal.aborted) return;
        setResult({ key, error: requestError.message || '价格详情暂时不可用' });
      });
    return () => controller.abort();
  }, [community, source, attempt, key]);

  const switchSource = useCallback((next: PriceSource) => {
    // 事件回调里读 URL 是安全的（react-hooks 允许）; 保留 month/record,
    // 否则切来源会丢掉"概况引用月份/记录"的高亮。
    const current = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const url = buildDetailUrl(community, next, {
      month: current?.get('month'),
      record: current?.get('record'),
    }, basePath);
    window.history.pushState({}, '', url);
    setParams({ community, source: next });
  }, [community, basePath]);

  const search = params && typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const highlightMonth = search?.get('month') ?? null;
  const highlightRecordId = search?.get('record') ?? null;
  const current = result?.key === key ? result : null;
  const loading = !missingCommunity && current === null;

  return <PriceDetailView
    communityId={community}
    communityName={current?.signed?.community_name ?? current?.auction?.community_name ?? null}
    source={source}
    highlightMonth={highlightMonth}
    highlightRecordId={highlightRecordId}
    onSource={switchSource}
    onBack={onBack}
    signed={current?.signed}
    auction={current?.auction}
    loading={loading}
    error={missingCommunity ? '缺少小区参数，请从地图上的小区卡片进入。' : current?.error ?? null}
    onRetry={() => setAttempt(value => value + 1)}
  />;
}
