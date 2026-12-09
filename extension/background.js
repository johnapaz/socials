// Service worker. Coordinates one sync at a time: opens threads.com/saved#sync when the site asks,
// receives the harvest from that tab, posts it to the site, reports back and closes the tab it opened.
// All state lives in chrome.storage (the worker can stop at any moment). No Threads credentials
// are read or stored: the harvest runs inside John's own signed-in tab.

const SITES = ['https://johnapaz.com', 'https://socials-staging.johnapaz.workers.dev'];
const SITE_PATH = '/socials/'; // johnapaz.com is shared with the GitHub Pages site: only this path is Socials
const SYNC_PATH = '/socials/api/owner/threads/saves/sync';
const SAVED_URL = 'https://www.threads.com/saved#sync';
const FULL_MIN_GAP_MS = 10 * 60_000; // full sync at most once every 10 minutes
const QUICK_MIN_GAP_MS = 2 * 60_000; // quick (top ~20) sync on Saved page loads, at most every 2 minutes
// The sync lock is a lease: every progress report from the harvesting tab renews it, so a long but
// healthy run (up to 800 rounds of 2.5 s or more) keeps it, and a tab that goes silent loses it.
const ACTIVE_TIMEOUT_MS = 10 * 60_000;

const isSiteOrigin = (origin) => SITES.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin);
function isSitePage(url) {
  try {
    const u = new URL(url);
    return isSiteOrigin(u.origin) && u.pathname.startsWith(SITE_PATH);
  } catch {
    return false;
  }
}
const isThreads = (url) => /^https:\/\/www\.threads\.(com|net)\//.test(url ?? '');

async function getActive() {
  const { active = null } = await chrome.storage.session.get('active');
  if (active && Date.now() - (active.renewedAt ?? active.startedAt) > ACTIVE_TIMEOUT_MS) {
    await chrome.storage.session.remove('active');
    return null;
  }
  return active;
}

async function badge(text, color = '#754116') {
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
}

async function relay(tabId, data) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'relay', data });
  } catch {
    /* the site tab was closed or reloaded */
  }
}

async function siteTabFor(origin) {
  if (!origin) return null;
  const tabs = await chrome.tabs.query({ url: `${origin}${SITE_PATH}*` });
  return tabs.find((t) => t.active) ?? tabs[0] ?? null;
}

// Prefer posting through an open site tab (first-party request with the Access cookie). Without
// one, post from the service worker, which Chrome sends with the site's cookies because the
// extension has host permission for it.
async function postHarvest(origin, siteTabId, payload) {
  if (siteTabId != null) {
    try {
      const reply = await chrome.tabs.sendMessage(siteTabId, { type: 'post-sync', payload });
      if (reply) return reply;
    } catch {
      /* fall through to a direct request */
    }
  }
  try {
    const response = await fetch(`${origin}${SYNC_PATH}`, {
      method: 'POST',
      credentials: 'include',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.type === 'opaqueredirect') return { status: 401, data: { error: 'unauthenticated' } };
    return { status: response.status, data: await response.json().catch(() => null) };
  } catch (error) {
    return { status: 0, data: { error: 'network', detail: String(error?.message ?? error) } };
  }
}

function errorMessage(result, origin) {
  if (result.status === 401 || result.status === 403) {
    return result.data?.error === 'origin_not_allowed'
      ? 'The site refused this extension. Its ID must be listed in EXTENSION_IDS.'
      : `Sign in at ${origin}/socials/ first, then sync again.`;
  }
  if (result.status === 0) return 'Could not reach the site. Check your connection and try again.';
  return `The site could not save the sync (${result.data?.error ?? result.status}).`;
}

// Messages are handled concurrently, and every check below reads and then writes chrome.storage
// across awaits. Taking the sync lock (button start, harvest permission) goes through this
// one queue (so do progress, the final harvest and closing the tab), so two tabs asking at the same
// moment can never both be allowed to scroll, and a late progress report can't revive a released lock.
let lockQueue = Promise.resolve();
function withSyncLock(fn) {
  const run = lockQueue.then(fn, fn);
  lockQueue = run.catch(() => {});
  return run;
}

async function startFullSync(siteTabId, origin, trigger) {
  const active = await getActive();
  if (active) return { busy: true, found: active.found ?? 0 };
  const { lastFullAt = 0 } = await chrome.storage.local.get('lastFullAt');
  const wait = FULL_MIN_GAP_MS - (Date.now() - lastFullAt);
  if (wait > 0) {
    if (trigger !== 'button') return { skipped: 'recent' };
    return { error: `A full sync ran less than 10 minutes ago. Try again in ${Math.ceil(wait / 60_000)} min.` };
  }
  await chrome.storage.session.set({ active: { siteTabId, origin, trigger, threadsTabId: null, startedAt: Date.now(), found: 0 } });
  await chrome.storage.local.set({ lastSiteOrigin: origin });
  await badge('…');
  const tab = await chrome.tabs.create({ url: SAVED_URL, active: true, openerTabId: siteTabId ?? undefined });
  const current = await getActive();
  if (current) await chrome.storage.session.set({ active: { ...current, threadsTabId: tab.id } });
  return { started: true };
}

// The harvest tab asks before it scrolls, so throttling happens before any work on threads.com.
// The 10-minute full-sync limit starts here, when scrolling is allowed, not when an upload succeeds:
// a run that ends incomplete, is closed or fails to upload has still scrolled Threads.
async function mayHarvest(mode, tabId) {
  const active = await getActive();
  if (mode === 'full') {
    if (active?.threadsTabId === tabId) {
      if (active.permitted) return { ok: false, reason: 'already harvested' };
      await grantFull(active);
      return { ok: true, trigger: active.trigger };
    }
    if (active) return { ok: false, reason: 'another sync is running' };
    const { lastFullAt = 0, lastSiteOrigin } = await chrome.storage.local.get(['lastFullAt', 'lastSiteOrigin']);
    if (Date.now() - lastFullAt < FULL_MIN_GAP_MS) return { ok: false, reason: 'synced recently' };
    // Opened by hand (for example from the site's "Sync from your computer" link).
    const origin = lastSiteOrigin ?? SITES[0];
    const siteTab = await siteTabFor(origin);
    await grantFull({ siteTabId: siteTab?.id ?? null, origin, trigger: 'manual', threadsTabId: tabId, startedAt: Date.now(), found: 0, openedByUser: true });
    return { ok: true, trigger: 'manual' };
  }
  if (active) return { ok: false, reason: 'a full sync is running' };
  const { lastQuickAt = 0 } = await chrome.storage.local.get('lastQuickAt');
  if (Date.now() - lastQuickAt < QUICK_MIN_GAP_MS) return { ok: false, reason: 'synced recently' };
  await chrome.storage.local.set({ lastQuickAt: Date.now() });
  return { ok: true, trigger: 'load' };
}

async function grantFull(active) {
  const { lastFullAt = 0 } = await chrome.storage.local.get('lastFullAt');
  await chrome.storage.session.set({ active: { ...active, permitted: true, prevFullAt: lastFullAt } });
  await chrome.storage.local.set({ lastFullAt: Date.now() });
}

// Threads showed no posts at all (signed out, or an empty or broken page): nothing was scrolled,
// so the limit is handed back and John can sync again as soon as he has fixed it.
const NOTHING_SCROLLED = new Set(['threads_signed_out', 'no_posts_found']);

async function onProgress(found, tabId) {
  const active = await getActive();
  if (!active || active.threadsTabId !== tabId) return;
  await chrome.storage.session.set({ active: { ...active, found, renewedAt: Date.now() } });
  await badge(String(Math.min(found, 9999)));
  await relay(active.siteTabId, { type: 'sync-progress', found });
}

async function onHarvest(message, tabId) {
  const active = await getActive();
  const mine = active && active.threadsTabId === tabId;
  // A full harvest may remove saves, so it is accepted only from the tab that holds the lock. A tab
  // whose lease expired (or that never had one) uploads nothing; another run may own the lock now.
  if (message.mode === 'full' && !mine) return { status: 409, summary: { error: 'sync_lock_lost' } };
  const { lastSiteOrigin } = await chrome.storage.local.get('lastSiteOrigin');
  const origin = mine ? active.origin : lastSiteOrigin ?? SITES[0];
  const siteTabId = mine && active.siteTabId != null ? active.siteTabId : (await siteTabFor(origin))?.id ?? null;
  const payload = {
    mode: message.mode === 'full' ? 'full' : 'quick',
    trigger: mine ? active.trigger : 'load',
    complete: !!message.complete,
    items: Array.isArray(message.items) ? message.items : [],
  };

  let result;
  if (message.error && !payload.items.length) result = { status: 422, data: { error: message.error } };
  else result = await postHarvest(origin, siteTabId, payload);

  if (mine && payload.mode === 'full' && NOTHING_SCROLLED.has(message.error) && !payload.items.length) {
    await chrome.storage.local.set({ lastFullAt: active.prevFullAt ?? 0 });
  }

  if (result.status === 200) {
    await badge(result.data?.new ? `+${result.data.new}` : '✓', '#2f6b3a');
    await relay(siteTabId, { type: 'sync-done', runId: result.data?.runId, summary: result.data });
  } else {
    const msg = message.error === 'threads_signed_out' ? 'Sign in to Threads in this Chrome profile, then sync again.' : message.error === 'no_posts_found' ? 'No saved posts showed up on threads.com/saved.' : message.error === 'navigated_away' ? 'Sync stopped: the Threads tab left your Saved page. Nothing was changed.' : errorMessage(result, origin);
    await badge('!', '#9b2c2c');
    await relay(siteTabId, { type: 'sync-error', message: msg });
  }

  if (mine) {
    await chrome.storage.session.remove('active');
    if (!active.openedByUser) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* already closed */
      }
      if (siteTabId != null) {
        try {
          await chrome.tabs.update(siteTabId, { active: true });
        } catch {
          /* closed */
        }
      }
    }
  }
  return { status: result.status, summary: result.data };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const tab = sender.tab;
    if (message?.type === 'sync-request') {
      const pageUrl = sender.url ?? tab?.url ?? '';
      if (!isSitePage(pageUrl)) return { error: 'Sync requests are only accepted from the Socials site.' };
      const origin = new URL(pageUrl).origin;
      return withSyncLock(() => startFullSync(tab?.id ?? null, origin, message.trigger));
    }
    if (!isThreads(tab?.url)) return { error: 'unexpected sender' };
    if (message?.type === 'may-harvest') return withSyncLock(() => mayHarvest(message.mode, tab.id));
    if (message?.type === 'progress') return withSyncLock(() => onProgress(Number(message.found) || 0, tab.id));
    if (message?.type === 'harvest') return withSyncLock(() => onHarvest(message, tab.id));
    return { error: 'unknown message' };
  })().then(sendResponse, (error) => sendResponse({ error: String(error?.message ?? error) }));
  return true;
});

// If John closes the Threads tab mid-sync, tell the site and release the lock.
chrome.tabs.onRemoved.addListener((tabId) =>
  withSyncLock(async () => {
    const active = await getActive();
    if (active?.threadsTabId !== tabId) return;
    await chrome.storage.session.remove('active');
    await badge('');
    await relay(active.siteTabId, { type: 'sync-error', message: 'Sync stopped: the Threads tab was closed.' });
  }),
);
