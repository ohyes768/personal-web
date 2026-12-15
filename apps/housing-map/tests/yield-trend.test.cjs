/* eslint-disable @typescript-eslint/no-require-imports -- Node runner uses a local TypeScript transform. */
// 租售比走势卡（12-14）渲染测试。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2019 } }).outputText, filename);
require.extensions['.css'] = module => { module.exports = { default: new Proxy({}, { get: (t, key) => String(key) }) }; };

const { YieldTrendChartContent } = require('../src/components/community/YieldTrendChart.tsx');
const render = props => renderToStaticMarkup(React.createElement(YieldTrendChartContent, props));

const point = (date, ratio, degraded = null) => ({
  date, rent_to_sale_ratio: ratio, annualized_gross_yield_pct: 12 / ratio * 100,
  sample_count: 5, sale_price_yuan: 30000, sale_month: date.slice(0, 7),
  sale_captured_at: null, degraded,
});

const points = [point('2026-06-01', 580), point('2026-09-01', 600), point('2026-12-01', 620, ['insufficient_samples'])];

test('no rental history shows the empty state, not an error', () => {
  assert.match(render({ available: false, points: [], loading: false }), /暂无租金采集历史/);
  assert.match(render({ loading: true }), /正在加载租售比历史/);
  assert.match(render({ loading: false, error: '租售比历史暂时不可用', onRetry: () => {} }), /重试/);
});

test('chart renders series switch, range switch and aria label', () => {
  const html = render({ available: true, points, loading: false });
  assert.match(html, /月租售比/);
  assert.match(html, /年化毛收益/);
  assert.match(html, /aria-pressed="true"[^>]*>月租售比/);
  assert.match(html, /租售比历史（月租售比），共 3 个采集点/);
  assert.match(html, /近 1 年/);
});

test('degraded point keeps the light ring and note mentions replay', () => {
  const html = render({ available: true, points, loading: false });
  assert.match(html, /opacity="0.35"/);
  assert.match(html, /历史租金采集回放重建/);
  assert.match(html, /90–144㎡/);
});

test('fewer than 2 numeric points explains the minimum instead of crashing', () => {
  const html = render({ available: true, points: [point('2026-12-01', 620)], loading: false });
  assert.match(html, /至少 2 个采集点/);
});
