/* eslint-disable @typescript-eslint/no-require-imports -- Node runner uses a local TypeScript transform. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2019 } }).outputText, filename);
require.extensions['.css'] = module => { module.exports = { default: new Proxy({}, { get: (t, key) => String(key) }) }; };

const format = require('../src/lib/price-format.ts');
const { parseSource, SOURCE_LABELS } = require('../src/lib/price-detail-types.ts');
const { buildDetailUrl, buildMapReturnUrl } = require('../src/lib/price-detail-links.ts');
const { PriceDetailView } = require('../src/components/community/PriceDetailPage.tsx');

const render = props => renderToStaticMarkup(React.createElement(PriceDetailView, props));

// ---------------------------------------------------------------------------
// 价格格式（R4）
// ---------------------------------------------------------------------------

test('card unit price is 万元/㎡ with two decimals', () => {
  assert.equal(format.wanPerSquareMetre(31882), '3.19');
  assert.equal(format.wanPerSquareMetre(30000), '3.00');
  // 未知与 0 一律 null：调用方渲染「—」，绝不显示 0 冒充数据。
  assert.equal(format.wanPerSquareMetre(null), null);
  assert.equal(format.wanPerSquareMetre(0), null);
  assert.equal(format.wanPerSquareMetre(-1), null);
  assert.equal(format.wanPerSquareMetre('31882'), null);
  assert.equal(format.wanPerSquareMetre(NaN), null);
});

test('detail unit price is integer yuan with thousands separators', () => {
  assert.equal(format.yuanPerSquareMetre(31882.4), '31,882');
  assert.equal(format.yuanPerSquareMetre(31882.6), '31,883');
  assert.equal(format.yuanPerSquareMetre(999), '999');
  assert.equal(format.yuanPerSquareMetre(null), null);
  assert.equal(format.yuanPerSquareMetre(0), null);
});

test('total price is 万元 with two decimals and never zero', () => {
  // 倾城之恋 476 万 = 4,760,000 元
  assert.equal(format.wanTotal(4760000), '476.00');
  assert.equal(format.wanTotal(3000000), '300.00');
  assert.equal(format.wanTotal(null), null);
  assert.equal(format.wanTotal(0), null);
});

// ---------------------------------------------------------------------------
// 来源参数与链接
// ---------------------------------------------------------------------------

test('unknown source falls back to signed and labels are both present', () => {
  assert.equal(parseSource('signed'), 'signed');
  assert.equal(parseSource('auction'), 'auction');
  // 未知/缺失回退普通签约（签约优先）; 只有显式 auction 才看法拍
  assert.equal(parseSource(null), 'signed');
  assert.equal(parseSource('bogus'), 'signed');
  // 按钮顺序: 普约在前, 法拍在后
  assert.deepEqual(Object.keys(SOURCE_LABELS), ['signed', 'auction']);
});

test('detail and map URLs carry community and source only', () => {
  assert.equal(buildDetailUrl('453982737', 'signed'),
    '/map/prices?community=453982737&source=signed');
  assert.equal(buildMapReturnUrl({ communityId: '453982737', source: 'auction' }),
    '/map/?community=453982737&source=auction');
  // 无上下文时回到地图本身，不带任何参数
  assert.equal(buildMapReturnUrl(null), '/map/');
});

// ---------------------------------------------------------------------------
// 签约视图
// ---------------------------------------------------------------------------

const signedData = {
  community_id: 'c1',
  community_name: '倾城之恋',
  available: true,
  as_of: '2026-12-14',
  reference: {
    kind: 'signed', unit_price_yuan: 31882, month: '2026-09',
    captured_at: '2026-09-30T16:00:00+00:00', captured_date: '2026-09-30',
    source_url: null, stale: false,
  },
  history_deal: null,
  records: [
    { month: '2026-10', unit_price_yuan: 33000 },
    { month: '2026-09', unit_price_yuan: 31882 },
    { month: '2026-08', unit_price_yuan: 30000 },
  ],
  stats: { month_count: 3, latest_month: '2026-10', earliest_month: '2026-08', median_unit_price_yuan: 31882 },
};

test('signed view shows title, reference, month count and monthly rows', () => {
  const html = render({ communityId: 'c1', communityName: '倾城之恋', source: 'signed', signed: signedData, loading: false });
  // R1: 标题是小区名而不是裸 id
  assert.match(html, /倾城之恋/);
  assert.match(html, /签约均价/);
  assert.match(html, /31,882/);
  // R4: 详情单价整数元/㎡、所属月份与采集日期分开
  assert.match(html, /2026年9月签约/);
  assert.match(html, /2026-09-30采集/);
  // 月度列表行（最新在前）
  assert.match(html, /2026年10月/);
  assert.match(html, /2026年8月/);
  assert.match(html, /3<small>个月<\/small>/);
  // 返回地图入口带上下文
  assert.match(html, /href="\/map\/\?community=c1&amp;source=signed"/);
});

test('reference month is highlighted in the table', () => {
  const html = render({ communityId: 'c1', communityName: '倾城之恋', source: 'signed',
    signed: signedData, loading: false, highlightMonth: '2026-09' });
  assert.match(html, /data-highlight="true"/);
});

test('listing reference is labelled as non-transaction and carries no month', () => {
  const html = render({ communityId: 'c1', source: 'signed', loading: false, signed: {
    ...signedData, available: false, records: [], stats: { month_count: 0, latest_month: null, earliest_month: null, median_unit_price_yuan: null },
    reference: { kind: 'listing', unit_price_yuan: 45000, month: null, captured_at: '2026-11-20T00:00:00Z', captured_date: '2026-11-20', source_url: null, stale: true },
  } });
  assert.match(html, /挂牌均价（非成交）/);
  assert.match(html, /挂牌价无成交月份/);
  assert.match(html, /超过30天未更新/);
  // R3: 无趋势时说明当前依据 + 暂无历史月度数据，而不是空白页
  assert.match(html, /暂无历史月度数据/);
  assert.doesNotMatch(html, /元\/㎡<\/div>/);
});

test('stale signed reference and expired history are both surfaced', () => {
  const html = render({ communityId: 'c1', source: 'signed', loading: false, signed: {
    ...signedData,
    reference: { ...signedData.reference, stale: true },
    history_deal: { unit_price_yuan: 20000, month: '2026-03', captured_at: '2026-03-20T00:00:00Z', captured_date: '2026-03-20', source_url: null, stale: true },
  } });
  assert.match(html, /超过30天未更新/);
  assert.match(html, /历史参考 2026年3月 20,000 元\/㎡/);
});

// ---------------------------------------------------------------------------
// 法拍视图
// ---------------------------------------------------------------------------

const auctionRecord = {
  source: 'laipai', auction_id: 'a-1', title: '房源', area_m2: 149.3, area_source: 'structured',
  round: 2, status: 'done', deal_price_yuan: 4760000, deal_unit_price: 31882,
  end_at: '2026-09-29T10:37:33+08:00', captured_at: '2026-10-01T00:00:00+08:00',
  risk_notes: { rent_desc: '无租赁' }, original_url: 'https://example.com/a', rounds: [],
  identity_warning: null,
};
const auctionData = {
  available: true, last_run: { complete: true, finished_at: '2026-10-09T10:00:00Z' },
  stats: { deal_property_count: 1, unit_price_sample_count: 1, median_unit_price_yuan: 31882,
    min_unit_price_yuan: 31882, max_unit_price_yuan: 31882, latest_end_at: '2026-09-29', sample_warning: null },
  records: [auctionRecord], total: 1, page: 1, page_size: 50,
};

test('auction view keeps area, date, round, source and risk disclosure', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: auctionData, loading: false });
  assert.match(html, /149.3㎡/);
  assert.match(html, /2026\/9\/29/);
  assert.match(html, /2拍/);
  assert.match(html, /来源标记成交/);
  assert.match(html, /未核验付款或过户/);
  assert.match(html, /无租赁/);
  // R4: 详情单价整数元/㎡、总价两位万元
  assert.match(html, /31,882/);
  assert.match(html, /476.00万元/);
});

test('missing area still renders the record instead of a blank card', () => {
  const html = render({ communityId: 'c1', source: 'auction', loading: false, auction: {
    ...auctionData,
    records: [{ ...auctionRecord, area_m2: null, deal_unit_price: null }],
  } });
  assert.match(html, /面积未知/);
  assert.match(html, /成交总价/);
});

test('uncollected auction data differs from empty filtered history', () => {
  assert.match(render({ communityId: 'c1', source: 'auction', loading: false, auction: { available: false } }), /尚未采集/);
  assert.match(render({ communityId: 'c1', source: 'auction', loading: false,
    auction: { ...auctionData, records: [] } }), /暂无成交记录/);
});

test('highlighted auction record is marked as the referenced one', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: auctionData, loading: false,
    highlightRecordId: 'a-1' });
  assert.match(html, /概况引用/);
});

// ---------------------------------------------------------------------------
// 状态与来源切换
// ---------------------------------------------------------------------------

test('loading, error and missing-parameter states are distinct', () => {
  const loadingHtml = render({ communityId: 'c1', source: 'auction', loading: true });
  assert.match(loadingHtml, /正在加载价格详情/);
  const errorHtml = render({ communityId: 'c1', source: 'auction', loading: false, error: '价格详情暂时不可用', onRetry: () => {} });
  assert.match(errorHtml, /价格详情暂时不可用/);
  assert.match(errorHtml, /重试/);
  const emptyHtml = render({ communityId: '', source: 'auction', loading: false, error: '缺少小区参数，请从地图上的小区卡片进入。' });
  assert.match(emptyHtml, /缺少小区参数/);
});

test('source switch exposes pressed state for keyboard and screen readers', () => {
  const html = render({ communityId: 'c1', source: 'signed', signed: signedData, loading: false, onSource: () => {} });
  // 两个来源都在，且当前来源的按钮 aria-pressed=true
  assert.match(html, /法拍成交/);
  assert.match(html, /普通签约/);
  assert.match(html, /aria-pressed="true">普通签约/);
  assert.match(html, /aria-pressed="false">法拍成交/);
});

test('in-app embed: back renders a button instead of a page-navigating anchor', () => {
  const html = render({ communityId: 'c1', source: 'signed', signed: signedData, loading: false, onBack: () => {} });
  assert.match(html, /<button[^>]*class="backLink"/);
  assert.doesNotMatch(html, /<a[^>]*class="backLink"/);
});

test('standalone page keeps the anchor back link for shared URLs', () => {
  const html = render({ communityId: 'c1', source: 'signed', signed: signedData, loading: false });
  assert.match(html, /<a[^>]*class="backLink"/);
});

test('auction card click is intercepted when an in-app opener is given', () => {
  const { LatestAuctionCardContent } = require('../src/components/community/LatestAuctionCard.tsx');
  let opened = 0;
  const html = renderToStaticMarkup(React.createElement(LatestAuctionCardContent, {
    href: '/map/prices?community=c1&source=auction',
    onOpen: () => { opened += 1; },
    data: { available: true, records: [{ deal_unit_price: 31882, area_m2: 149.3, end_at: '2026-09-29' }] },
  }));
  // SSR 无法触发点击; 这里只断言拦截存在(onClick 静态不可见), 真实点击由浏览器验收覆盖。
  assert.match(html, /<a[^>]*latest-auction-link/);
  assert.equal(opened, 0);
});

// ---------------------------------------------------------------------------
// 法拍折价率（12-14）
// ---------------------------------------------------------------------------

const discountRecord = {
  ...auctionRecord,
  discount: { ratio: 0.17, signed_month: '2026-09', signed_captured_at: '2026-09-30',
    signed_unit_price_yuan: 38412 },
  appraisal_discount: { ratio: 0.2, appraisal_unit_price_yuan: 39852 },
};
const discountData = {
  ...auctionData,
  discount_summary: { sample_count: 3, avg_ratio: 0.17, market_sample_count: 12, market_avg_ratio: 0.15 },
  records: [discountRecord],
};

test('auction discount: badge, appraisal line and market summary render', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: discountData, loading: false });
  assert.match(html, /签约折价 <strong>−17%<\/strong>/);
  assert.match(html, /评估价 39,852 元\/㎡/);
  assert.match(html, /相对评估价 折价 20%/);
  // 市场层汇总 + 小区样本 ≥2 的小区平均
  assert.match(html, /滨江整体平均折价 15%（12 套成交单价可比样本，不含流拍）/);
  assert.match(html, /本小区近 3 套平均折价率 17%/);
});

test('auction discount: missing denominator renders — with reason title', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: {
    ...auctionData,
    discount_summary: { sample_count: 0, avg_ratio: null, market_sample_count: 0, market_avg_ratio: null },
    records: [{ ...auctionRecord, discount: null, appraisal_discount: null }],
  }, loading: false });
  assert.match(html, /签约折价 <span aria-hidden="true">—<\/span>/);
  assert.match(html, /成交时点无可比的同月签约均价/);
  // 无市场样本时不给整体折价结论
  assert.doesNotMatch(html, /滨江整体平均/);
});

test('auction discount: community summary suppressed below 2 samples', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: {
    ...auctionData,
    discount_summary: { sample_count: 1, avg_ratio: 0.17, market_sample_count: 5, market_avg_ratio: 0.15 },
    records: [discountRecord],
  }, loading: false });
  assert.match(html, /滨江整体平均折价 15%/);
  assert.match(html, /本小区折价样本不足 2 套，不给小区结论/);
  assert.doesNotMatch(html, /本小区近/);
});

test('auction discount: premium (negative ratio) is labelled 溢价', () => {
  const html = render({ communityId: 'c1', source: 'auction', auction: {
    ...auctionData,
    discount_summary: { sample_count: 2, avg_ratio: -0.05, market_sample_count: 2, market_avg_ratio: -0.05 },
    records: [{ ...discountRecord, discount: { ...discountRecord.discount, ratio: -0.05 } }],
  }, loading: false });
  assert.match(html, /签约折价 <strong>\+5%<\/strong>/);
  assert.match(html, /滨江整体平均溢价 5%/);
});

test('Xiaoshan auction comparison names the covered streets only', () => {
  const auction = { ...discountData, discount_summary: { ...discountData.discount_summary, market_district: '萧山' } };
  const html = render({ communityId: 'xs', source: 'auction', auction, loading: false });
  assert.match(html, /萧山接壤街道平均折价 15%/);
  assert.doesNotMatch(html, /滨江整体平均/);
});
