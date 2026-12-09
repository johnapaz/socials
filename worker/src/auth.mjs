// Owner identification. Cloudflare Access protects /api/socials/owner/* and /threads/signin at the edge;
// this module is the second layer and fails closed.
//
// mode "access" (default): verify the Access JWT (Cf-Access-Jwt-Assertion header, else the CF_Authorization
//   cookie) with RS256 against the team's published keys, then issuer, audience, expiry and owner email.
// mode "local-dev": only on localhost; a `socials_dev_owner=1` cookie makes the request the owner. Used by
//   the local dev server and browser tests. Refused on any other hostname.
import { HttpError } from './http.mjs';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const KEY_CACHE_MS = 10 * 60 * 1000;
// An unknown key id forces a refetch (Access rotated its keys), but at most this often, so forged
// tokens can't make every request download the certificates.
const FORCED_REFRESH_MS = 30 * 1000;
// Signing keys outlive a single request: one cache per fetch implementation and Access team,
// shared by every createAuth() in this isolate. Concurrent misses share one download.
const KEY_CACHES = new WeakMap();
function sharedCache(fetchImpl, teamDomain) {
  let byTeam = KEY_CACHES.get(fetchImpl);
  if (!byTeam) KEY_CACHES.set(fetchImpl, (byTeam = new Map()));
  let cache = byTeam.get(teamDomain);
  if (!cache) byTeam.set(teamDomain, (cache = { at: 0, keys: new Map(), pending: null }));
  return cache;
}
const SKEW_SECONDS = 60;

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

export function cookie(request, name) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export function createAuth(env, { fetchImpl = fetch, nowSeconds = () => Math.floor(Date.now() / 1000) } = {}) {
  const mode = env.AUTH_MODE ?? 'access';
  const owner = env.OWNER_EMAIL?.trim().toLowerCase() || null;
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim().replace(/\/$/, '') || null;
  const audience = env.ACCESS_AUD?.trim() || null;
  async function download() {
    const response = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, { redirect: 'manual' });
    if (!response.ok) throw new HttpError(503, 'access_keys_unavailable');
    const { keys: jwks = [] } = await response.json();
    const map = new Map();
    for (const jwk of jwks) {
      if (jwk.kty !== 'RSA' || !jwk.kid) continue;
      map.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    return map;
  }

  async function keys(force = false) {
    const cache = sharedCache(fetchImpl, teamDomain);
    const age = Date.now() - cache.at;
    const fresh = cache.keys.size && age < KEY_CACHE_MS;
    if (fresh && (!force || age < FORCED_REFRESH_MS)) return cache.keys;
    if (!cache.pending) {
      cache.pending = download()
        .then((map) => {
          cache.keys = map;
          cache.at = Date.now();
          return map;
        })
        .finally(() => (cache.pending = null));
    }
    return cache.pending;
  }

  async function verify(token) {
    if (token.length > 12000) throw new HttpError(401, 'unauthenticated');
    const parts = token.split('.');
    if (parts.length !== 3) throw new HttpError(401, 'unauthenticated', 'malformed token');
    let header, payload;
    try {
      header = b64urlJson(parts[0]);
      payload = b64urlJson(parts[1]);
    } catch {
      throw new HttpError(401, 'unauthenticated', 'undecodable token');
    }
    if (header?.alg !== 'RS256' || !header.kid) throw new HttpError(401, 'unauthenticated', 'unexpected algorithm');
    let key = (await keys()).get(header.kid);
    if (!key) key = (await keys(true)).get(header.kid);
    if (!key) throw new HttpError(401, 'unauthenticated', 'unknown signing key');
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    let valid = false;
    try {
      valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), signed);
    } catch {
      valid = false;
    }
    if (!valid) throw new HttpError(401, 'unauthenticated', 'bad signature');
    const t = nowSeconds();
    if (payload.iss !== teamDomain) throw new HttpError(401, 'unauthenticated', 'wrong issuer');
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(audience)) throw new HttpError(401, 'unauthenticated', 'wrong audience');
    if (!Number.isFinite(payload.exp) || payload.exp <= t) throw new HttpError(401, 'unauthenticated', 'expired');
    if (payload.nbf !== undefined && payload.nbf - SKEW_SECONDS > t) throw new HttpError(401, 'unauthenticated', 'not yet valid');
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    if (!email) throw new HttpError(403, 'forbidden', 'no identity');
    if (email !== owner) throw new HttpError(403, 'forbidden', 'not the owner');
    return { email };
  }

  // Throws unless the request is the owner's.
  async function requireOwner(request) {
    if (!owner) throw new HttpError(503, 'owner_not_configured');
    if (mode === 'local-dev') {
      if (!LOCAL_HOSTS.has(new URL(request.url).hostname)) throw new HttpError(403, 'forbidden', 'local-dev auth outside localhost');
      if (cookie(request, 'socials_dev_owner') !== '1') throw new HttpError(401, 'unauthenticated');
      return { email: owner };
    }
    if (mode !== 'access') throw new HttpError(503, 'unknown_auth_mode');
    if (!teamDomain?.startsWith('https://') || !audience) throw new HttpError(503, 'access_not_configured');
    const token = request.headers.get('cf-access-jwt-assertion') ?? cookie(request, 'CF_Authorization');
    if (!token) throw new HttpError(401, 'unauthenticated');
    return verify(token);
  }

  // For public routes that adapt to the owner: never throws.
  async function isOwner(request) {
    try {
      await requireOwner(request);
      return true;
    } catch {
      return false;
    }
  }

  return { requireOwner, isOwner };
}
