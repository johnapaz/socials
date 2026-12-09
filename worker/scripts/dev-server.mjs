// Local dev server: the real Worker handler on Node, with a node:sqlite D1, local-dev owner auth,
// static assets from ../web, and (unless real keys are set) fake Voy and enrichment.
//   npm run dev              -> http://localhost:8787/socials/  (seeded synthetic data, in memory)
//   DEV_DB=.dev/socials.sqlite DEV_SEED=0 npm run dev   -> persistent, empty
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/index.mjs';
import { createVoyClient } from '../src/voy.mjs';
import { enrichSaves } from '../src/enrich.mjs';
import { createD1 } from '../test/d1-shim.mjs';
import { fakeModel, fakeVoy, FAKE_SPACES, FAKE_EFFORTS } from '../dev/fakes.mjs';
import { seed } from '../dev/fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '..', '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };

function assets() {
  return {
    async fetch(request) {
      let path = decodeURIComponent(new URL(request.url).pathname);
      if (path.endsWith('/')) path += 'index.html';
      const file = normalize(join(WEB, path));
      if (!file.startsWith(WEB)) return new Response('forbidden', { status: 403 });
      try {
        const body = await readFile(file);
        return new Response(body, { headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' } });
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  };
}

export async function startDevServer({ port = 8787, dbPath = ':memory:', doSeed = true, extensionIds = process.env.EXTENSION_IDS ?? '', fakes = !process.env.VOY_ASSISTANT_KEY, quiet = false } = {}) {
  if (dbPath !== ':memory:') await mkdir(dirname(resolve(dbPath)), { recursive: true });
  const voy = fakeVoy({ key: 'dev-voy-key', spaces: FAKE_SPACES, efforts: FAKE_EFFORTS });
  const env = {
    DB: createD1(dbPath),
    ASSETS: assets(),
    AUTH_MODE: 'local-dev',
    OWNER_EMAIL: 'owner@localhost',
    ENVIRONMENT: 'local',
    EXTENSION_IDS: extensionIds,
    VOY_APP_URL: 'https://voy.ac',
    ...(fakes ? { VOY_ASSISTANT_KEY: 'dev-voy-key', VOY_TOOLS_URL: 'https://voy.fake/v1/tools' } : { VOY_ASSISTANT_KEY: process.env.VOY_ASSISTANT_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }),
  };
  const handler = createHandler(
    fakes
      ? {
          voyClient: (e) => createVoyClient(e, { fetchImpl: voy.fetchImpl }),
          enrich: (e, ids) => enrichSaves(e, ids, { model: fakeModel() }),
        }
      : {},
  );
  if (doSeed) {
    const existing = await env.DB.prepare('SELECT COUNT(*) AS n FROM saves').first('n');
    if (!existing) await seed(env);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${server.address().port}`);
    // Dev-only stand-ins for the Cloudflare Access login and logout.
    if (url.pathname === '/socials/signin' || url.pathname === '/socials/signout') {
      const signIn = url.pathname.endsWith('signin');
      res.writeHead(302, { location: signIn ? '/socials/?signedin=1#saved' : '/socials/', 'set-cookie': `socials_dev_owner=${signIn ? 1 : 0}; Path=/; SameSite=Lax${signIn ? '' : '; Max-Age=0'}` });
      return res.end();
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const pending = [];
    try {
      const response = await handler.fetch(request, env, { waitUntil: (p) => pending.push(p) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(error?.stack ?? error));
    }
    await Promise.allSettled(pending);
    if (!quiet) console.log(req.method, url.pathname, res.statusCode);
  });
  await new Promise((r) => server.listen(port, 'localhost', r));
  const address = `http://localhost:${server.address().port}`;
  return { server, env, voy, url: address, close: () => new Promise((r) => server.close(r)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startDevServer({
    port: Number(process.env.PORT ?? 8787),
    dbPath: process.env.DEV_DB ?? ':memory:',
    doSeed: process.env.DEV_SEED !== '0',
  });
  console.log(`socials dev server: ${url}/socials/  (sign in: ${url}/socials/signin)`);
}
