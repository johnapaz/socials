// Validation and normalisation of what the extension harvests. Everything from the page is untrusted input.

const THREADS_HOSTS = new Set(['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net']);
const MEDIA_KINDS = new Set(['text', 'image', 'carousel', 'video', 'link']);
const CODE_RE = /^[A-Za-z0-9_-]{5,64}$/;
const HANDLE_RE = /^[A-Za-z0-9._]{1,64}$/;
export const MAX_TEXT = 4000;
export const MAX_ITEMS = 3000;

// https://www.threads.com/@handle/post/CODE[/media][?…] → { code, handle, url }
export function parsePostUrl(raw) {
  let url;
  try {
    url = new URL(String(raw), 'https://www.threads.com');
  } catch {
    return null;
  }
  if (!THREADS_HOSTS.has(url.hostname)) return null;
  const m = /^\/@([^/]+)\/post\/([^/?#]+)/.exec(url.pathname);
  if (!m) return null;
  const handle = decodeURIComponent(m[1]);
  const code = m[2];
  if (!HANDLE_RE.test(handle) || !CODE_RE.test(code)) return null;
  return { code, handle, url: `https://www.threads.com/@${handle}/post/${code}` };
}

// Threads wraps outbound links as https://l.threads.com/?u=<encoded>&e=…
export function unwrapLink(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  if ((url.hostname === 'l.threads.com' || url.hostname === 'l.threads.net') && url.searchParams.get('u')) {
    return unwrapLink(url.searchParams.get('u'));
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (THREADS_HOSTS.has(url.hostname) || url.hostname.endsWith('.threads.com') || url.hostname.endsWith('.cdninstagram.com') || url.hostname.endsWith('.fbcdn.net')) return null;
  url.protocol = 'https:';
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|igshid$|xmt$|ref$|ref_src$)/i.test(key)) url.searchParams.delete(key);
  }
  const href = url.toString();
  return href.length <= 1000 ? href : null;
}

export function normalizeLinks(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, 50)) {
    const link = unwrapLink(raw);
    if (link && !out.includes(link)) out.push(link);
    if (out.length >= 20) break;
  }
  return out;
}

function isoOrNull(value) {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Returns a clean item or null (dropped). Position defaults to the index in the batch.
export function normalizeItem(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = parsePostUrl(raw.url);
  if (!parsed) return null;
  const position = Number.isInteger(raw.position) && raw.position >= 0 ? raw.position : index;
  const text = typeof raw.text === 'string' ? raw.text.replace(/\s+\n/g, '\n').trim().slice(0, MAX_TEXT) || null : null;
  const links = normalizeLinks(raw.links);
  let mediaKind = MEDIA_KINDS.has(raw.mediaKind) ? raw.mediaKind : 'text';
  if (mediaKind === 'text' && links.length) mediaKind = 'link';
  return { ...parsed, postedAt: isoOrNull(raw.postedAt), position, text, links, mediaKind };
}

export function normalizeBatch(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  items.slice(0, MAX_ITEMS).forEach((raw, i) => {
    const item = normalizeItem(raw, i);
    if (item && !seen.has(item.code)) {
      seen.add(item.code);
      out.push(item);
    }
  });
  return out;
}

export function clampText(value, max) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t ? t.slice(0, max) : null;
}
