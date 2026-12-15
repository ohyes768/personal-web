/* eslint-disable @typescript-eslint/no-require-imports -- Node tests use a local TypeScript transform. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
test('card shows latest sale instead of median', () => {
  const { LatestAuctionCardContent } = require('../src/components/community/LatestAuctionCard.tsx');
  const html = renderToStaticMarkup(React.createElement(LatestAuctionCardContent, { data: {
    available: true, records: [{ deal_unit_price: 31882, area_m2: 149.3, end_at: '2026-09-29T10:37:33+08:00' }],
    stats: { median_unit_price_yuan: 40000 }
  } }));
  assert.match(html, /最近法拍成交/);
  assert.match(html, /3.19万/);
  assert.match(html, /2026\/9\/29/);
  assert.match(html, /149.3㎡/);
  assert.doesNotMatch(html, /latest-auction-note/);
  // 单价与面积只在 title 之外的可见文本里出现一次，避免重复播报
  assert.doesNotMatch(html.replace(/ title="[^"]*"/g, ""), /2026\/9\/29|149.3㎡/);
  // 展示的仍是最近一套成交单价，不是中位数
  assert.doesNotMatch(html, /4.00万/);
});
test('card links to the auction price detail when records exist', () => {
  const { LatestAuctionCardContent } = require('../src/components/community/LatestAuctionCard.tsx');
  const html = renderToStaticMarkup(React.createElement(LatestAuctionCardContent, {
    href: '/map/prices?community=c1&source=auction',
    data: { available: true, records: [{ deal_unit_price: 31882, area_m2: 149.3, end_at: '2026-09-29' }] },
  }));
  assert.match(html, /<a[^>]*class="stat-cell latest-auction-card latest-auction-link"/);
  assert.match(html, /href="\/map\/prices\?community=c1&amp;source=auction"/);
  assert.match(html, /查看全部/);
  // 键盘可达：原生 <a> 天然可聚焦，不能被替换成 div+onClick
  assert.doesNotMatch(html, /role="button"/);
});
test('card without records or data stays a plain non-navigating cell', () => {
  const { LatestAuctionCardContent } = require('../src/components/community/LatestAuctionCard.tsx');
  const href = '/map/prices?community=c1&source=auction';
  for (const data of [
    { available: false, records: [] },
    { available: true, records: [] },
    undefined,
  ]) {
    const html = renderToStaticMarkup(React.createElement(LatestAuctionCardContent, { data, href }));
    assert.doesNotMatch(html, /<a/, `no link when records are absent: ${JSON.stringify(data)}`);
  }
  // 未采集与"采集到但没有成交"必须能分辨
  assert.match(renderToStaticMarkup(React.createElement(LatestAuctionCardContent, { data: { available: false, records: [] }, href })), /尚未采集/);
  assert.match(renderToStaticMarkup(React.createElement(LatestAuctionCardContent, { data: { available: true, records: [] }, href })), /暂无成交/);
});
test('missing latest area does not silently substitute an older price', () => {
  const { LatestAuctionCardContent } = require('../src/components/community/LatestAuctionCard.tsx');
  const render = data => renderToStaticMarkup(React.createElement(LatestAuctionCardContent, { data }));
  // 缺面积但仍有记录：照常可查看，不能回退到更早有单价的记录
  assert.match(render({ available: true, records: [{ deal_unit_price: 31882, area_m2: null, end_at: '2026-09-29' }] }), /面积未知/);
  assert.match(render({ available: true, records: [{ deal_unit_price: null, area_m2: null, end_at: '2026-09-29' }] }), /面积未知/);
  assert.match(render({ available: false, records: [] }), /尚未采集/);
});
