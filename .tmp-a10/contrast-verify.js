const {chromium} = require('playwright');
const SHOT_DIR='F:/personal-projects/personal-web/.tmp-a10';
const contrastLib = `(function(){
  function parseColor(str){const m=String(str).match(/rgba?\\(([^)]+)\\)/);if(!m)return null;const p=m[1].split(',').map(s=>parseFloat(s.trim()));return [p[0],p[1],p[2],p.length>3?p[3]:1];}
  function lum(r,g,b){const f=c=>{c/=255;return c<=0.03928?c/12.92:Math.pow((c+0.055)/1.055,2.4);};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);}
  function ratio(a,b){const l1=lum(a[0],a[1],a[2]),l2=lum(b[0],b[1],b[2]);const hi=Math.max(l1,l2),lo=Math.min(l1,l2);return (hi+0.05)/(lo+0.05);}
  function effBg(el){let n=el;while(n&&n.nodeType===1){const c=parseColor(getComputedStyle(n).backgroundColor);if(c&&c[3]>0)return[c[0],c[1],c[2]];n=n.parentElement;}return[255,248,237];}
  window.__contrast=function(sel){const els=document.querySelectorAll(sel);const out=[];for(const el of Array.from(els).slice(0,3)){const fg=parseColor(getComputedStyle(el).color);const bg=effBg(el);const cs=getComputedStyle(el);out.push({sel,text:(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,16),ratio:+ratio(fg,bg).toFixed(2),font:cs.fontSize,weight:cs.fontWeight});}return out;};
})();`;

(async()=>{
  const browser=await chromium.launch();
  const ctx=await browser.newContext({viewport:{width:1280,height:800}});
  const page=await ctx.newPage();
  const report={contrast_catalog:[],contrast_playlist:[],h4sym_recheck:null};
  await page.goto('http://localhost:3009/kids?tab=catalog',{waitUntil:'networkidle'});
  await page.waitForTimeout(800);
  const ob=page.locator('.onboarding button'); if(await ob.count()){try{await ob.first().click();}catch{} await page.waitForTimeout(150);}
  await page.addScriptTag({content:contrastLib});
  const cs=['h1','button.refresh','.filter-chip','.filter-chip[aria-pressed="true"]','a','small','b',
    '.badge.free','.badge.vip','.badge.unknown','.badge.tracks','.tabs .tab','.tabs .tab[aria-current="page"]',
    '.back','.card-group-label','.usage-fold summary','button.manage','.message.success','.message.warning'];
  for(const s of cs) report.contrast_catalog.push(...await page.evaluate(sel=>window.__contrast(sel), s));

  // H4sym recheck: single click on 生成歌单, then inspect DOM armed state
  await page.locator('nav.tabs .tab',{hasText:'设备歌单'}).click();
  await page.waitForTimeout(700);
  const genBtn=page.locator('.playlist-heading button',{hasText:'生成歌单'});
  await genBtn.click();
  await page.waitForTimeout(300);
  report.h4sym_recheck=await page.evaluate(()=>{
    const side=document.querySelector('.playlist-heading-side');
    const btns=Array.from(document.querySelectorAll('.playlist-heading button')).map(b=>({txt:(b.textContent||'').trim(),cls:b.className,ariaBusy:b.getAttribute('aria-busy'),disabled:b.disabled}));
    const cancel=[...document.querySelectorAll('.playlist-heading-side button')].some(b=>(b.textContent||'').trim()==='算了');
    const msg=(document.querySelector('.playlist-heading-side')?document.querySelector('.message')||{}:{}).textContent||'';
    return {headingButtons:btns, sideHasCancel:cancel, ariaBusyOnGen:!!document.querySelector('.playlist-heading button[aria-busy="true"]')};
  });
  const cs2=['.playlist-heading h2','.playlist-heading p','.playlist-preview','.playlist-heading button','.playlist-note','.playlist-stamp','.playlist-note-fold summary','.candidate-title','.badge.unconfirmed','.badge.chart','.toggle-all','.message.success','.message.warning','.player-dock-time','.playlist-number'];
  for(const s of cs2) report.contrast_playlist.push(...await page.evaluate(sel=>window.__contrast(sel), s));
  console.log(JSON.stringify(report,null,2));
  await browser.close();
})().catch(e=>{console.error('FATAL',e);process.exit(1);});
