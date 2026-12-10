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
  window.__contrast = function(sel){
    const els=document.querySelectorAll(sel);
    const out=[];
    for(const el of Array.from(els).slice(0,4)){
      const fg=parseColor(getComputedStyle(el).color);
      const bg=effBg(el);
      const cs=getComputedStyle(el);
      out.push({sel, text:(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,18),
        ratio:+ratio(fg,bg).toFixed(2), font:cs.fontSize, weight:cs.fontWeight});
    }
    return out;
  };
})();`;

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({viewport:{width:390,height:844}, deviceScaleFactor:2,
    hasTouch:true, isMobile:true});
  const page = await ctx.newPage();
  const report = {consoleErrors:[], network400:[], checks:{}};
  page.on('console', m => { if(m.type()==='error') report.consoleErrors.push(m.text().slice(0,240)); });
  page.on('pageerror', e => report.consoleErrors.push('PAGEERROR: '+e.message.slice(0,240)));
  page.on('response', r => { const s=r.status(); if(s>=400) report.network400.push(s+' '+r.request().method()+' '+r.url()); });

  const shot = async (name) => { try{ await page.screenshot({path: path.join(SHOT_DIR, name)}); }catch(e){} };

  await page.goto('http://localhost:3009/kids', {waitUntil:'networkidle'});
  await page.waitForTimeout(900);

  // onboarding first viewport
  await shot('20-mobile-catalog-fresh.png');

  // tap target measurement: first viewport interactive elements, all 3 tabs
  const measureTargets = async (tabName, urlQuery) => {
    await page.goto('http://localhost:3009/kids?'+urlQuery, {waitUntil:'networkidle'});
    await page.waitForTimeout(700);
    // dismiss onboarding if present (fresh)
    const ob = page.locator('.onboarding button');
    if (await ob.count()) { try{ await ob.first().tap(); }catch{} await page.waitForTimeout(150); }
    await page.addScriptTag({content: contrastLib});
    const data = await page.evaluate(() => {
      const inFirstViewport = el => { const r=el.getBoundingClientRect(); return r.top>=0 && r.top<844 && r.width>0 && r.height>0; };
      const interactive = Array.from(document.querySelectorAll('button:not([disabled]), a, input, summary, [role=button]'))
        .filter(el => !el.closest('.modal') && !el.closest('.modal-overlay'));
      const rows = interactive.filter(inFirstViewport).map(el => {
        const r = el.getBoundingClientRect();
        return {
          kind: el.tagName.toLowerCase(),
          label: (el.textContent||el.getAttribute('aria-label')||el.placeholder||'').trim().slice(0,16),
          w: Math.round(r.width), h: Math.round(r.height),
          top: Math.round(r.top),
          small: (r.width<44 || r.height<44)
        };
      });
      const smallOnes = rows.filter(r=>r.small);
      // contrast samples
      const sels = ['h1','.tabs .tab','.tabs .tab[aria-current="page"]','button','small','b',
        '.badge.tracks','.badge.free','.filter-chip[aria-pressed="true"]','.filter-chip','.message.success','.usage-fold summary'];
      const contrast = [];
      for (const s of sels) contrast.push(...window.__contrast(s));
      return {rows: rows.slice(0,40), smallCount: smallOnes.length, smallOnes: smallOnes.slice(0,25), contrast};
    });
    return data;
  };

  report.checks.catalogTargets = await measureTargets('catalog','tab=catalog');
  await shot('21-mobile-catalog.png');
  report.checks.manualTargets = await measureTargets('manual','tab=manual');
  await shot('22-mobile-manual.png');
  const pt = await measureTargets('playlist','tab=playlist');
  report.checks.playlistTargets = pt;
  await shot('23-mobile-playlist.png');

  // modal on mobile: open 曲目管理 from a done card on catalog
  await page.goto('http://localhost:3009/kids?tab=catalog', {waitUntil:'networkidle'});
  await page.waitForTimeout(700);
  const ob2 = page.locator('.onboarding button');
  if (await ob2.count()) { try{ await ob2.first().tap(); }catch{} }
  // scroll to a done card (已下载 badge)
  await page.evaluate(() => { const b=document.querySelector('.done-badge'); if(b) b.scrollIntoView({block:'center'}); });
  await page.waitForTimeout(300);
  const manageBtns = page.locator('button.manage');
  if (await manageBtns.count()) {
    await manageBtns.first().tap();
    await page.waitForTimeout(500);
    const modalSizes = await page.evaluate(() => {
      const close = document.querySelector('.modal-close');
      const dels = Array.from(document.querySelectorAll('.track-list .track-delete')).slice(0,3);
      const r = el => { const b=el.getBoundingClientRect(); return {h:Math.round(b.height), w:Math.round(b.width)}; };
      return {close: close?r(close):null, deleteButtons: dels.map(r),
        summaryLabel: document.querySelector('.modal')? (document.querySelector('.modal').getAttribute('aria-label')||'') : null};
    });
    report.checks.modalMobile = modalSizes;
    await shot('24-mobile-modal.png');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  } else {
    report.checks.modalMobile = 'no done card reachable';
  }

  // player dock on mobile
  await page.goto('http://localhost:3009/kids?tab=playlist', {waitUntil:'networkidle'});
  await page.waitForTimeout(700);
  const ob3 = page.locator('.onboarding button');
  if (await ob3.count()) { try{ await ob3.first().tap(); }catch{} }
  const play = page.locator('.candidate-row button.secondary', {hasText:'播放'});
  if (await play.count()) {
    await play.first().tap();
    await page.waitForTimeout(9000);
    const dockSizes = await page.evaluate(() => {
      const q = s => { const el=document.querySelector(s); if(!el) return null; const b=el.getBoundingClientRect(); return {h:Math.round(b.height), w:Math.round(b.width)}; };
      const rows = Array.from(document.querySelectorAll('.player-dock-actions .secondary, .player-dock-tracks summary, .dock-play, .player-dock-seek')).map(el=>{const b=el.getBoundingClientRect();return {t:(el.textContent||el.getAttribute('aria-label')||el.className).toString().slice(0,14), h:Math.round(b.height), w:Math.round(b.width)}});
      return {dock: q('.player-dock'), controls: rows, error: (document.querySelector('.player-dock-error')||{}).textContent||''};
    });
    report.checks.dockMobile = dockSizes;
    await shot('25-mobile-dock.png');
    // open tracks on mobile
    const sum = page.locator('.player-dock-tracks summary');
    if (await sum.count()) { await sum.tap(); await page.waitForTimeout(300);
      const aria = await page.evaluate(()=>{ const c=document.querySelector('.player-dock-tracks button.current'); return {aria: c?c.getAttribute('aria-current'):null, txt: c?(c.textContent||'').trim().slice(0,24):null}; });
      report.checks.dockMobileAria = aria;
      await shot('26-mobile-dock-tracks.png');
    }
  }

  report.consoleErrors=[...new Set(report.consoleErrors)];
  report.network400=[...new Set(report.network400)];
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
})().catch(e=>{ console.error('FATAL', e); process.exit(1); });
