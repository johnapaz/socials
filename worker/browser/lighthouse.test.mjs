// Lighthouse accessibility score >= 95 for the public feed, the public shelf and the owner
// workspace, on the Fold 6 cover-screen width and in desktop mode.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import lighthouse from 'lighthouse';
import * as chromeLauncher from 'chrome-launcher';
import { chromium } from './pw.mjs';
import { startDevServer } from '../scripts/dev-server.mjs';

let dev, chrome;
before(async () => {
  dev = await startDevServer({ port: 0, quiet: true });
  chrome = await chromeLauncher.launch({ chromePath: process.env.CHROME_PATH ?? chromium.executablePath(), chromeFlags: ['--headless=new', '--no-sandbox'] });
});
after(async () => {
  await chrome?.kill();
  await dev?.close();
});

const PAGES = [
  ['public feed', '/threads/', false],
  ['public shelf', '/threads/#saved', false],
  ['owner workspace', '/threads/#saved', true],
];

for (const formFactor of ['mobile', 'desktop']) {
  for (const [name, path, owner] of PAGES) {
    test(`Lighthouse accessibility >= 95: ${name} (${formFactor})`, { timeout: 120_000 }, async () => {
      const result = await lighthouse(`${dev.url}${path}`, {
        port: chrome.port,
        onlyCategories: ['accessibility'],
        formFactor,
        screenEmulation: formFactor === 'mobile' ? { mobile: true, width: 360, height: 780, deviceScaleFactor: 2, disabled: false } : { mobile: false, width: 900, height: 1000, deviceScaleFactor: 1, disabled: false },
        extraHeaders: owner ? { cookie: 'socials_dev_owner=1' } : {},
        blockedUrlPatterns: ['https://www.threads.com/*'],
        logLevel: 'error',
      });
      const category = result.lhr.categories.accessibility;
      const failing = Object.values(result.lhr.audits).filter((a) => a.score === 0 && category.auditRefs.some((r) => r.id === a.id && r.weight > 0)).map((a) => a.id);
      console.log(`lighthouse a11y ${name} (${formFactor}): ${Math.round(category.score * 100)}`);
      assert.ok(category.score >= 0.95, `${name} ${formFactor}: ${Math.round(category.score * 100)} (failing: ${failing.join(', ')})`);
    });
  }
}
