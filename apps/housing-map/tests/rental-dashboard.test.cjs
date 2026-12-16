/* eslint-disable @typescript-eslint/no-require-imports -- Node CommonJS test runner installs a local TypeScript transform. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) {
  require.extensions[ext] = (module, filename) => {
    module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }
    }).outputText, filename);
  };
}

const {
  compareNumericMissingLast,
  rentalRefreshProgressText, rentalRefreshTerminalNote,
  rentalRefreshDiagnostics,
} = require('../src/lib/rental-dashboard.ts');

test('rental diagnostics distinguish reused data and cooldown from fresh success', () => {
  assert.equal(rentalRefreshDiagnostics({}), null);
  const note = rentalRefreshDiagnostics({ request_count: 1, detail_cache_hits: 5, reused_communities: 2,
    deferred_count: 3, cooldown_until: '2026-10-18T10:00:00+00:00', new_sources_deferred: 1 });
  assert.match(note, /请求 1 次/);
  assert.match(note, /详情复用 5 条/);
  assert.match(note, /快照复用 2 个小区/);
  assert.match(note, /未采集 3 个小区/);
  assert.match(note, /冷却至/);
  assert.match(note, /新关联 1 个，下轮采集/);
});
const { CollectionControls, normalizeCollectionJob } = require('../src/components/community/DirectoryFlowWorkspace.tsx');
function renderRent(value, error) {
  return renderToStaticMarkup(React.createElement(CollectionControls, {
    active: true, busy: false, open: true, pipeline: true, scope: 'maintenance', action() {},
    jobs: { rent: normalizeCollectionJob(value) }, errors: error ? { rent: error } : {},
  }));
}

function job(overrides = {}) {
  return {
    job_id: 'j1', running: true, phase: 'running',
    total_communities: 8, processed_communities: 3, current_community_id: null,
    pages_fetched: 4, details_fetched: 6, success_count: 2, failed_count: 1,
    started_at: null, finished_at: null, last_success_at: null,
    errors: { items: [], total: 0 }, result: null,
    ...overrides,
  };
}

test('compareNumericMissingLast sinks missing values regardless of order', () => {
  assert.equal(compareNumericMissingLast(null, 1, 'desc'), 1);
  assert.equal(compareNumericMissingLast(null, 1, 'asc'), 1);
  assert.equal(compareNumericMissingLast(1, null, 'desc'), -1);
  assert.equal(compareNumericMissingLast(1, null, 'asc'), -1);
  assert.equal(compareNumericMissingLast(null, null, 'desc'), 0);
  assert.equal(compareNumericMissingLast(3, 1, 'desc'), -2);
  assert.equal(compareNumericMissingLast(3, 1, 'asc'), 2);
});

test('refresh progress text shows processed communities without fake percentage', () => {
  assert.equal(rentalRefreshProgressText(null), null);
  assert.equal(rentalRefreshProgressText(job()), '已处理 3/8 小区');
  assert.equal(rentalRefreshProgressText(job({ phase: 'cancelling' })), '正在取消…');
  assert.equal(rentalRefreshProgressText(job({ total_communities: 0 })), '正在准备租金更新…');
});

test('refresh terminal note covers result, cancel, interrupt and failure without publish', () => {
  assert.equal(rentalRefreshTerminalNote(null), null);
  assert.equal(rentalRefreshTerminalNote(job({ running: false, phase: 'partial_failed', result: { published: true, success_count: 5, failed_count: 2 } })),
    '上次更新：成功 5 / 失败 2');
  assert.equal(rentalRefreshTerminalNote(job({ running: false, phase: 'cancelled' })), '上次更新已取消，数据未改动');
  assert.equal(rentalRefreshTerminalNote(job({ running: false, phase: 'interrupted' })), '上次更新被中断，数据未改动');
  assert.equal(rentalRefreshTerminalNote(job({ running: false, phase: 'failed' })), '上次更新失败，数据未改动');
  assert.equal(rentalRefreshTerminalNote(job({ running: false, phase: 'succeeded', result: null })), null);
});

test('central rental task offers start and preserves its residential scope', () => {
  const html = renderRent(null);
  assert.match(html, /更新租金数据/);
  // dddb6730 改版后 hint 说明改为「重新采集已关联小区…」, 住宅范围口径并入来源匹配流程;
  // 第三轮又压缩为「重新采集已关联小区的租金并更新统计」。
  assert.match(html, /重新采集已关联小区的租金并更新统计/);
  assert.doesNotMatch(html, /停止更新租金/);
});

test('central rental task normalizes progress and offers cancellation', () => {
  const html = renderRent(job());
  // 徽标显示压缩进度「运行中 · 3/8」; 「已处理 X / Y」只允许出现在详情展开区(role=status 子行), 不在徽标/标题行。
  assert.match(html, /运行中 · 3\/8/);
  assert.match(html, /停止更新租金/);
  assert.doesNotMatch(html, /directory-task-badge[^>]*>[^<]*已处理 3 \/ 8/);
});

test('central rental task reports cancelling, partial and failed phases', () => {
  assert.match(renderRent(job({ phase: 'cancelling' })), /data-tone="running"[^>]*>运行中/);
  assert.match(renderRent(job({ running: false, phase: 'partial_failed' })), /data-tone="warn"[^>]*>部分完成/);
  assert.match(renderRent(job({ running: false, phase: 'failed' })), /data-tone="failed"[^>]*>失败/);
});

test('central rental task keeps actionable API errors visible', () => {
  const html = renderRent(null, '已有租金更新任务在运行，请稍后再试');
  assert.match(html, /role="alert"/);
  assert.match(html, /已有租金更新任务在运行，请稍后再试/);
});

test('rental source checks separate missing, failed and unqueried communities', () => {
  assert.equal(rentalRefreshProgressText(job({ stage: 'checking' })), '正在检查租金来源…');
  const association = { targets: 20, checked: 3, matched: 1, pending: 2, missing: 5, failed: 6, deferred: 7 };
  assert.equal(rentalRefreshProgressText(job({ stage: 'discovering', association })), '正在查找来源 3/20 小区');
  const html = renderRent(job({ running: false, phase: 'partial_failed', association }));
  assert.match(html, /未找到 5/);
  assert.match(html, /查询失败 6/);
  assert.match(html, /未查询 7/);
});

test('deferred-only rentals are unqueried rather than failed', () => {
  const html = renderRent(job({ running: false, phase: 'partial_failed', association: { checked: 4, failed: 0, deferred: 4 } }));
  assert.match(html, /已检查 4/);
  assert.match(html, /未查询 4/);
  assert.doesNotMatch(html, /查询失败/);
  const { RentalCandidateChoice } = require('../src/components/rental/RentalAssociationReview.tsx');
  const review = renderToStaticMarkup(React.createElement(RentalCandidateChoice, {
    item: { community_id: 'c1', community_name: '测试花园', reason: 'search_deferred', candidates: [] },
  }));
  assert.match(review, /未查完或未查询，可继续匹配/);
  assert.doesNotMatch(review, /来源查找失败/);
});

test('review sends homepage selection to Xingfuli and preserves skip/reopen', () => {
  const { RentalCandidateChoice, RentalCandidateActions } = require('../src/components/rental/RentalAssociationReview.tsx');
  const item = { community_id: 'c1', community_name: '东方郡', reason: 'needs_selection', candidates: [
    { id: 'east', name: '东方郡东区', address: '东区地址' }, { id: 'west', name: '东方郡西区' },
  ] };
  const empty = renderToStaticMarkup(React.createElement(RentalCandidateChoice, {
    item,
  }));
  assert.equal((empty.match(/type="radio"/g) || []).length, 0);
  assert.doesNotMatch(empty, /绑定所选小区|房天下/);
  assert.match(empty, /幸福里主页/);
  assert.doesNotMatch(empty, /type="checkbox"|贴链接|粘贴/);
  const actions = reason => renderToStaticMarkup(React.createElement(RentalCandidateActions, {
    item: { ...item, reason }, busy: false, onDecide() {} }));
  assert.match(actions('needs_selection'), /暂时跳过/);
  assert.match(actions('skipped'), /重新处理/);
});
