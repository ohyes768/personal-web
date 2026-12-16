/* eslint-disable @typescript-eslint/no-require-imports -- Node runner uses a local TypeScript transform. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
const AppTabs = require('../src/components/AppTabs.tsx').default;

test('review and maintenance sit beside the map view as top-level tabs', () => {
  const html = renderToStaticMarkup(React.createElement(AppTabs, { active: 'map', onChange() {} }));
  assert.equal((html.match(/class="tab-btn/g) || []).length, 7);
  for (const label of ['地图查看', '数据看板', '滨江二手房全览', '法拍数据', '价格详情', '小区收录审核', '小区数据维护']) {
    assert.match(html, new RegExp(`>${label}</button>`));
  }
  // 原来的"小区数据管理"总页签已被两个独立页签取代。
  assert.doesNotMatch(html, /小区数据管理/);
  // F3: 顶部页签升级为标准 tablist (role=tab + aria-selected + 方向键)
  assert.match(html, /class="tab-btn active"[^>]*aria-selected="true"[^>]*>地图查看/);
  assert.match(html, /class="tab-btn "[^>]*aria-selected="false"[^>]*>数据看板/);
});

test('each top-level tab reports its own key when clicked', () => {
  // AppTabs 现在用 hooks (refs/方向键), 直接调用会炸, 走 jsdom 挂载真实点击
  const { JSDOM } = require('jsdom');
  const { createRoot } = require('react-dom/client');
  const { act } = React;
  const dom = new JSDOM('<div id="root"></div>');
  global.window = dom.window; global.document = dom.window.document; global.navigator = dom.window.navigator;
  const container = dom.window.document.getElementById('root');
  const root = createRoot(container);
  const clicks = [];
  act(() => { root.render(React.createElement(AppTabs, { active: 'map', onChange: tab => clicks.push(tab) })); });
  for (const button of [...container.querySelectorAll('button.tab-btn')]) {
    act(() => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  }
  assert.deepEqual(clicks, ['map', 'dashboard', 'market', 'auction', 'prices', 'review', 'maintenance']);
  const active = renderToStaticMarkup(React.createElement(AppTabs, { active: 'maintenance', onChange() {} }));
  assert.match(active, /class="tab-btn active"[^>]*aria-selected="true"[^>]*>小区数据维护/);
  assert.match(active, /class="tab-btn "[^>]*aria-selected="false"[^>]*>小区收录审核/);
});
