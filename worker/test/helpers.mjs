import { createHandler } from '../src/index.mjs';
import { createD1 } from './d1-shim.mjs';

export const OWNER = 'owner@example.com';
export const ORIGIN = 'http://localhost:8787';
export const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

export function makeEnv(overrides = {}) {
  return {
    DB: createD1(),
    AUTH_MODE: 'local-dev',
    OWNER_EMAIL: OWNER,
    ENVIRONMENT: 'test',
    EXTENSION_IDS: EXT_ID,
    ...overrides,
  };
}

export function makeCtx() {
  const pending = [];
  return { waitUntil: (p) => pending.push(p), pending, settle: () => Promise.allSettled(pending) };
}

export function makeApp(deps = {}) {
  let t = Date.parse('2026-12-09T15:00:00Z');
  const clock = { now: () => t, advance: (ms) => (t += ms), set: (iso) => (t = Date.parse(iso)) };
  const handler = createHandler({ nowMs: clock.now, enrich: async () => ({ enriched: 0 }), ...deps });
  return { handler, clock };
}

export function request(path, { method = 'GET', owner = false, origin, body, headers = {} } = {}) {
  const h = new Headers(headers);
  if (owner) h.set('cookie', 'socials_dev_owner=1');
  if (origin !== undefined) {
    if (origin) h.set('origin', origin);
  } else if (method !== 'GET') h.set('origin', ORIGIN);
  if (body !== undefined) h.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function call(app, env, path, options) {
  const ctx = makeCtx();
  const response = await app.handler.fetch(request(path, options), env, ctx);
  await ctx.settle();
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers };
}

let n = 0;
export function item(overrides = {}) {
  n += 1;
  const code = overrides.code ?? `Code${String(n).padStart(5, '0')}`;
  const handle = overrides.handle ?? 'someone';
  return {
    url: `https://www.threads.com/@${handle}/post/${code}`,
    postedAt: '2026-11-01T12:00:00.000Z',
    text: `A post number ${n} about tools and things`,
    mediaKind: 'text',
    links: [],
    ...overrides,
  };
}

export async function sync(app, env, items, { mode = 'full', complete = true, trigger = 'button' } = {}) {
  return call(app, env, '/socials/api/owner/threads/saves/sync', { method: 'POST', owner: true, body: { mode, complete, trigger, items } });
}
