// Near-duplicate detection and the Toolbox index.

export const DUP_THRESHOLD = 0.8;

function words(text) {
  return (text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function shingles(text, size = 3) {
  const w = words(text);
  const set = new Set();
  if (w.length < size) {
    if (w.length) set.add(w.join(' '));
    return set;
  }
  for (let i = 0; i + size <= w.length; i++) set.add(w.slice(i, i + size).join(' '));
  return set;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export async function textHash(text) {
  const bytes = new TextEncoder().encode(words(text).join(' '));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Prefix filtering (exact): order every shingle set the same way (plain string order). If
// jaccard(A, B) >= t then |A ∩ B| >= t·max(|A|, |B|), so the first |A| − ceil(t·|A|) + 1 shingles of A
// and the first |B| − ceil(t·|B|) + 1 of B share at least one shingle. Only saves that share a prefix
// shingle, and whose sizes are within the ratio t, are compared in full. The result is the same as
// comparing every pair, at a cost close to linear for real posts.
function prefixOf(sorted, threshold) {
  return sorted.slice(0, sorted.length - Math.ceil(threshold * sorted.length) + 1);
}

// Assigns dup groups. `existing` and `incoming`: [{ code, text, group? }]. Returns Map(code → group) for
// incoming items that match an earlier save (group = the earliest matching code's group or code).
export function assignDupGroups(existing, incoming, threshold = DUP_THRESHOLD) {
  const pool = [];
  const index = new Map(); // prefix shingle → pool entries
  const add = (entry) => {
    entry.order = pool.length;
    pool.push(entry);
    for (const s of prefixOf(entry.sorted, threshold)) {
      let list = index.get(s);
      if (!list) index.set(s, (list = []));
      list.push(entry);
    }
  };
  for (const e of existing) {
    if (!e.text || words(e.text).length < 8) continue;
    const sh = shingles(e.text);
    add({ ...e, sh, sorted: [...sh].sort() });
  }
  const result = new Map();
  for (const item of incoming) {
    if (!item.text || words(item.text).length < 8) continue;
    const sh = shingles(item.text);
    const sorted = [...sh].sort();
    const seen = new Set();
    let best = null;
    for (const s of prefixOf(sorted, threshold)) {
      for (const candidate of index.get(s) ?? []) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (candidate.code === item.code) continue;
        const [lo, hi] = sh.size < candidate.sh.size ? [sh.size, candidate.sh.size] : [candidate.sh.size, sh.size];
        if (lo < threshold * hi) continue; // jaccard <= lo / hi
        const score = jaccard(sh, candidate.sh);
        // Ties go to the earlier save, as a scan in pool order would.
        if (score >= threshold && (!best || score > best.score || (score === best.score && candidate.order < best.candidate.order))) best = { score, candidate };
      }
    }
    if (best) {
      const group = best.candidate.group ?? best.candidate.code;
      result.set(item.code, group);
      if (!best.candidate.group) result.set(best.candidate.code, group);
      best.candidate.group = group;
    }
    add({ code: item.code, text: item.text, group: result.get(item.code) ?? null, sh, sorted });
  }
  return result;
}

// Toolbox key: a canonical URL when there is one, else the lowercased name.
export function toolKey(tool) {
  if (tool.url) {
    try {
      const u = new URL(tool.url);
      const host = u.hostname.replace(/^www\./, '');
      const parts = u.pathname.split('/').filter(Boolean);
      if (host === 'github.com' && parts.length >= 2) return `github.com/${parts[0]}/${parts[1]}`.toLowerCase();
      // App stores and extension galleries: key by the item's own id, never by the store's path.
      if (host === 'play.google.com' && u.searchParams.get('id')) return `play.google.com/${u.searchParams.get('id')}`;
      if (host === 'apps.apple.com') {
        const id = parts.find((p) => /^id\d+$/.test(p));
        if (id) return `apps.apple.com/${id}`; // the same app in every country store
      }
      if (host === 'chromewebstore.google.com' || (host === 'chrome.google.com' && parts[0] === 'webstore')) {
        const id = parts.find((p) => /^[a-p]{32}$/.test(p));
        if (id) return `chromewebstore.google.com/${id}`;
      }
      if (host === 'figma.com' && parts[0] === 'community' && parts.length >= 3) return `figma.com/${parts.slice(0, 3).join('/')}`.toLowerCase();
      if (host === 'npmjs.com' && parts[0] === 'package' && parts[1]) {
        const name = parts[1].startsWith('@') ? parts.slice(1, 3).join('/') : parts[1];
        return `npmjs.com/package/${name}`.toLowerCase();
      }
      // A site's homepage and its deep pages are usually the same tool; keep the first two path
      // segments only for hosts that are collections of many tools.
      const collections = new Set(['huggingface.co', 'pypi.org', 'producthunt.com']);
      if (collections.has(host) && parts.length) return `${host}/${parts.slice(0, 2).join('/')}`.toLowerCase();
      return host.toLowerCase();
    } catch {
      /* fall through */
    }
  }
  return `name:${(tool.name ?? '').trim().toLowerCase()}`;
}

function displayHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// saves: [{ id, code, dupGroup, tools: [{name,url}], links: [url] }]
// Returns [{ key, name, url, saves: [id], mentions }] sorted by mentions; a dup group counts once.
export function buildToolbox(saves) {
  const index = new Map();
  for (const save of saves) {
    const unit = save.dupGroup ?? save.code;
    const tools = [...(save.tools ?? [])];
    const named = new Set(tools.filter((t) => t.url).map((t) => toolKey(t)));
    for (const link of save.links ?? []) {
      const t = { name: displayHost(link), url: link };
      if (!named.has(toolKey(t))) tools.push(t);
    }
    for (const tool of tools) {
      if (!tool?.name && !tool?.url) continue;
      const key = toolKey(tool);
      let entry = index.get(key);
      if (!entry) {
        entry = { key, name: tool.name || displayHost(tool.url), url: tool.url ?? null, saves: [], units: new Set() };
        index.set(key, entry);
      }
      if (!entry.url && tool.url) entry.url = tool.url;
      // Prefer a real product name over a bare hostname.
      if (tool.name && entry.url && entry.name === displayHost(entry.url) && tool.name !== displayHost(tool.url ?? '')) entry.name = tool.name;
      if (!entry.saves.includes(save.id)) entry.saves.push(save.id);
      entry.units.add(unit);
    }
  }
  return [...index.values()]
    .map(({ units, ...e }) => ({ ...e, mentions: units.size }))
    .sort((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name));
}
