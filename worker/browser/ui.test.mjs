// The /socials front end in a real browser against the local dev server (synthetic data, fake Voy
// and enrichment): Fold 6 widths, light and dark, privacy of the public views, two-tap Voy push,
// board moves by pointer and by keyboard, and axe accessibility checks.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { chromium } from './pw.mjs';
import { startDevServer } from '../scripts/dev-server.mjs';

const AXE = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const SENTINEL = 'PRIVATE-SENTINEL-7f3a';
const WIDTHS = { cover: { width: 360, height: 780 }, open: { width: 900, height: 1000 } };
const VIEWS = ['Deck', 'Board', 'Themes', 'By project', 'Toolbox', 'Timeline'];

let dev, browser;
before(async () => {
  dev = await startDevServer({ port: 0, quiet: true });
  // Plant private data on a save that is on the public shelf.
  await dev.env.DB.prepare('UPDATE saves SET private_text = private_text || ? WHERE id = 1').bind(` ${SENTINEL}`).run();
  await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, private_note = ?, project_matches = ? WHERE save_id = 1')
    .bind(`gist ${SENTINEL}`, `step ${SENTINEL}`, `note ${SENTINEL}`, JSON.stringify([{ spaceId: '11111111-1111-4111-8111-111111111111', why: SENTINEL }]))
    .run();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await dev?.close();
});

async function open({ size = WIDTHS.open, owner = false, scheme = 'light', hash = '' } = {}) {
  const context = await browser.newContext({ viewport: size, colorScheme: scheme });
  if (owner) await context.addCookies([{ name: 'socials_dev_owner', value: '1', url: dev.url }]);
  await context.route('https://www.threads.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const bodies = [];
  page.on('response', async (r) => {
    if (r.url().startsWith(dev.url)) bodies.push(await r.text().catch(() => ''));
  });
  await page.goto(`${dev.url}/socials/${hash}`);
  await page.waitForLoadState('networkidle');
  return { page, context, errors, bodies };
}

const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function axe(page, label) {
  await page.evaluate(AXE);
  const result = await page.evaluate(() => axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] }));
  const serious = result.violations.filter((v) => ['serious', 'critical'].includes(v.impact));
  assert.deepEqual(serious.map((v) => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`), []);
}

for (const [name, size] of Object.entries(WIDTHS)) {
  for (const scheme of ['light', 'dark']) {
    test(`owner workspace fits the ${name} screen (${size.width}px, ${scheme}) in every view, with no errors`, async () => {
      const { page, context, errors } = await open({ size, owner: true, scheme, hash: '#saved' });
      for (const view of VIEWS) {
        await page.getByText(view, { exact: true }).click();
        await page.waitForTimeout(150);
        assert.equal(await overflowX(page), 0, `${view} overflows horizontally`);
      }
      await axe(page, `${name}/${scheme}/timeline`);
      await page.getByText('Board', { exact: true }).click();
      await page.locator('.card .open').first().click();
      if (size.width >= 720) {
        assert.ok(await page.locator('.detail-pane').isVisible(), 'detail shows beside the list on the open Fold');
        assert.equal(await page.locator('#detail-dialog').evaluate((d) => d.open), false);
      } else {
        assert.equal(await page.locator('#detail-dialog').evaluate((d) => d.open), true, 'detail opens as a dialog on the cover screen');
        await axe(page, `${name}/${scheme}/detail-dialog`);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#detail-dialog').evaluate((d) => d.open), false);
      }
      assert.deepEqual(errors, []);
      await context.close();
    });
  }
  test(`public feed and shelf fit the ${name} screen and pass axe`, async () => {
    const { page, context, errors } = await open({ size });
    assert.equal(await overflowX(page), 0);
    await axe(page, `${name}/feed`);
    await page.getByRole('tab', { name: 'Saved' }).click();
    await page.locator('.shelf').waitFor();
    assert.equal(await overflowX(page), 0);
    await axe(page, `${name}/shelf`);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

test('changing a feed filter while a request is in flight shows the latest filter', async () => {
  const { page, context, errors } = await open();
  // Make the "Posts" request slow so the "Replies" request is sent while it is still pending.
  await page.route('**/socials/api/public/threads/feed?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('type') === 'posts') await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => {}); // an aborted request has nothing to continue
  });
  const controls = page.locator('#feed-controls');
  await controls.locator('label', { hasText: /^\s*Posts\s*$/ }).click();
  await controls.locator('label', { hasText: /^\s*Replies\s*$/ }).click();
  await page.waitForTimeout(2500); // past the slow response
  const labels = await page.locator('#feed-list article.post').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  assert.ok(labels.length > 0);
  assert.ok(labels.every((l) => l.startsWith('Reply')), labels.join(' | '));
  assert.equal(await page.locator('#feed-list').getAttribute('aria-busy'), 'false');
  assert.deepEqual(errors.filter((e) => !/abort/i.test(e)), []);
  await context.close();
});

test('public pages never show or receive private fields', async () => {
  const { page, context, bodies } = await open();
  await page.getByRole('tab', { name: 'Saved' }).click();
  await page.locator('.shelf-item').first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal((await page.content()).includes(SENTINEL), false, 'rendered page');
  assert.ok(bodies.length >= 3);
  for (const body of bodies) assert.equal(body.includes(SENTINEL), false, 'a response body');
  // The shelf renders official embeds (blockquote + link), never copied post text.
  assert.equal(await page.locator('.shelf-item blockquote.text-post-media').count(), await page.locator('.shelf-item').count());
  await context.close();
});

test('when the sign-in expires, private content leaves the screen and memory', async () => {
  const { page, context } = await open({ size: WIDTHS.cover, owner: true, hash: '#saved' });
  await page.getByText('Board', { exact: true }).click();
  await page.locator('.card .open').first().click();
  const dialog = page.locator('#detail-dialog');
  assert.equal(await dialog.evaluate((d) => d.open), true);
  assert.ok((await page.content()).includes(SENTINEL), 'the owner sees private fields before');
  // Every owner request now fails as an expired Access session would.
  await page.route('**/socials/api/owner/**', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthenticated"}' }));
  await dialog.getByRole('button', { name: 'Learned' }).click();
  await page.getByText('Your sign-in expired').waitFor();
  await page.locator('#saved-root .shelf').waitFor();
  assert.equal(await dialog.evaluate((d) => d.open), false, 'the detail dialog closed');
  assert.equal(await page.locator('#detail-dialog-body').innerHTML(), '');
  assert.equal((await page.content()).includes(SENTINEL), false, 'no private field remains rendered');
  assert.equal(await page.locator('.syncbar, .viewbar, .board').count(), 0);
  await page.getByRole('link', { name: 'Sign in' }).waitFor();
  await context.close();
});

test('switching to visitor view while Voy is answering never opens the private Voy dialog', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  // Voy targets are slow, so "Make task" is still waiting when the owner switches views.
  await page.route('**/socials/api/owner/voy/targets', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => {});
  });
  await page.evaluate(() => sessionStorage.removeItem('socials-as-visitor'));
  await page.reload();
  await page.getByText('Deck', { exact: true }).click();
  const gist = (await page.locator('.deck .gist').textContent()).trim();
  await page.locator('.deck').getByRole('button', { name: 'Make task' }).click();
  await page.getByRole('button', { name: 'View as visitor' }).click();
  await page.locator('#saved-root .shelf').waitFor();
  await page.waitForTimeout(2500); // past the slow Voy response
  assert.equal(await page.locator('#voy-dialog').evaluate((d) => d.open), false);
  assert.equal((await page.locator('#voy-dialog-desc').textContent()).includes(gist), false);
  assert.equal((await page.content()).includes(SENTINEL), false);
  await page.getByRole('button', { name: 'View as visitor' }).click(); // back to owner for later tests
  await context.close();
});

test('a slow shelf response never replaces the workspace after switching back to owner view', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.locator('.syncbar').waitFor();
  await page.route('**/socials/api/public/threads/shelf', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => {});
  });
  const toggle = page.getByRole('button', { name: 'View as visitor' });
  await toggle.click(); // visitor: shelf request starts
  await toggle.click(); // straight back to owner
  await page.locator('.syncbar').waitFor();
  await page.waitForTimeout(2500); // past the slow shelf response
  assert.equal(await page.locator('#saved-root .syncbar').count(), 1, 'the workspace is still shown');
  assert.equal(await page.locator('#saved-root .shelf').count(), 0);
  await context.close();
});

test('Toolbox reflects new data after the saves reload', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.getByText('Toolbox', { exact: true }).click();
  await page.locator('.view').getByText(/Collecting tools…/).waitFor({ state: 'detached' });
  assert.equal(await page.getByText('Synthetic Toolbox Probe').count(), 0);
  // Data changes on the server (as a sync or a summary would), then the saves reload.
  const { tools } = await dev.env.DB.prepare('SELECT tools FROM save_meta WHERE save_id = 2').first();
  await dev.env.DB.prepare('UPDATE save_meta SET tools = ? WHERE save_id = 2').bind(JSON.stringify([...JSON.parse(tools ?? '[]'), { name: 'Synthetic Toolbox Probe', url: 'https://probe.example.org/' }])).run();
  try {
    await page.getByLabel('Show unsaved').check(); // reloads the saves
    await page.getByText('Deck', { exact: true }).click();
    await page.getByText('Toolbox', { exact: true }).click();
    await page.getByText('Synthetic Toolbox Probe').first().waitFor({ timeout: 5000 });
  } finally {
    await dev.env.DB.prepare('UPDATE save_meta SET tools = ? WHERE save_id = 2').bind(tools).run();
    await context.close();
  }
});

test('search narrows the deck, and clearing it brings the cards back', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.getByText('Deck', { exact: true }).click();
  const count = () => page.locator('.deck-count').textContent();
  const before = await count();
  const search = page.getByRole('searchbox', { name: 'Search saved posts' });
  await search.fill('zzzz-no-such-card');
  await page.getByRole('heading', { name: 'No cards match' }).waitFor();
  assert.equal(await page.locator('.deck .card').count(), 0);
  const gist = await (async () => {
    await search.fill('');
    await page.locator('.deck .card').waitFor();
    return (await page.locator('.deck .gist').textContent()).trim();
  })();
  assert.equal(await count(), before);
  await search.fill(gist);
  assert.equal((await page.locator('.deck .gist').textContent()).trim(), gist);
  const narrowed = Number((await count()).match(/\d+/)[0]);
  assert.ok(narrowed >= 1 && narrowed <= Number(before.match(/\d+/)[0]));
  await context.close();
});

test('acting on a card found by search leaves the cards it skipped over in the deck', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.getByText('Deck', { exact: true }).click();
  const total = async () => Number((await page.locator('.deck-count').textContent()).match(/\d+/)[0]);
  const before = await total();
  const first = (await page.locator('.deck .gist').textContent()).trim();
  // Pick a deck card other than the first whose gist no other save shares, so search finds only it.
  const target = await page.evaluate(async (first) => {
    const { items } = await (await fetch('/socials/api/owner/threads/saves')).json();
    const gists = items.map((s) => s.meta.gist);
    return items.find((s) => !s.removedAt && ['inbox', 'to-try'].includes(s.meta.status) && !s.meta.snoozeUntil && s.meta.gist && s.meta.gist !== first && gists.filter((g) => g === s.meta.gist).length === 1)?.meta.gist;
  }, first);
  assert.ok(target, 'a second deck card exists');
  const search = page.getByRole('searchbox', { name: 'Search saved posts' });
  await search.fill(target);
  assert.equal((await page.locator('.deck .gist').textContent()).trim(), target);
  await page.getByRole('button', { name: 'Skip' }).click();
  await search.fill('');
  await page.locator('.deck .card').waitFor();
  assert.equal(await total(), before - 1, 'only the skipped card left the deck');
  assert.equal((await page.locator('.deck .gist').textContent()).trim(), first, 'the first card is still up next');
  await context.close();
});

test('"View as visitor" hides the private workspace from the owner', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.locator('.syncbar').waitFor();
  await page.getByRole('button', { name: 'View as visitor' }).click();
  await page.locator('.shelf').waitFor();
  assert.equal((await page.locator('#saved-root').innerHTML()).includes(SENTINEL), false);
  assert.equal(await page.locator('.syncbar').count(), 0);
  await page.getByRole('button', { name: 'View as visitor' }).click(); // back to owner
  await page.locator('.syncbar').waitFor();
  await context.close();
});

test('a card becomes a Voy task in two taps, and cannot be pushed twice', async () => {
  const before = dev.voy.state.workItems.length;
  const { page, context } = await open({ size: WIDTHS.cover, owner: true, hash: '#saved' });
  await page.getByText('Deck', { exact: true }).click();
  const gist = await page.locator('.deck .gist').textContent();
  await page.getByRole('button', { name: 'Make task' }).click(); // tap 1
  await page.getByRole('button', { name: 'Create task' }).click(); // tap 2
  await page.getByText('Task created in Voy.').first().waitFor();
  assert.equal(dev.voy.state.workItems.length, before + 1);
  assert.equal(dev.voy.state.resources.length >= 1, true, 'the post is linked too');
  // The same card now links to Voy instead of offering the action again.
  await page.locator('.deck').getByText(/In Voy ↗ \(task in /).waitFor();
  assert.equal(await page.locator('.deck .gist').textContent(), gist);
  assert.equal(await page.locator('.deck').getByRole('button', { name: 'Make task' }).count(), 0);
  await context.close();
});

test('board: drag a card by its grip to another column, or use the status menu', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.getByText('Board', { exact: true }).click();
  const inbox = page.locator('.column', { has: page.getByRole('heading', { name: /^Inbox/ }) });
  const doing = page.locator('.column', { has: page.getByRole('heading', { name: /^Doing/ }) });
  const doingBefore = await doing.locator('.card').count();
  const grip = inbox.locator('.grip').first();
  const from = await grip.boundingBox();
  const to = await doing.boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 40, { steps: 12 });
  await page.mouse.up();
  await page.getByText(/Moved to Doing/).first().waitFor();
  assert.equal(await doing.locator('.card').count(), doingBefore + 1);
  // Keyboard alternative: the status select on each card.
  const learned = page.locator('.column', { has: page.getByRole('heading', { name: /^Learned/ }) });
  const learnedBefore = await learned.locator('.card').count();
  await inbox.locator('.card select').first().selectOption('learned');
  await page.getByText(/Moved to Learned/).first().waitFor();
  assert.equal(await learned.locator('.card').count(), learnedBefore + 1);
  await context.close();
});

test('appearance choice persists and maps to color-scheme', async () => {
  const { page, context } = await open();
  await page.selectOption('#appearance', 'darker');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'darker');
  await page.reload();
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="color-scheme"]').content), 'dark');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'darker');
  await page.selectOption('#appearance', '');
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="color-scheme"]').content), 'light dark');
  await context.close();
});

test('a refused single-card summary is shown as a failure, not as "Summary updated"', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  // Pretend summaries are configured, and make the model refuse: the endpoint answers 200 with
  // enriched: 0, exactly as enrichSaves() reports a refusal.
  await page.route('**/socials/api/owner/status', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, configured: { ...body.configured, anthropic: true } } });
  });
  await page.route(/\/socials\/api\/owner\/threads\/saves\/\d+\/enrich$/, async (route) => {
    const id = Number(route.request().url().match(/saves\/(\d+)\/enrich/)[1]);
    const save = (await (await page.request.get(`${dev.url}/socials/api/owner/threads/saves`)).json()).items.find((s) => s.id === id);
    await route.fulfill({ json: { enriched: 0, errors: [{ id, error: 'synthetic refusal' }], save } });
  });
  await page.reload();
  await page.getByText('Board', { exact: true }).click();
  await page.locator('.card .open').first().click();
  const gist = await page.locator('.detail-pane .gist, .detail-pane h2').first().textContent();
  await page.locator('.detail-pane').getByRole('button', { name: /^(Re-)?summarise$/ }).click();
  await page.getByText(/Summary failed: synthetic refusal/).first().waitFor({ timeout: 5000 });
  assert.equal(await page.getByText('Summary updated').count(), 0);
  assert.equal(await page.locator('.detail-pane .gist, .detail-pane h2').first().textContent(), gist, 'the previous summary is kept');
  await context.close();
});

test('a card sent to Voy this week counts as acted on this week', async () => {
  const pick = await dev.env.DB.prepare("SELECT s.id FROM saves s JOIN save_meta m ON m.save_id = s.id WHERE s.removed_at IS NULL AND m.status = 'inbox' AND s.id NOT IN (SELECT save_id FROM actions) ORDER BY s.id LIMIT 1").first();
  const { page, context } = await open({ owner: true, hash: '#saved' });
  const counts = async () => {
    const tile = page.locator('.tile', { hasText: 'Acted on' });
    const total = Number(await tile.locator('.value').textContent());
    const week = Number((await tile.locator('.small').textContent()).match(/(\d+) this week/)[1]);
    return { total, week };
  };
  try {
    const before = await counts();
    const now = new Date().toISOString();
    // Sent to Voy as a task today; the card's status was not changed (still Inbox).
    await dev.env.DB.prepare("INSERT INTO actions (save_id, kind, state, voy_id, created_at, updated_at) VALUES (?, 'voy_task', 'done', 'synthetic-task', ?, ?)").bind(pick.id, now, now).run();
    await page.reload();
    await page.locator('.tile', { hasText: 'Acted on' }).waitFor();
    const after = await counts();
    assert.equal(after.total, before.total + 1);
    assert.equal(after.week, before.week + 1, 'the weekly count uses the same definition as the total');
  } finally {
    await dev.env.DB.prepare("DELETE FROM actions WHERE voy_id = 'synthetic-task'").run();
    await context.close();
  }
});

test('cards summarised in the background after a sync update without a reload', async () => {
  const target = await dev.env.DB.prepare('SELECT save_id, gist, next_step, enriched_at FROM save_meta WHERE next_step IS NOT NULL ORDER BY save_id LIMIT 1').first();
  await dev.env.DB.prepare('UPDATE save_meta SET gist = NULL, next_step = NULL, enriched_at = NULL, enrich_error = NULL WHERE save_id = ?').bind(target.save_id).run();
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.route('**/socials/api/owner/status', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, configured: { ...body.configured, anthropic: true } } });
  });
  try {
    await page.reload();
    await page.getByText('Board', { exact: true }).click();
    // The extension reports a finished sync; its new card has no summary yet.
    await page.evaluate(() => window.postMessage({ source: 'socials-extension', type: 'sync-done', summary: { found: 1, new: 1 } }, location.origin));
    await page.getByText(/Sync finished: 1 found, 1 new/).first().waitFor();
    // The model finishes in the background a moment later.
    await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, enriched_at = ? WHERE save_id = ?').bind(target.gist, target.next_step, target.enriched_at ?? new Date().toISOString(), target.save_id).run();
    await page.getByText(`Next: ${target.next_step}`).first().waitFor({ timeout: 15_000 });
  } finally {
    await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, enriched_at = ? WHERE save_id = ?').bind(target.gist, target.next_step, target.enriched_at, target.save_id).run();
    await context.close();
  }
});

test('a note being typed survives a background summary landing, and saves when the field is left', async () => {
  const target = await dev.env.DB.prepare('SELECT save_id, gist, next_step, enriched_at FROM save_meta WHERE next_step IS NOT NULL ORDER BY save_id DESC LIMIT 1').first();
  await dev.env.DB.prepare('UPDATE save_meta SET gist = NULL, next_step = NULL, enriched_at = NULL, enrich_error = NULL WHERE save_id = ?').bind(target.save_id).run();
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.route('**/socials/api/owner/status', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, configured: { ...body.configured, anthropic: true } } });
  });
  let opened;
  try {
    await page.reload();
    await page.getByText('Board', { exact: true }).click();
    await page.locator('.card .open').first().click();
    const note = page.locator('.detail-pane textarea').first();
    const key = await note.getAttribute('data-draft');
    opened = { id: Number(key.split(':')[0]), before: (await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(Number(key.split(':')[0])).first()).private_note };
    await note.click();
    await note.press('End');
    await note.pressSequentially(' half-typed draft');
    const typed = await note.inputValue();
    // A sync finishes and a summary lands while the note is still being typed: the page redraws.
    await page.evaluate(() => window.postMessage({ source: 'socials-extension', type: 'sync-done', summary: { found: 1, new: 1 } }, location.origin));
    await page.getByText(/Sync finished: 1 found, 1 new/).first().waitFor();
    await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, enriched_at = ? WHERE save_id = ?').bind(target.gist, target.next_step, target.enriched_at ?? new Date().toISOString(), target.save_id).run();
    await page.getByText(`Next: ${target.next_step}`).first().waitFor({ timeout: 15_000 });
    const after = page.locator(`.detail-pane textarea[data-draft="${key}"]`);
    assert.equal(await after.inputValue(), typed, 'the unsaved text is still there');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.draft), key, 'and still has focus');
    // Typing on, then leaving the field, saves the whole note.
    await page.keyboard.type(' more');
    await page.keyboard.press('Tab');
    await page.getByText('Private note saved').first().waitFor({ timeout: 5000 });
    const saved = await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(opened.id).first();
    assert.equal(saved.private_note, `${typed} more`.trim());
  } finally {
    await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, enriched_at = ? WHERE save_id = ?').bind(target.gist, target.next_step, target.enriched_at, target.save_id).run();
    if (opened) await dev.env.DB.prepare('UPDATE save_meta SET private_note = ? WHERE save_id = ?').bind(opened.before, opened.id).run();
    await context.close();
  }
});

test('an edit made after a background reload shows its saved value', async () => {
  // One card stays unsummarised, so the page keeps reloading the saves in the background without redrawing.
  const target = await dev.env.DB.prepare('SELECT save_id, gist, next_step, enriched_at FROM save_meta WHERE next_step IS NOT NULL ORDER BY save_id DESC LIMIT 1').first();
  await dev.env.DB.prepare('UPDATE save_meta SET gist = NULL, next_step = NULL, enriched_at = NULL, enrich_error = NULL WHERE save_id = ?').bind(target.save_id).run();
  const { page, context } = await open({ owner: true, hash: '#saved' });
  await page.route('**/socials/api/owner/status', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, configured: { ...body.configured, anthropic: true } } });
  });
  let opened;
  try {
    await page.reload();
    await page.getByText('Board', { exact: true }).click();
    await page.locator('.card .open').first().click();
    const key = await page.locator('.detail-pane textarea').first().getAttribute('data-draft');
    const id = Number(key.split(':')[0]);
    opened = { id, before: (await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note };
    let reloads = 0;
    page.on('response', (r) => {
      if (/\/socials\/api\/owner\/threads\/saves(\?|$)/.test(r.url())) reloads++;
    });
    await page.evaluate(() => window.postMessage({ source: 'socials-extension', type: 'sync-done', summary: { found: 1, new: 1 } }, location.origin));
    await page.getByText(/Sync finished: 1 found, 1 new/).first().waitFor();
    // Wait for a background reload after the sync's own one.
    const started = Date.now();
    while (reloads < 2 && Date.now() - started < 15_000) await page.waitForTimeout(200);
    assert.ok(reloads >= 2, 'a background reload happened');
    const note = page.locator(`.detail-pane textarea[data-draft="${key}"]`);
    await note.fill('Edited after a reload');
    await note.press('Tab');
    await page.getByText('Private note saved').first().waitFor({ timeout: 5000 });
    assert.equal((await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note, 'Edited after a reload');
    assert.equal(await page.locator(`.detail-pane textarea[data-draft="${key}"]`).inputValue(), 'Edited after a reload', 'the page shows the saved value');
  } finally {
    await dev.env.DB.prepare('UPDATE save_meta SET gist = ?, next_step = ?, enriched_at = ? WHERE save_id = ?').bind(target.gist, target.next_step, target.enriched_at, target.save_id).run();
    if (opened) await dev.env.DB.prepare('UPDATE save_meta SET private_note = ? WHERE save_id = ?').bind(opened.before, opened.id).run();
    await context.close();
  }
});

test('a note whose save fails stays a draft through a redraw and saves on the next try', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  let opened;
  try {
    await page.getByText('Board', { exact: true }).click();
    await page.locator('.card .open').first().click();
    const key = await page.locator('.detail-pane textarea').first().getAttribute('data-draft');
    const id = Number(key.split(':')[0]);
    opened = { id, before: (await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note };
    // The first save attempt hits a server error; later ones go through.
    let failures = 1;
    await page.route(/\/socials\/api\/owner\/threads\/saves\/\d+$/, async (route) => {
      if (route.request().method() === 'PATCH' && failures-- > 0) return route.fulfill({ status: 500, json: { error: 'synthetic_outage', message: 'Synthetic outage' } });
      return route.fallback();
    });
    const field = () => page.locator(`.detail-pane textarea[data-draft="${key}"]`);
    await field().fill('Written during an outage');
    await field().press('Tab');
    await page.getByText(/That change didn’t save/).first().waitFor({ timeout: 5000 });
    // A redraw (here, a finished sync) keeps the unsaved text.
    await page.evaluate(() => window.postMessage({ source: 'socials-extension', type: 'sync-done', summary: { found: 0, new: 0 } }, location.origin));
    await page.getByText(/Sync finished/).first().waitFor();
    assert.equal(await field().inputValue(), 'Written during an outage');
    // Leaving the field again retries, and the note is saved.
    await field().focus();
    await field().press('Tab');
    await page.getByText('Private note saved').first().waitFor({ timeout: 5000 });
    assert.equal((await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note, 'Written during an outage');
  } finally {
    if (opened) await dev.env.DB.prepare('UPDATE save_meta SET private_note = ? WHERE save_id = ?').bind(opened.before, opened.id).run();
    await context.close();
  }
});

test('two quick saves of one note land in order, so the newer text wins', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  let opened;
  try {
    await page.getByText('Board', { exact: true }).click();
    await page.locator('.card .open').first().click();
    const key = await page.locator('.detail-pane textarea').first().getAttribute('data-draft');
    const id = Number(key.split(':')[0]);
    opened = { id, before: (await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note };
    // The first save is slow; the second is not.
    let n = 0;
    await page.route(/\/socials\/api\/owner\/threads\/saves\/\d+$/, async (route) => {
      if (route.request().method() === 'PATCH' && n++ === 0) await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    });
    const field = () => page.locator(`.detail-pane textarea[data-draft="${key}"]`);
    await field().fill('First edit');
    await field().press('Tab');
    await field().focus();
    await field().fill('Second edit');
    await field().press('Tab');
    const started = Date.now();
    while (Date.now() - started < 8000) {
      const row = await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first();
      if (n >= 2 && row.private_note === 'Second edit' && (await field().inputValue()) === 'Second edit') break;
      await page.waitForTimeout(200);
    }
    await page.waitForTimeout(2000); // past the slow first save
    assert.equal((await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note, 'Second edit');
    assert.equal(await field().inputValue(), 'Second edit');
  } finally {
    if (opened) await dev.env.DB.prepare('UPDATE save_meta SET private_note = ? WHERE save_id = ?').bind(opened.before, opened.id).run();
    await context.close();
  }
});

test('changing a note back while its save is pending stores the reverted text', async () => {
  const { page, context } = await open({ owner: true, hash: '#saved' });
  let opened;
  try {
    await page.getByText('Board', { exact: true }).click();
    await page.locator('.card .open').first().click();
    const key = await page.locator('.detail-pane textarea').first().getAttribute('data-draft');
    const id = Number(key.split(':')[0]);
    opened = { id, before: (await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note };
    const field = () => page.locator(`.detail-pane textarea[data-draft="${key}"]`);
    const original = await field().inputValue();
    let n = 0;
    await page.route(/\/socials\/api\/owner\/threads\/saves\/\d+$/, async (route) => {
      if (route.request().method() === 'PATCH' && n++ === 0) await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    });
    await field().fill('Intermediate text');
    await field().press('Tab');
    await field().focus();
    await field().fill(original);
    await field().press('Tab');
    await page.waitForTimeout(3500); // past the slow first save and the queued one
    assert.equal(n, 2, 'the change back was saved too');
    assert.equal((await dev.env.DB.prepare('SELECT private_note FROM save_meta WHERE save_id = ?').bind(id).first()).private_note ?? '', original);
    assert.equal(await field().inputValue(), original);
  } finally {
    if (opened) await dev.env.DB.prepare('UPDATE save_meta SET private_note = ? WHERE save_id = ?').bind(opened.before, opened.id).run();
    await context.close();
  }
});
