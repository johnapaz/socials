// Runs on threads.com in John's own signed-in tab. On /saved it reads the posts on screen:
//   quick (every load of /saved): the top ~20, no scrolling.
//   full (/saved#sync): scrolls the real scroll container at human pace (>= 2.5 s per step),
//   collecting as it goes (the list is virtualized), and stops after 8 rounds at the bottom of
//   the list with nothing new. Leaving /saved mid-run cancels it without submitting anything.
// It never clicks, posts or reads credentials, and it asks the service worker before it starts.
(() => {
  const STEP_WAIT_MS = 2500;
  const EMPTY_ROUNDS_TO_STOP = 8;
  const QUICK_COUNT = 20;
  const MAX_ITEMS = 3000;
  const MAX_ROUNDS = 800;
  const FIRST_POSTS_TIMEOUT_MS = 20_000;
  const POST_PATH = /\/@([\w.]+)\/post\/([\w-]+)/;
  const UI_WORDS = new Set(['like', 'reply', 'repost', 'share', 'translate', 'more', 'follow', 'author', 'see translation', 'liked by', 'view activity', 'sent', 'reposted', 'pinned']);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => Math.floor(Math.random() * 700);

  function postAnchors(root = document) {
    return [...root.querySelectorAll('a[href*="/post/"]')].filter((a) => a.querySelector('time[datetime]') && POST_PATH.test(a.getAttribute('href') ?? ''));
  }

  function codeOf(anchor) {
    const m = POST_PATH.exec(anchor.getAttribute('href') ?? '');
    return m ? { handle: m[1], code: m[2] } : null;
  }

  // The largest ancestor that holds this post's timestamp link and no other post's.
  function containerOf(anchor) {
    const own = codeOf(anchor)?.code;
    let node = anchor;
    for (let depth = 0; depth < 30 && node.parentElement && node.parentElement !== document.body; depth++) {
      const parent = node.parentElement;
      const codes = new Set(postAnchors(parent).map((a) => codeOf(a)?.code));
      if (codes.size > 1 || (codes.size === 1 && !codes.has(own))) break;
      node = parent;
    }
    return node;
  }

  function cleanText(container, handle, timeText) {
    const lines = (container.innerText ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    const out = [];
    const noise = (token) => {
      const t = token.toLowerCase();
      return t === handle.toLowerCase() || token === timeText || UI_WORDS.has(t) || /^[\d.,]+[KkMm]?$/.test(token) || /^\d+\/\d+$/.test(token);
    };
    for (const line of lines) {
      // Drop lines made only of chrome: the handle, the timestamp, button labels and counts.
      if (line.split(/\s+/).every(noise)) continue;
      if (UI_WORDS.has(line.toLowerCase())) continue;
      out.push(line);
    }
    return out.join('\n').slice(0, 4000);
  }

  function mediaKindOf(container) {
    if (container.querySelector('video')) return 'video';
    // Avatars render at ~36 px; post media is much larger.
    const pictures = [...container.querySelectorAll('img')].filter((img) => img.getBoundingClientRect().width >= 100 || Number(img.getAttribute('width')) >= 100);
    if (pictures.length > 1) return 'carousel';
    if (pictures.length === 1) return 'image';
    return 'text';
  }

  function linksOf(container) {
    const out = [];
    for (const a of container.querySelectorAll('a[href]')) {
      let url;
      try {
        url = new URL(a.getAttribute('href'), location.href);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(url.protocol)) continue;
      const host = url.hostname.replace(/^www\./, '');
      const internal = url.origin === location.origin || host === 'threads.com' || host === 'threads.net';
      if (internal && !(host === 'l.threads.com' || url.searchParams.has('u'))) continue;
      out.push(url.href);
      if (out.length >= 20) break;
    }
    return out;
  }

  function readVisible(seen) {
    let added = 0;
    for (const anchor of postAnchors()) {
      const id = codeOf(anchor);
      if (!id || seen.has(id.code)) continue;
      const container = containerOf(anchor);
      const time = anchor.querySelector('time[datetime]');
      seen.set(id.code, {
        url: `https://www.threads.com/@${id.handle}/post/${id.code}`,
        postedAt: time?.getAttribute('datetime') ?? null,
        text: cleanText(container, id.handle, (time?.textContent ?? '').trim()),
        mediaKind: mediaKindOf(container),
        links: linksOf(container),
      });
      added++;
      if (seen.size >= MAX_ITEMS) break;
    }
    return added;
  }

  function scrollerFor(element) {
    for (let node = element?.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  async function waitForPosts() {
    const start = Date.now();
    while (Date.now() - start < FIRST_POSTS_TIMEOUT_MS) {
      if (postAnchors().length) return true;
      await sleep(500);
    }
    return false;
  }

  function looksSignedOut() {
    return !!document.querySelector('input[type="password"], a[href*="/login"], form[action*="login"]');
  }

  const onSaved = () => location.pathname.startsWith('/saved');
  const atBottom = (scroller) => scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
  // Leaving Saved mid-run (Threads is a single-page app) must never submit another page's posts,
  // and must never count as a complete run, so it discards what it read.
  const leftSaved = () => ({ items: [], complete: false, error: 'navigated_away' });

  async function harvest(mode, { onProgress = () => {}, stepWait = STEP_WAIT_MS, emptyRounds = EMPTY_ROUNDS_TO_STOP } = {}) {
    if (!(await waitForPosts())) return { items: [], complete: false, error: looksSignedOut() ? 'threads_signed_out' : 'no_posts_found' };
    await sleep(stepWait); // let the first screen settle
    if (!onSaved()) return leftSaved();
    const seen = new Map();
    if (mode === 'quick') {
      readVisible(seen);
      return { items: [...seen.values()].slice(0, QUICK_COUNT), complete: false };
    }
    // A full run must start at the top: the page may have restored a scroll position, or John
    // may have scrolled while it settled, and rows above a virtualized window are not in the DOM.
    const start = scrollerFor(postAnchors().at(-1));
    if (start.scrollTop > 0) {
      start.scrollTo({ top: 0, behavior: 'instant' });
      await sleep(stepWait);
      if (!onSaved()) return leftSaved();
    }
    readVisible(seen);

    // The run is complete only after `emptyRounds` rounds at the very bottom of the list with
    // nothing new. Rounds with nothing new elsewhere (a tall post, a slow batch) do not count.
    // If scrolling stops moving before the bottom, the run ends incomplete.
    let emptyAtBottom = 0;
    let stuck = 0;
    let rounds = 0;
    let target = 0;
    while (emptyAtBottom < emptyRounds && stuck < emptyRounds && rounds < MAX_ROUNDS && seen.size < MAX_ITEMS) {
      rounds++;
      const anchors = postAnchors();
      const scroller = scrollerFor(anchors.at(-1));
      const before = scroller.scrollTop;
      // Track our own target in steps under one screen so scroll anchoring or re-layout of a
      // virtualized list can never jump us past rows we have not read.
      const step = Math.max(200, Math.floor(scroller.clientHeight * 0.7));
      target = Math.min(target, Math.max(0, scroller.scrollHeight - scroller.clientHeight)) + step;
      scroller.scrollTo({ top: target, behavior: 'instant' });
      if (scroller.scrollTop < target - step) anchors.at(-1)?.scrollIntoView({ block: 'end', behavior: 'instant' });
      await sleep(stepWait + jitter());
      if (!onSaved()) return leftSaved();
      const added = readVisible(seen);
      const bottom = atBottom(scroller);
      emptyAtBottom = !added && bottom ? emptyAtBottom + 1 : 0;
      stuck = !added && !bottom && Math.abs(scroller.scrollTop - before) < 1 ? stuck + 1 : 0;
      onProgress(seen.size);
    }
    return { items: [...seen.values()], complete: emptyAtBottom >= emptyRounds && seen.size < MAX_ITEMS };
  }

  // Test hook: a plain page (not threads.com) can load this file to exercise the harvester.
  if (globalThis.__SOCIALS_HARVEST_TEST__) {
    globalThis.__SOCIALS_HARVEST_TEST__.api = { harvest, atBottom, readVisible, containerOf, cleanText, mediaKindOf, linksOf, postAnchors };
    return;
  }

  let running = false;
  async function maybeRun() {
    if (running || !location.pathname.startsWith('/saved')) return;
    const mode = location.hash === '#sync' ? 'full' : 'quick';
    let permit;
    try {
      permit = await chrome.runtime.sendMessage({ type: 'may-harvest', mode });
    } catch {
      return; // extension reloaded; nothing to do
    }
    if (!permit?.ok) return;
    running = true;
    try {
      const result = await harvest(mode, { onProgress: (found) => chrome.runtime.sendMessage({ type: 'progress', found }).catch(() => {}) });
      await chrome.runtime.sendMessage({ type: 'harvest', mode, ...result });
    } catch (error) {
      await chrome.runtime.sendMessage({ type: 'harvest', mode, items: [], complete: false, error: String(error?.message ?? error).slice(0, 200) }).catch(() => {});
    } finally {
      running = false;
    }
  }

  maybeRun();
  // Threads is a single-page app: also run when it navigates to /saved without a reload.
  let lastPath = location.pathname + location.hash;
  if (globalThis.navigation?.addEventListener) {
    navigation.addEventListener('navigatesuccess', () => {
      const now = location.pathname + location.hash;
      if (now !== lastPath) {
        lastPath = now;
        maybeRun();
      }
    });
  } else {
    setInterval(() => {
      const now = location.pathname + location.hash;
      if (now !== lastPath) {
        lastPath = now;
        maybeRun();
      }
    }, 1500);
  }
})();
