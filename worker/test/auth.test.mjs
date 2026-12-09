import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuth } from '../src/auth.mjs';

const TEAM = 'https://team.cloudflareaccess.com';
const AUD = 'aud-123';
const OWNER = 'owner@example.com';

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

async function keyPair(kid) {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256', use: 'sig' };
  return { pair, jwk };
}

async function sign(pair, kid, payload, header = {}) {
  const h = enc({ alg: 'RS256', kid, typ: 'JWT', ...header });
  const p = enc(payload);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

const NOW = 1_800_000_000;
const good = (extra = {}) => ({ iss: TEAM, aud: [AUD], email: OWNER, sub: 'user-1', iat: NOW - 10, exp: NOW + 3600, ...extra });

async function setup(envOverrides = {}) {
  const { pair, jwk } = await keyPair('k1');
  const other = await keyPair('k1');
  const fetchImpl = async (url) => {
    assert.equal(String(url), `${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  };
  const auth = createAuth({ AUTH_MODE: 'access', OWNER_EMAIL: OWNER, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...envOverrides }, { fetchImpl, nowSeconds: () => NOW });
  const req = (token, { header = true, host = 'socials.example.com' } = {}) =>
    new Request(`https://${host}/api/socials/owner/status`, { headers: token ? (header ? { 'cf-access-jwt-assertion': token } : { cookie: `x=1; CF_Authorization=${token}` }) : {} });
  return { pair, other, auth, req };
}

async function rejects(promise, status, code) {
  await assert.rejects(promise, (e) => e.status === status && (!code || e.code === code));
}

test('accepts the owner via header or CF_Authorization cookie', async () => {
  const { pair, auth, req } = await setup();
  const token = await sign(pair, 'k1', good());
  assert.deepEqual(await auth.requireOwner(req(token)), { email: OWNER });
  assert.deepEqual(await auth.requireOwner(req(token, { header: false })), { email: OWNER });
  assert.equal(await auth.isOwner(req(token)), true);
});

test('rejects missing, forged, expired, wrong issuer/audience and non-owner tokens', async () => {
  const { pair, other, auth, req } = await setup();
  await rejects(auth.requireOwner(req(null)), 401);
  await rejects(auth.requireOwner(req(await sign(other.pair, 'k1', good()))), 401);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good({ exp: NOW - 1 })))), 401);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good({ iss: 'https://evil.cloudflareaccess.com' })))), 401);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good({ aud: ['other'] })))), 401);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good({ email: 'someone@example.com' })))), 403);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good({ email: undefined })))), 403);
  await rejects(auth.requireOwner(req(await sign(pair, 'k1', good(), { alg: 'HS256' }))), 401);
  await rejects(auth.requireOwner(req('not.a.jwt')), 401);
  assert.equal(await auth.isOwner(req(null)), false);
});

test('fails closed without configuration', async () => {
  const { pair, req } = await setup();
  const token = await sign(pair, 'k1', good());
  await rejects(createAuth({ OWNER_EMAIL: OWNER }).requireOwner(req(token)), 503);
  await rejects(createAuth({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }).requireOwner(req(token)), 503);
  await rejects(createAuth({ AUTH_MODE: 'open', OWNER_EMAIL: OWNER }).requireOwner(req(token)), 503);
});

test('local-dev mode only answers on localhost', async () => {
  const auth = createAuth({ AUTH_MODE: 'local-dev', OWNER_EMAIL: OWNER });
  const local = new Request('http://localhost:8787/api/socials/owner/status', { headers: { cookie: 'socials_dev_owner=1' } });
  const remote = new Request('https://socials.example.com/api/socials/owner/status', { headers: { cookie: 'socials_dev_owner=1' } });
  assert.deepEqual(await auth.requireOwner(local), { email: OWNER });
  await rejects(auth.requireOwner(remote), 403);
  await rejects(auth.requireOwner(new Request('http://localhost:8787/x')), 401);
});

test('signing keys are cached across requests and auth instances, and refetched on rotation', async () => {
  const k1 = await keyPair('k1');
  const k2 = await keyPair('k2');
  let published = [k1.jwk];
  let downloads = 0;
  const fetchImpl = async () => {
    downloads++;
    return new Response(JSON.stringify({ keys: published }), { status: 200 });
  };
  const env = { AUTH_MODE: 'access', OWNER_EMAIL: OWNER, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
  const req = (token) => new Request('https://socials.example.com/api/socials/owner/status', { headers: { 'cf-access-jwt-assertion': token } });
  const token1 = await sign(k1.pair, 'k1', good());
  // A new auth per request, as the Worker does; concurrent first requests share one download.
  await Promise.all([1, 2, 3].map(() => createAuth(env, { fetchImpl, nowSeconds: () => NOW }).requireOwner(req(token1))));
  for (let i = 0; i < 5; i++) await createAuth(env, { fetchImpl, nowSeconds: () => NOW }).requireOwner(req(token1));
  assert.equal(downloads, 1);
  // A forged token with an unknown key id cannot force a download on every request.
  const forged = await sign(k2.pair, 'k9', good());
  for (let i = 0; i < 3; i++) await rejects(createAuth(env, { fetchImpl, nowSeconds: () => NOW }).requireOwner(req(forged)), 401);
  assert.equal(downloads, 1, 'unknown key ids within 30 s use the cache');
  // After a rotation, a token with the new key id is accepted once the throttle allows a refetch.
  published = [k1.jwk, k2.jwk];
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    const token2 = await sign(k2.pair, 'k2', good());
    assert.deepEqual(await createAuth(env, { fetchImpl, nowSeconds: () => NOW }).requireOwner(req(token2)), { email: OWNER });
    assert.equal(downloads, 2);
  } finally {
    Date.now = realNow;
  }
});
