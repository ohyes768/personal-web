const {chromium} = require('playwright');
const path = require('path');
const SHOT_DIR = 'F:/personal-projects/personal-web/.tmp-a10';

const contrastLib = `(function(){
  function parseColor(str){
    const m = String(str).match(/rgba?\\(([^)]+)\\)/);
    if(!m) return null;
    const p = m[1].split(',').map(s=>parseFloat(s.trim()));
    return [p[0],p[1],p[2], p.length>3?p[3]:1];
  }
  function lum(r,g,b){
    const f=c=>{c/=255; return c<=0.03928? c/12.92 : Math.pow((c+0.055)/1.055,2.4);};
    return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);
  }
  function ratio(a,b){
    const l1=lum(a[0],a[1],a[2]), l2=lum(b[0],b[1],b[2]);
    const hi=Math.max(l1,l2), lo=Math.min(l1,l2);
    return (hi+0.05)/(lo+0.05);
  }
  function effBg(el){
    let n=el;
    while(n && n.nodeType===1){
      const c=parseColor(getComputedStyle(n).backgroundColor);
      if(c && c[3]>0) return [c[0],c[1],c[2]];
      n=n.parentElement;
    }
    return [255,248,237];
  }
  window.__contrast = function(selector){
    const el=document.querySelector(selector);
    if(!el) return {selector, missing:true};
    const fg=parseColor(getComputedStyle(el).color);
    const bg=effBg(el);
    const cs=getComputedStyle(el);
    return {selector, color:cs.color, bg:Math.round(bg[0])+','+Math.round(bg[1])+','+Math.round(bg[2]),
      ratio:+ratio(fg,bg).toFixed(2), font:cs.fontSize, weight:cs.fontWeight,
      text:(el.textContent||'').trim().slice(0,24)};
  };
})();`;

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({viewport:{width:1280,height:800}, deviceScaleFactor:1});
  const page = await ctx.newPage();
  const report = {consoleErrors:[], network400:[], postGenerate:0, steps:{}, checks:{}};
  page.on('console', m => { if(m.type()==='error') report.consoleErrors.push(m.text().slice(0,240)); });
  page.on('pageerror', e => report.consoleErrors.push('PAGEERROR: '+e.message.slice(0,240)));
  page.on('response', r => { const s=r.status(); if(s>=400) report.network400.push(s+' '+r.request().method()+' '+r.url()); });
  page.on('request', r => { if(r.method()==='POST' && r.url().includes('/collections/generate')) report.postGenerate++; });

  const shot = async (name) => { try{ await page.screenshot({path: path.join(SHOT_DIR, name)}); }catch(e){} };
  const step = async (name, fn) => { try { await fn(); } catch(e){ report.steps[name] = 'ERROR: ' + e.message; } };

  await page.goto('http://localhost:3009/kids', {waitUntil:'networkidle'});
  await page.waitForTimeout(900);

  // ---- 1. Onboarding (fresh) ----
  await step('onboarding', async () => {
    const vis = await page.locator('.onboarding').isVisible();
    const text = vis ? await page.locator('.onboarding').textContent() : '(not shown)';
    report.steps.onboarding = 'visible='+vis;
    report.checks.onboardingText = (text||'').replace(/\s+/g,' ').slice(0,200);
    await shot('01-catalog-onboarding-desktop.png');
  });

  // ---- 2. H4: 待下载 chip count vs 全部下载 button count ----
  await step('h4_counts', async () => {
    const chips = await page.locator('.filter-chip').allTextContents();
    let bulk = '(none)';
    const b = page.locator('button.secondary', {hasText:'全部下载'});
    if (await b.count()) bulk = (await b.first().textContent()||'').trim();
    report.checks.h4 = {chips, bulkButton: bulk};
  });

  // ---- 3. dismiss onboarding, open usage fold ----
  await step('usage_fold', async () => {
    const ob = page.locator('.onboarding button');
    if (await ob.count()) await ob.first().click();
    await page.waitForTimeout(200);
    await page.locator('.usage-fold summary').click();
    await page.waitForTimeout(200);
    const usageText = (await page.locator('.usage-fold').textContent()||'').replace(/\s+/g,' ').slice(0,300);
    report.checks.usageFold = usageText;
    await shot('02-catalog-usage-fold-desktop.png');
  });
  await step('catalog_clean', async () => { await shot('03-catalog-desktop.png'); });

  // ---- 4. Switch to playlist via TAB BUTTON (needed for H3) ----
  await step('to_playlist', async () => {
    await page.locator('nav.tabs .tab', {hasText:'设备歌单'}).click();
    await page.waitForTimeout(700);
    report.steps.to_playlist = 'location='+await page.evaluate(()=>location.search);
  });

  // ---- 5. H3: uncheck a candidate, read localStorage ----
  await step('h3_uncheck', async () => {
    const boxes = page.locator('.candidate-row input[type=checkbox]');
    const n = await boxes.count();
    const before = [];
    for (let i=0;i<n;i++) before.push(await boxes.nth(i).isChecked());
    // uncheck first
    await boxes.nth(0).click();
    await page.waitForTimeout(300);
    const after = [];
    for (let i=0;i<n;i++) after.push(await boxes.nth(i).isChecked());
    const ls1 = await page.evaluate(()=>localStorage.getItem('kids-unchecked'));
    report.checks.h3 = {candidateCount:n, before, after, localStorageAfterUncheck: ls1};
    await shot('04-playlist-unchecked-desktop.png');
  });

  // ---- 6. switch away (manual) and back (playlist) via tab buttons ----
  await step('h3_tabroundtrip', async () => {
    await page.locator('nav.tabs .tab', {hasText:'手动添加'}).click();
    await page.waitForTimeout(500);
    await page.locator('nav.tabs .tab', {hasText:'设备歌单'}).click();
    await page.waitForTimeout(700);
    const boxes = page.locator('.candidate-row input[type=checkbox]');
    const n = await boxes.count();
    const after = [];
    for (let i=0;i<n;i++) after.push(await boxes.nth(i).isChecked());
    const ls2 = await page.evaluate(()=>localStorage.getItem('kids-unchecked'));
    report.checks.h3.afterRoundTrip = {checked: after, localStorage: ls2};
  });

  // ---- 7. open note fold (playlist) ----
  await step('note_fold', async () => {
    await page.locator('.playlist-note-fold summary').click();
    await page.waitForTimeout(200);
    report.checks.noteFold = (await page.locator('.playlist-note-fold .playlist-note').first().textContent()||'').replace(/\s+/g,' ').slice(0,240);
    await shot('05-playlist-notefold-desktop.png');
  });

  // ---- 8. H4 symmetry: arm 生成歌单 once, verify 算了 + no POST, then 算了 ----
  await step('h4sym_arm', async () => {
    const genBtn = page.locator('.playlist-heading button', {hasText:'生成歌单'});
    await genBtn.click();
    await page.waitForTimeout(300);
    const btnText = (await genBtn.textContent()||'').trim();
    const cancelVisible = await page.locator('.playlist-heading button.secondary', {hasText:'算了'}).isVisible();
    const msg = (await page.locator('.message').first().textContent().catch(()=>'')||'').replace(/\s+/g,' ').slice(0,160);
    report.checks.h4sym = {armedButtonText: btnText, cancelButton: cancelVisible, message: msg, postGenerateSoFar: report.postGenerate};
    await shot('06-playlist-regen-armed-desktop.png');
    // click 算了
    const cancel = page.locator('.playlist-heading button.secondary', {hasText:'算了'});
    if (await cancel.count()) await cancel.click();
    await page.waitForTimeout(200);
    const btnText2 = (await page.locator('.playlist-heading button').first().textContent()||'').trim();
    const cancelGone = await page.locator('.playlist-heading button.secondary', {hasText:'算了'}).count();
    report.checks.h4sym.afterCancel = {buttonText: btnText2, cancelStillThere: cancelGone>0, postGenerate: report.postGenerate};
  });

  // ---- 9. 恢复上一版: arm once, then 算了 ----
  await step('restore_arm', async () => {
    const restoreBtn = page.locator('.playlist-restore button', {hasText:'恢复上一版'});
    await restoreBtn.click();
    await page.waitForTimeout(300);
    const btnText = (await restoreBtn.textContent()||'').trim();
    const cancelVisible = await page.locator('.playlist-restore button.secondary', {hasText:'算了'}).isVisible();
    const warn = (await page.locator('p[role="alert"]').first().textContent().catch(()=>'')||'').replace(/\s+/g,' ').slice(0,160);
    report.checks.restore = {armedButtonText: btnText, cancelButton: cancelVisible, message: warn};
    await shot('07-playlist-restore-armed-desktop.png');
    const cancel = page.locator('.playlist-restore button.secondary', {hasText:'算了'});
    if (await cancel.count()) await cancel.click();
    await page.waitForTimeout(200);
    report.checks.restore.afterCancel = {buttonText: (await page.locator('.playlist-restore button').first().textContent()||'').trim()};
  });

  // ---- 10. candidate checkboxes state (already have) + skipped fold ----
  await step('skipped_fold', async () => {
    const present = await page.locator('.playlist-skipped').count();
    report.checks.skippedFold = present ? ('present: '+(await page.locator('.playlist-skipped summary').textContent()||'').trim()) : 'absent (generation.skipped empty — correct)';
  });

  // ---- 11. player dock: open via 播放, wait 10s for decode settle ----
  await step('player_dock', async () => {
    const playBtn = page.locator('.candidate-row button.secondary', {hasText:'播放'});
    await playBtn.first().click();
    report.steps.dock_open = 'clicked play; waiting 10s for decode errors to settle';
    await page.waitForTimeout(10000);
    const dockText = (await page.locator('.player-dock').textContent()||'').replace(/\s+/g,' ').slice(0,300);
    const errEl = await page.locator('.player-dock-error').count();
    const errText = errEl ? (await page.locator('.player-dock-error').first().textContent()||'').replace(/\s+/g,' ').slice(0,200) : '(none)';
    report.checks.dock = {dockText, errorShown: errText};
    await shot('08-player-dock-decode-error-desktop.png');
  });

  // ---- 12. tracks dropdown + aria-current ----
  await step('tracks_dropdown', async () => {
    await page.locator('.player-dock-tracks summary').click();
    await page.waitForTimeout(300);
    const res = await page.evaluate(() => {
      const cur = document.querySelector('.player-dock-tracks button.current');
      const all = Array.from(document.querySelectorAll('.player-dock-tracks ol button'));
      return {
        currentHasAria: cur ? cur.getAttribute('aria-current') : null,
        currentText: cur ? (cur.textContent||'').trim().slice(0,30) : null,
        totalTracks: all.length,
        ariaCount: all.filter(b=>b.getAttribute('aria-current')==='true').length
      };
    });
    report.checks.tracksAria = res;
    await shot('09-player-dock-tracks-desktop.png');
  });

  // ---- 13. keyboard: Alt+1/2/3 + close dock first ----
  await step('keyboard_alt', async () => {
    await page.keyboard.press('Escape'); // close tracks details? details not focusable; ignore
    await page.locator('.player-dock button.secondary', {hasText:'收起'}).click().catch(()=>{});
    await page.waitForTimeout(200);
    const seq = [];
    for (const [key,tab] of [['1','catalog'],['2','manual'],['3','playlist']]) {
      await page.keyboard.press('Alt+'+key);
      await page.waitForTimeout(400);
      seq.push(await page.evaluate(()=>location.search));
    }
    report.checks.altTabs = seq;
  });

  // ---- 14. 曲目管理 modal on a done card (catalog) ----
  await step('modal_open', async () => {
    await page.locator('nav.tabs .tab', {hasText:'本月精选'}).click();
    await page.waitForTimeout(600);
    await page.locator('button.manage').first().click();
    await page.waitForTimeout(500);
    const open = await page.locator('.modal').isVisible();
    report.steps.modal_open = 'open='+open;
    report.checks.modalLabel = (await page.locator('.modal').getAttribute('aria-label'))||'';
    await shot('10-track-manager-modal-desktop.png');
  });

  // ---- 15. Tab-cycle focus trap (real key presses; the trap listener is on window) ----
  await step('focus_trap', async () => {
    const desc = async () => page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return '(none)';
      return el.tagName.toLowerCase()+'.'+(el.className||'').toString().split(' ')[0]+':'+((el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,10))+' inModal='+(!!(el.closest&&el.closest('.modal')));
    });
    await page.locator('.modal-close').focus();
    const fwd = [await desc()];
    for (let i=0;i<12;i++){ await page.keyboard.press('Tab'); await page.waitForTimeout(60); fwd.push(await desc()); }
    const sh = [await desc()];
    for (let i=0;i<12;i++){ await page.keyboard.press('Shift+Tab'); await page.waitForTimeout(60); sh.push(await desc()); }
    report.checks.focusTrap = {forward:fwd, backward:sh};
  });

  // ---- 16. 2-step delete arming (arming click ONLY, then 取消) ----
  await step('delete_arm', async () => {
    const del = page.locator('.track-list button.track-delete', {hasText:'删除'});
    const cnt = await del.count();
    await del.first().click();
    await page.waitForTimeout(200);
    const armed = await page.evaluate(()=>{
      const confirmBtn = document.querySelector('.track-list .track-delete');
      const row = document.querySelector('.track-list li');
      const texts = Array.from(row.querySelectorAll('button')).map(b=>(b.textContent||'').trim());
      return {rowButtons: texts};
    });
    report.checks.deleteArm = {deleteButtons: cnt, afterArmingRow: armed};
    await shot('11-track-delete-armed-desktop.png');
    // 取消 to disarm
    const cancel = page.locator('.track-list button.track-delete', {hasText:'取消'});
    if (await cancel.count()) await cancel.first().click();
    await page.waitForTimeout(150);
  });

  // ---- 17. Esc closes modal ----
  await step('esc_close', async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const stillOpen = await page.locator('.modal').count();
    report.steps.esc_close = 'modal still open? '+(stillOpen>0);
  });

  // ---- 18. contrast on real rendered backgrounds ----
  await step('contrast_catalog', async () => {
    await page.addScriptTag({content: contrastLib});
    const sels = ['h1','button.refresh','.filter-chip','.filter-chip[aria-pressed="true"]','a','small','b',
      '.badge.free','.badge.vip','.badge.unknown','.badge.tracks','.tabs .tab','.tabs .tab[aria-current="page"]',
      '.back','.card-group-label','.usage-fold summary','button.manage'];
    const out = [];
    for (const s of sels){ const r = await page.evaluate(w=>w.__contrast(s), s); out.push(r); }
    report.checks.contrast_catalog = out;
  });

  // ---- 19. contrast on playlist tab ----
  await step('contrast_playlist', async () => {
    await page.locator('nav.tabs .tab', {hasText:'设备歌单'}).click();
    await page.waitForTimeout(600);
    const sels = ['.playlist-heading h2','.playlist-heading p','.playlist-preview','button','.playlist-heading button.secondary',
      '.playlist-note','.playlist-stamp','.playlist-note-fold summary','.candidate-title','.badge.unconfirmed','.badge.chart',
      '.toggle-all','.message.success','.message.warning','.player-dock-time'];
    const out = [];
    for (const s of sels){ const r = await page.evaluate(w=>w.__contrast(s), s); out.push(r); }
    report.checks.contrast_playlist = out;
  });

  report.consoleErrors = [...new Set(report.consoleErrors)];
  report.network400 = [...new Set(report.network400)];
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
})().catch(e=>{ console.error('FATAL', e); process.exit(1); });
