const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const {renderToStaticMarkup} = require('react-dom/server');
const output = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../app/candidate-picker.tsx'), 'utf8'), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX}
}).outputText;
const mod = {exports: {}};
new Function('exports', 'module', 'require', output)(mod.exports, mod, require);
const Picker = mod.exports.default;
const row = {folder: '听，小蜗牛艾玛', title: '听，小蜗牛艾玛', confirmed: false, track_count: 1};
function props(overrides = {}) {
  return {candidates: [row], unchecked: new Set(), disabled: false, confirming: null,
    onToggle() {}, onSetAll() {}, onConfirm() {}, ...overrides};
}
// 组件含 hooks，统一用真实渲染（renderToStaticMarkup）断言，不再以普通函数方式调用组件。
function render(overrides = {}) {
  return renderToStaticMarkup(React.createElement(Picker, props(overrides)));
}
test('remaining one track is visible with an explicit confirmation action', () => {
  const html = render();
  assert.match(html, /听，小蜗牛艾玛/);
  assert.match(html, /1 首/);
  assert.match(html, /核对保留曲目/);
  // 未确认候选给出可读的待核对标记（不再依赖悬停 title）
  assert.match(html, /曲目待核对/);
});
test('confirmed collections no longer show the confirmation action', () => {
  const html = render({candidates: [{...row, confirmed: true}]});
  assert.ok(!html.includes('核对保留曲目'));
  assert.ok(!html.includes('曲目待核对'));
});
test('generation or pending confirmation disables confirmation buttons', () => {
  for (const state of [{disabled: true}, {confirming: row.folder}]) {
    const html = render(state);
    const button = html.match(/<button[^>]*>(?:正在核对…|核对保留曲目)<\/button>/);
    assert.ok(button, 'confirmation button is present in the static markup');
    assert.match(button[0], /<button[^>]*\sdisabled(?:="")?/, 'button carries the disabled attribute');
  }
});
test('checkbox rows expose an accessible state for each candidate', () => {
  const html = render();
  assert.match(html, /<input[^>]*type="checkbox"[^>]*checked/);
});
