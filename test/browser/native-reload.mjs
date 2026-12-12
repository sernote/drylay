// A fresh navigation to the same URL intentionally discards the tab's history.state. Some
// automation drivers implement page.reload() that way over HTTP. Exercise the browser action.
export async function reloadTab(page) {
  const loaded = page.waitForEvent('load');
  await page.evaluate(() => {
    setTimeout(() => location.reload(), 0);
  });
  await loaded;
  await page.waitForFunction(() => window.__drylay && !document.body.inert);
}
