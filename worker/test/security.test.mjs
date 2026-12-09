import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { INLINE_SCRIPT_HASH, CSP } from '../src/security.mjs';
import { makeApp, makeEnv, makeCtx, request } from './helpers.mjs';

const html = readFileSync(new URL('../../web/socials/index.html', import.meta.url), 'utf8');

test('CSP hash matches every inline script in index.html', () => {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(inline.length, 1, 'exactly one inline script is expected');
  const hash = `sha256-${createHash('sha256').update(inline[0]).digest('base64')}`;
  assert.equal(hash, INLINE_SCRIPT_HASH);
  assert.ok(CSP.includes(INLINE_SCRIPT_HASH));
});

test('HTML pages carry CSP and framing protection; SPA fallback serves the shell', async () => {
  const { handler } = makeApp();
  const assets = {
    fetch: async (req) => {
      const p = new URL(req.url).pathname;
      if (p === '/socials/') return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (p === '/socials/app.css') return new Response('body{}', { headers: { 'content-type': 'text/css' } });
      return new Response('nope', { status: 404 });
    },
  };
  const env = makeEnv({ ASSETS: assets });
  const page = await handler.fetch(request('/socials/saved-view'), env, makeCtx());
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const css = await handler.fetch(request('/socials/app.css'), env, makeCtx());
  assert.equal(css.headers.get('content-security-policy'), null);
  assert.equal(css.headers.get('x-content-type-options'), 'nosniff');
  const root = await handler.fetch(request('/'), env, makeCtx());
  assert.equal(root.status, 302);
});
