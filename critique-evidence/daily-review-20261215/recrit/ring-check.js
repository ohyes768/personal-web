async page => {
  const r = await page.evaluate(() => {
    const sel = d => {
      const b = [...document.querySelectorAll('button[data-date]')].find(x => x.getAttribute('data-date') === d);
      if (!b) return null;
      return { cls: b.className, tabindex: b.getAttribute('tabindex') };
    };
    const active = document.activeElement;
    return {
      url: location.href,
      activeDate: active.getAttribute ? active.getAttribute('data-date') : null,
      d1213: sel('2026-12-13'),
      d1215: sel('2026-12-15')
    };
  });
  return JSON.stringify(r);
}
