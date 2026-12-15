async page => {
  const focusCell = async (d) => page.locator('button[data-date="' + d + '"]').focus();
  const state = async () => page.evaluate(() => {
    const ae = document.activeElement;
    const rings = [...document.querySelectorAll('button[data-date]')].filter(b => b.className.includes('ring-2') && b.className.includes('ring-orange-400')).map(b => b.getAttribute('data-date'));
    return { activeDate: ae.getAttribute ? ae.getAttribute('data-date') : null, activeTag: ae.tagName, tabIndex: ae.getAttribute ? ae.getAttribute('tabindex') : null, orangeRingCells: rings };
  });
  await focusCell('2026-12-13');
  const focused = await state();
  await page.keyboard.press('End');
  await page.waitForTimeout(300);
  const after = await state();
  return JSON.stringify({ focusedBeforeEnd: focused, afterEnd: after });
}
