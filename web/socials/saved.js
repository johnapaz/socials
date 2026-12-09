// Saved tab. Visitors see the public shelf (official embeds + John's public note). The owner sees the workspace.
import { ago, announce, api, date, h, replace, time, toast, weekKey } from './dom.js';

export const STATUSES = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'to-try', label: 'To try' },
  { id: 'doing', label: 'Doing' },
  { id: 'done', label: 'Done' },
  { id: 'learned', label: 'Learned' },
  { id: 'let-go', label: 'Let go' },
];
const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.id, s.label]));
const VIEWS = [
  { id: 'deck', label: 'Deck' },
  { id: 'board', label: 'Board' },
  { id: 'themes', label: 'Themes' },
  { id: 'projects', label: 'By project' },
  { id: 'toolbox', label: 'Toolbox' },
  { id: 'timeline', label: 'Timeline' },
];
const MEDIA = { text: 'Text', image: 'Image', carousel: 'Carousel', video: 'Video', link: 'Link' };
const STALE_MS = 6 * 3600_000;
const ACTED = new Set(['doing', 'done', 'learned']);

const savedAt = (s) => (s.backfill ? s.postedAt ?? s.firstSeenAt : s.firstSeenAt);
const isSnoozed = (s, now = Date.now()) => s.meta.snoozeUntil && Date.parse(s.meta.snoozeUntil) > now;
const voyDone = (s, kind) => s.actions.find((a) => a.kind === kind && a.state === 'done');

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let embedScript;
function loadEmbeds() {
  embedScript?.remove();
  embedScript = h('script', { src: 'https://www.threads.com/embed.js', async: true });
  document.body.append(embedScript);
}

function embed(url) {
  return h('blockquote', { class: 'text-post-media', 'data-text-post-permalink': url, 'data-text-post-version': '0' }, h('a', { href: url, rel: 'noopener', target: '_blank' }, 'View this post on Threads'));
}

export function createSaved({ root, mode, onSignedOut }) {
  const state = {
    saves: [],
    status: null,
    targets: null,
    view: sessionStorage.getItem('socials-view') ?? 'deck',
    selectedId: null,
    q: '',
    theme: null,
    includeRemoved: false,
    deck: null,
    deckSeen: new Set(), // cards acted on or skipped this deck; others stay, even when a search hid them
    toolbox: null,
    syncing: null,
    lastRunId: 0,
    loaded: false,
  };
  const els = {};
  // Bumped when the owner's sign-in ends. A response that arrives after that, or while the page
  // is in visitor mode, must not put private data back on screen or in memory.
  let epoch = 0;
  const stillOwner = (e) => e === epoch && mode() === 'owner';
  // Bumped by every render of the root. A shelf response that arrives after a newer render (for
  // example the owner switched to visitor view and straight back) must not replace it.
  let view = 0;

  // ---------- Public shelf ----------
  async function renderPublic() {
    const mine = ++view;
    const current = () => mine === view && mode() !== 'owner';
    replace(root, h('p', { class: 'muted', 'aria-busy': 'true' }, 'Loading the shelf…'));
    try {
      const { items } = await api('/socials/api/public/threads/shelf');
      if (!current()) return;
      if (!items.length) {
        replace(root, h('div', { class: 'empty' }, h('h2', {}, 'Nothing on the shelf yet'), h('p', {}, 'John shares a few saved posts here when they’re worth passing on.')));
        return;
      }
      replace(
        root,
        h('p', { class: 'muted' }, 'Posts from other people that John saved and thinks are worth your time.'),
        h(
          'ul',
          { class: 'shelf', role: 'list' },
          items.map((item) =>
            h(
              'li',
              { class: 'shelf-item' },
              item.publicNote ? h('p', { class: 'shelf-note' }, item.publicNote) : null,
              embed(item.url),
              item.themes.length ? h('ul', { class: 'chips', 'aria-label': 'Themes' }, item.themes.map((t) => h('li', { class: 'chip' }, t))) : null,
            ),
          ),
        ),
      );
      loadEmbeds();
    } catch (error) {
      if (!current()) return;
      replace(root, h('p', { class: 'error', role: 'alert' }, `The shelf didn’t load: ${error.message}`));
    }
  }

  // ---------- Data ----------
  async function loadOwner() {
    const e = epoch;
    const [savesRes, status] = await Promise.all([api(`/socials/api/owner/threads/saves${state.includeRemoved ? '?includeRemoved=1' : ''}`), api('/socials/api/owner/status')]);
    if (e !== epoch) return; // signed out while loading
    state.saves = savesRes.items;
    state.toolbox = null; // derived from the saves; rebuilt the next time Toolbox is shown
    state.status = status;
    state.lastRunId = Math.max(state.lastRunId, status.sync.last?.id ?? 0);
    if (status.configured.voy && !state.targets) {
      api('/socials/api/owner/voy/targets')
        .then((t) => {
          if (e !== epoch) return;
          state.targets = t;
          if (['projects'].includes(state.view)) renderView();
        })
        .catch(() => (state.targets = { configured: true, spaces: [], efforts: [], error: true }));
    }
    state.loaded = true;
  }

  const byId = (id) => state.saves.find((s) => s.id === id);
  // Background reloads replace state.saves, so a control may still hold an older copy of its save.
  // Server answers are merged into the current copy (found by id) as well as the one the control holds.
  function mergeSave(save, fresh) {
    if (!fresh) return save;
    const current = byId(save.id);
    if (current && current !== save) Object.assign(current, fresh);
    Object.assign(save, fresh);
    return current ?? save;
  }
  const spaceName = (id) => state.targets?.spaces?.find((s) => s.id === id)?.name ?? 'Unknown Space';

  async function patch(save, body, message, onSaved) {
    try {
      const e = epoch;
      const updated = await api(`/socials/api/owner/threads/saves/${save.id}`, { method: 'PATCH', body });
      if (e !== epoch) return null;
      mergeSave(save, updated);
      onSaved?.();
      if (message) announce(message);
      renderAll({ keepDeck: true });
      return updated;
    } catch (error) {
      handleError(error, 'That change didn’t save');
      return null;
    }
  }

  // The owner's sign-in ended (401). Drop every private thing from memory and the screen
  // (workspace, open dialogs, cached saves) before showing the public shelf.
  function closePrivateDialogs() {
    for (const id of ['detail-dialog', 'voy-dialog', 'theme-dialog']) {
      const dialog = document.getElementById(id);
      if (!dialog) continue;
      dialog.onclose = null; // a pending Voy or rename choice must not run
      if (dialog.open) dialog.close();
      if (id === 'detail-dialog') replace(document.getElementById('detail-dialog-body'));
    }
  }

  function signedOut() {
    epoch++;
    closePrivateDialogs();
    Object.assign(state, { saves: [], status: null, targets: null, toolbox: null, deck: null, deckSeen: new Set(), selectedId: null, loaded: false });
    for (const key of Object.keys(els)) delete els[key];
    onSignedOut?.();
    renderPublic();
  }

  function handleError(error, prefix) {
    if (error.status === 401) {
      signedOut();
      toast('Your sign-in expired. Sign in again to keep working.');
      return;
    }
    toast(`${prefix}: ${error.message}`);
  }

  // ---------- Summary ----------
  // When a save was last acted on: a status change to an acted-on status, or a Voy action completing.
  // The weekly count and the overall "Acted on" count use the same definition.
  function lastActedAt(save) {
    const times = save.actions.filter((a) => a.state === 'done').map((a) => Date.parse(a.updatedAt ?? a.createdAt));
    if (ACTED.has(save.meta.status) && save.meta.statusChangedAt) times.push(Date.parse(save.meta.statusChangedAt));
    return Math.max(-Infinity, ...times.filter(Number.isFinite));
  }

  function summary() {
    const active = state.saves.filter((s) => !s.removedAt);
    const now = Date.now();
    const monday = Date.parse(`${weekKey(new Date().toISOString())}T00:00:00`);
    const thisWeek = active.filter((s) => !s.backfill && Date.parse(s.firstSeenAt) >= monday).length;
    const acted = active.filter((s) => ACTED.has(s.meta.status) || s.actions.some((a) => a.state === 'done'));
    const actedThisWeek = acted.filter((s) => lastActedAt(s) >= monday).length;
    const untouched = active.filter((s) => s.meta.status === 'inbox').sort((a, b) => savedAt(a).localeCompare(savedAt(b)))[0];
    const themeCounts = new Map();
    for (const s of active) for (const t of s.meta.themes) themeCounts.set(t, (themeCounts.get(t) ?? 0) + 1);
    const topTheme = [...themeCounts].sort((a, b) => b[1] - a[1])[0];
    const pick = active
      .filter((s) => ['inbox', 'to-try'].includes(s.meta.status) && !isSnoozed(s, now) && s.meta.nextStep)
      .sort((a, b) => (b.meta.status === 'to-try') - (a.meta.status === 'to-try') || (a.meta.effortMin ?? 15) - (b.meta.effortMin ?? 15) || (b.meta.projectMatches.length > 0) - (a.meta.projectMatches.length > 0) || savedAt(a).localeCompare(savedAt(b)))[0];
    return h(
      'div',
      { class: 'summary', role: 'group', 'aria-label': 'Summary' },
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Saved this week'), h('div', { class: 'value' }, String(thisWeek))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Acted on'), h('div', { class: 'value' }, `${acted.length}`), h('div', { class: 'small muted' }, `${actedThisWeek} this week · ${active.length} saved`)),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Oldest untouched'), h('div', { class: 'value' }, untouched ? ago(savedAt(untouched)) : 'None'), untouched ? h('button', { type: 'button', class: 'quiet small', onclick: () => select(untouched.id) }, 'Open it') : null),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Top theme'), h('div', { class: 'value' }, topTheme ? topTheme[0] : '—'), topTheme ? h('div', { class: 'small muted' }, `${topTheme[1]} saves`) : null),
      pick
        ? h('div', { class: 'tile pick' }, h('div', { class: 'label' }, 'Do this now'), h('div', { class: 'value' }, pick.meta.nextStep), h('div', { class: 'btnrow' }, h('span', { class: 'small muted' }, `~${pick.meta.effortMin ?? '?'} min · @${pick.handle}`), h('button', { type: 'button', class: 'primary', onclick: () => select(pick.id) }, 'Open')))
        : null,
    );
  }

  // ---------- Sync ----------
  const extensionPresent = () => !!document.documentElement.dataset.socialsExtension;

  function syncbar() {
    const s = state.status?.sync;
    const last = s?.last;
    const unenriched = state.saves.filter((x) => !x.removedAt && !x.meta.enrichedAt).length;
    let message;
    if (state.syncing) message = state.syncing.message ?? 'Syncing from threads.com…';
    else if (last) message = `Last synced ${ago(last.finishedAt ?? last.startedAt)} · ${s.active} saved${last.error ? ` · ${last.error}` : ''}`;
    else message = 'Not synced yet.';
    const hint = extensionPresent() ? null : h('span', { class: 'small muted' }, 'Sync from your computer: it needs the Socials extension in Chrome.');
    return h(
      'div',
      { class: 'syncbar' },
      h('div', {}, h('div', { role: 'status', 'aria-live': 'polite' }, message), hint),
      h(
        'div',
        { class: 'actions' },
        unenriched && state.status?.configured.anthropic ? h('button', { type: 'button', onclick: summariseAll, disabled: !!state.enriching }, state.enriching ? `Summarising… ${state.enriching}` : `Summarise ${unenriched}`) : null,
        h('button', { type: 'button', class: 'primary', onclick: () => requestSync('button'), disabled: !!state.syncing }, state.syncing ? 'Syncing…' : 'Sync'),
      ),
    );
  }

  function requestSync(trigger) {
    if (!extensionPresent()) {
      if (trigger === 'button') {
        toast('Sync runs in Chrome on your computer with the Socials extension. Opening your Saved page…');
        window.open('https://www.threads.com/saved#sync', '_blank', 'noopener');
      }
      return;
    }
    state.syncing = { trigger, startedAt: Date.now(), message: 'Opening your Saved page on Threads…' };
    renderSyncbar();
    window.postMessage({ source: 'socials-site', type: 'sync-request', trigger }, location.origin);
    pollRuns();
  }

  async function pollRuns() {
    const started = Date.now();
    while (state.syncing && Date.now() - started < 5 * 60_000) {
      await new Promise((r) => setTimeout(r, 5000));
      if (!state.syncing) return;
      try {
        const { items } = await api('/socials/api/owner/threads/sync-runs');
        const done = items.find((r) => r.id > state.lastRunId && r.finishedAt && r.mode === 'full');
        if (done) return finishSync({ found: done.found, new: done.new, removed: done.removed, note: done.error });
      } catch {
        /* keep waiting */
      }
    }
    if (state.syncing) {
      state.syncing = null;
      toast('Sync didn’t report back. Check the Threads tab or try again.');
      renderSyncbar();
    }
  }

  async function finishSync(result) {
    state.syncing = null;
    await loadOwner().catch(() => {});
    const msg = `Sync finished: ${result.found ?? 0} found, ${result.new ?? 0} new${result.removed ? `, ${result.removed} no longer saved` : ''}.`;
    announce(msg);
    toast(result.note ? `${msg} ${result.note}` : msg);
    state.deck = null;
    renderAll();
    watchEnrichment();
  }

  // A sync hands new saves to enrichment in the background (the response does not wait for the
  // model), so keep reloading while cards are still waiting for a first summary: every 5 s for up to
  // 3 minutes, stopping as soon as none is pending, on sign-out, or when a newer watch starts.
  const ENRICH_POLL_MS = 5000;
  const ENRICH_POLL_TRIES = 36;
  const pendingSummary = (s) => !s.removedAt && !s.meta.enrichedAt && !s.meta.enrichError;
  async function watchEnrichment() {
    if (!state.status?.configured.anthropic || !state.saves.some(pendingSummary)) return;
    const e = epoch;
    const token = (state.enrichWatch = {});
    for (let i = 0; i < ENRICH_POLL_TRIES; i++) {
      await new Promise((r) => setTimeout(r, ENRICH_POLL_MS));
      if (e !== epoch || state.enrichWatch !== token || mode() !== 'owner') return;
      const before = state.saves.filter(pendingSummary).length;
      try {
        await loadOwner();
      } catch {
        continue;
      }
      if (e !== epoch || state.enrichWatch !== token) return;
      const after = state.saves.filter(pendingSummary).length;
      if (after !== before) renderAll({ keepDeck: true });
      if (!after) return;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.source !== 'socials-extension') return;
    if (data.type === 'sync-progress' && state.syncing) {
      state.syncing.message = data.found ? `Syncing… ${data.found} found so far` : 'Syncing from threads.com…';
      renderSyncbar();
    } else if (data.type === 'sync-done') {
      if (data.runId) state.lastRunId = Math.max(state.lastRunId, data.runId - 1);
      finishSync(data.summary ?? {});
    } else if (data.type === 'sync-error') {
      state.syncing = null;
      toast(data.message ?? 'Sync failed.');
      renderSyncbar();
    }
  });

  function maybeSyncOnLoad() {
    const last = state.status?.sync?.lastFull;
    const age = last ? Date.now() - Date.parse(last.finishedAt ?? last.startedAt) : Infinity;
    if (age > STALE_MS && extensionPresent()) requestSync('stale');
  }

  async function summariseAll() {
    state.enriching = '…';
    renderSyncbar();
    try {
      for (let round = 0; round < 20; round++) {
        const r = await api('/socials/api/owner/threads/enrich', { method: 'POST', body: {} });
        state.enriching = `${r.remaining} left`;
        renderSyncbar();
        if (r.retryingLater) state.retryingLater = r.retryingLater;
        if (!r.remaining || !r.enriched) break;
      }
      if (state.retryingLater) toast(`${state.retryingLater} couldn’t be summarised yet; they’ll be retried automatically, or use Summarise on the card.`);
      state.retryingLater = 0;
      await loadOwner();
    } catch (error) {
      handleError(error, 'Summaries stopped');
    } finally {
      state.enriching = null;
      renderAll({ keepDeck: true });
    }
  }

  // ---------- Cards ----------
  function chips(save) {
    return [
      save.meta.themes.length ? h('ul', { class: 'chips', 'aria-label': 'Themes' }, save.meta.themes.map((t) => h('li', { class: 'chip' }, t))) : null,
      save.meta.projectMatches.length && state.targets?.spaces?.length
        ? h('ul', { class: 'chips', 'aria-label': 'Matching projects' }, save.meta.projectMatches.map((m) => h('li', { class: 'chip project' }, spaceName(m.spaceId))))
        : null,
    ];
  }

  function card(save, { board = false } = {}) {
    const current = save.id === state.selectedId;
    const inVoy = save.actions.filter((a) => a.state === 'done');
    return h(
      'li',
      { class: 'card', dataset: { status: save.meta.status, id: String(save.id) }, 'aria-current': current ? 'true' : null },
      h(
        'button',
        { type: 'button', class: 'open', onclick: () => select(save.id), 'aria-label': `${save.meta.gist ?? `Post by @${save.handle}`}. Open details.` },
        save.meta.gist ? h('p', { class: 'gist' }, save.meta.gist) : h('p', { class: 'snippet' }, save.text ? save.text.slice(0, 160) : `Post by @${save.handle}`),
        save.meta.nextStep ? h('p', { class: 'snippet' }, `Next: ${save.meta.nextStep}`) : !save.meta.enrichedAt ? h('p', { class: 'snippet' }, save.meta.enrichError ? 'Summary failed; try again from details.' : 'Not summarised yet.') : null,
      ),
      chips(save),
      h(
        'div',
        { class: 'row' },
        board ? h('button', { type: 'button', class: 'grip', 'aria-label': `Drag to another column: ${save.meta.gist ?? save.handle}`, title: 'Drag to move' }, '⠿') : null,
        h('span', {}, `@${save.handle}`),
        h('span', {}, MEDIA[save.mediaKind] ?? save.mediaKind),
        save.meta.effortMin ? h('span', {}, `~${save.meta.effortMin} min`) : null,
        !board ? h('span', { class: 'chip status' }, STATUS_LABEL[save.meta.status]) : null,
        isSnoozed(save) ? h('span', {}, `Snoozed until ${date(save.meta.snoozeUntil)}`) : null,
        inVoy.length ? h('span', { class: 'in-voy' }, 'In Voy') : null,
        save.removedAt ? h('span', {}, 'Unsaved on Threads') : null,
        board
          ? h(
              'label',
              {},
              h('span', { class: 'visually-hidden' }, 'Status'),
              h('select', { onchange: (e) => patch(save, { status: e.target.value }, `Moved to ${STATUS_LABEL[e.target.value]}`) }, STATUSES.map((s) => h('option', { value: s.id, selected: s.id === save.meta.status }, s.label))),
            )
          : null,
      ),
    );
  }

  function filtered() {
    const q = state.q.trim().toLowerCase();
    return state.saves.filter((s) => {
      if (state.theme && !s.meta.themes.includes(state.theme)) return false;
      if (!q) return true;
      return [s.meta.gist, s.meta.nextStep, s.text, s.handle, ...s.meta.themes, s.meta.privateNote].some((x) => x?.toLowerCase().includes(q));
    });
  }

  // ---------- Detail ----------
  function voyLink(action) {
    const base = state.status?.voy.appUrl ?? 'https://voy.ac';
    return h('a', { href: `${base}/#/spaces/${action.spaceId}`, target: '_blank', rel: 'noopener' }, `In Voy ↗ (${action.kind === 'voy_task' ? 'task' : 'resource'} in ${spaceName(action.spaceId)})`);
  }

  function detail(save, { headingId = 'detail-title', heading = 'h2' } = {}) {
    const m = save.meta;
    const linksOk = state.status?.voy.linkResources !== false;
    const task = voyDone(save, 'voy_task');
    const resource = voyDone(save, 'voy_resource');
    const noteInput = (key, label, value, max) =>
      h('label', {}, label, h('textarea', { maxlength: max, dataset: { draft: `${save.id}:${key}` }, onchange: commitDraft(save, key, label), onblur: commitDraft(save, key, label) }, value ?? ''));
    return h(
      'article',
      { class: 'detail', 'aria-labelledby': headingId },
      h(heading, { id: headingId }, m.gist ?? `Post by @${save.handle}`),
      h('p', { class: 'small muted' }, `@${save.handle} · posted `, time(save.postedAt), save.backfill ? ' · saved before sync began' : [' · first seen ', time(save.firstSeenAt)], ` · ${MEDIA[save.mediaKind]}`),
      m.nextStep ? h('p', { class: 'next' }, h('strong', {}, 'Next step: '), m.nextStep, m.effortMin ? ` (~${m.effortMin} min)` : '') : null,
      chips(save),
      m.projectMatches.length ? h('ul', { class: 'small' }, m.projectMatches.map((p) => h('li', {}, h('strong', {}, spaceName(p.spaceId)), `: ${p.why}`))) : null,
      h(
        'div',
        { class: 'btnrow' },
        h('a', { href: save.url, target: '_blank', rel: 'noopener' }, 'Open on Threads ↗'),
        state.status?.configured.anthropic ? h('button', { type: 'button', class: 'quiet', onclick: () => reEnrich(save) }, m.enrichedAt ? 'Re-summarise' : 'Summarise') : null,
      ),
      h(
        'section',
        { 'aria-label': 'Status' },
        h('h3', {}, 'Status'),
        h('div', { class: 'btnrow' }, STATUSES.map((s) => h('button', { type: 'button', 'aria-pressed': String(m.status === s.id), class: m.status === s.id ? 'primary' : '', onclick: () => patch(save, { status: s.id }, `Marked ${s.label}`) }, s.label))),
        h('div', { class: 'btnrow' }, h('span', { class: 'small muted' }, isSnoozed(save) ? `Snoozed until ${date(m.snoozeUntil)}.` : 'Later:'), [3, 7].map((d) => h('button', { type: 'button', onclick: () => patch(save, { snoozeDays: d }, `Snoozed ${d} days`) }, `${d} days`)), isSnoozed(save) ? h('button', { type: 'button', class: 'quiet', onclick: () => patch(save, { snoozeUntil: null }, 'Snooze cleared') }, 'Clear') : null),
      ),
      h(
        'section',
        { 'aria-label': 'Voy' },
        h('h3', {}, 'Voy'),
        !state.status?.configured.voy
          ? h('p', { class: 'small muted' }, 'Voy isn’t connected yet. Add the Voy assistant key to turn on these buttons (docs/setup.md).')
          : h(
              'div',
              { class: 'btnrow' },
              task ? voyLink(task) : h('button', { type: 'button', onclick: () => openVoy(save, 'voy_task') }, 'Make it a task'),
              resource ? voyLink(resource) : h('button', { type: 'button', onclick: () => openVoy(save, 'voy_resource'), disabled: !linksOk, title: linksOk ? null : 'Voy can’t store links yet' }, 'Add as resource'),
            ),
        linksOk ? null : h('p', { class: 'small muted' }, 'Add as resource needs the Voy update that stores links. Tasks work now.'),
        save.actions.filter((a) => a.state === 'failed').map((a) => h('p', { class: 'small error' }, `Last ${a.kind === 'voy_task' ? 'task' : 'resource'} attempt failed: ${a.error}`)),
      ),
      h(
        'section',
        { 'aria-label': 'Notes and sharing' },
        h('h3', {}, 'Notes'),
        noteInput('privateNote', 'Private note', m.privateNote, 4000),
        h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: m.isPublic, onchange: (e) => patch(save, { isPublic: e.target.checked }, e.target.checked ? 'Shown on the public shelf' : 'Removed from the public shelf') }), 'Show on the public shelf'),
        noteInput('publicNote', 'Public note (shown with the embed)', m.publicNote, 500),
        h('label', {}, 'Themes (comma-separated)', h('input', { type: 'text', value: m.themes.join(', '), dataset: { draft: `${save.id}:themes` }, onchange: commitDraft(save, 'themes', 'Themes', (v) => v.split(',')), onblur: commitDraft(save, 'themes', 'Themes', (v) => v.split(',')) })),
      ),
      save.links.length || m.tools.length
        ? h(
            'section',
            { 'aria-label': 'Links and tools' },
            h('h3', {}, 'Links and tools'),
            h('ul', { class: 'links' }, [...m.tools.map((t) => h('li', {}, t.url ? h('a', { href: t.url, target: '_blank', rel: 'noopener' }, t.name) : t.name)), ...save.links.filter((l) => !m.tools.some((t) => t.url === l)).map((l) => h('li', {}, h('a', { href: l, target: '_blank', rel: 'noopener noreferrer' }, l)))]),
          )
        : null,
      save.text ? h('section', {}, h('details', {}, h('summary', {}, 'Captured text (private)'), h('p', { class: 'captured' }, save.text))) : null,
    );
  }

  async function reEnrich(save) {
    toast('Summarising…', { ms: 2000 });
    try {
      const e = epoch;
      const r = await api(`/socials/api/owner/threads/saves/${save.id}/enrich`, { method: 'POST', body: {} });
      if (e !== epoch) return;
      mergeSave(save, r.save);
      state.toolbox = null; // the card's tools may have changed
      renderAll({ keepDeck: true });
      // The endpoint answers 200 with enriched: 0 when the model refused or failed; the card keeps
      // its previous summary and the failure is shown, never reported as an update.
      if (!r.enriched) toast(`Summary failed: ${r.errors?.[0]?.error ?? 'no summary was produced'}. The previous summary is kept; it will be retried automatically.`);
      else announce('Summary updated');
    } catch (error) {
      handleError(error, 'Summary failed');
    }
  }

  function detailPaneVisible() {
    return els.detail && getComputedStyle(els.detail).display !== 'none';
  }

  function select(id) {
    if (mode() !== 'owner') return;
    state.selectedId = id;
    const save = byId(id);
    if (!save) return;
    els.panes?.classList.add('has-detail');
    renderView();
    renderDetail();
    if (detailPaneVisible()) {
      els.detail.focus({ preventScroll: false });
    } else {
      const dialog = document.getElementById('detail-dialog');
      const body = document.getElementById('detail-dialog-body');
      replace(body, h('button', { type: 'button', class: 'dialog-close', onclick: () => dialog.close() }, 'Close'), detail(save, { headingId: 'detail-dialog-title', heading: 'h1' }));
      if (!dialog.open) dialog.showModal();
    }
  }

  function renderDetail() {
    if (!els.detail || mode() !== 'owner') return;
    const save = byId(state.selectedId);
    if (!save) {
      els.panes.classList.remove('has-detail');
      replace(els.detail);
      return;
    }
    replace(els.detail, detail(save));
    const dialog = document.getElementById('detail-dialog');
    if (dialog.open) replace(document.getElementById('detail-dialog-body'), h('button', { type: 'button', class: 'dialog-close', onclick: () => dialog.close() }, 'Close'), detail(save, { headingId: 'detail-dialog-title', heading: 'h1' }));
  }

  // ---------- Voy dialog ----------
  async function openVoy(save, kind) {
    const dialog = document.getElementById('voy-dialog');
    const spaceSel = document.getElementById('voy-space');
    const effortSel = document.getElementById('voy-effort');
    const e = epoch;
    try {
      if (!state.targets || state.targets.error) {
        const targets = await api('/socials/api/owner/voy/targets');
        if (!stillOwner(e)) return; // signed out or switched to visitor view meanwhile
        state.targets = targets;
      }
    } catch (error) {
      if (!stillOwner(e)) return;
      return handleError(error, 'Voy didn’t answer');
    }
    if (!stillOwner(e)) return;
    const spaces = state.targets.spaces ?? [];
    if (!spaces.length) return toast('No Voy Spaces found.');
    const top = save.meta.projectMatches[0]?.spaceId;
    replace(spaceSel, spaces.map((s) => h('option', { value: s.id, selected: s.id === top }, s.name)));
    const fillEfforts = () => {
      const efforts = (state.targets.efforts ?? []).filter((e) => e.spaceId === spaceSel.value);
      replace(effortSel, h('option', { value: '' }, 'Directly in the Space'), efforts.map((e) => h('option', { value: e.id }, e.name)));
      const why = save.meta.projectMatches.find((m) => m.spaceId === spaceSel.value)?.why;
      document.getElementById('voy-why').textContent = why ? `Why it matches: ${why}` : '';
    };
    spaceSel.onchange = fillEfforts;
    fillEfforts();
    document.getElementById('voy-dialog-title').textContent = kind === 'voy_task' ? 'Make it a task' : 'Add as resource';
    document.getElementById('voy-dialog-desc').textContent =
      kind === 'voy_task' ? `Creates the task “${save.meta.nextStep ?? save.meta.gist ?? 'Look at this post'}” and links the post.` : `Links this post (${save.meta.gist ?? `@${save.handle}`}) to the Space or Effort.`;
    document.getElementById('voy-confirm').textContent = kind === 'voy_task' ? 'Create task' : 'Add resource';
    dialog.returnValue = '';
    dialog.onclose = async () => {
      const choice = dialog.returnValue;
      dialog.returnValue = '';
      if (choice !== 'confirm') return;
      toast('Sending to Voy…', { ms: 2500 });
      try {
        const r = await api(`/socials/api/owner/threads/saves/${save.id}/voy`, { method: 'POST', body: { kind, spaceId: spaceSel.value, effortId: effortSel.value || null } });
        mergeSave(save, r.save);
        const msg = r.already ? 'Already in Voy.' : kind === 'voy_task' ? 'Task created in Voy.' : 'Added to Voy.';
        toast(r.note ? `${msg} ${r.note}` : msg);
        announce(msg);
        renderAll({ keepDeck: true });
      } catch (error) {
        handleError(error, 'Voy didn’t accept it');
        await loadOwner().catch(() => {});
        renderAll({ keepDeck: true });
      }
    };
    dialog.showModal();
  }

  // ---------- Views ----------
  function deckView() {
    if (!state.deck) {
      const now = Date.now();
      const candidates = state.saves.filter((s) => !s.removedAt && ['inbox', 'to-try'].includes(s.meta.status) && !isSnoozed(s, now));
      state.deck = [...shuffle(candidates.filter((s) => s.meta.status === 'to-try')), ...shuffle(candidates.filter((s) => s.meta.status === 'inbox'))].map((s) => s.id);
      state.deckSeen = new Set();
    }
    const narrowed = !!(state.q.trim() || state.theme);
    const matches = new Set(filtered().map((s) => s.id));
    const remaining = state.deck.filter((id) => !state.deckSeen.has(id)).map(byId).filter((s) => s && matches.has(s.id) && ['inbox', 'to-try'].includes(s.meta.status) && !isSnoozed(s));
    const save = remaining[0];
    if (!save && narrowed) return h('div', { class: 'empty' }, h('h2', {}, 'No cards match'), h('p', {}, 'Nothing left in the deck matches this search. Clear it to see the rest.'));
    if (!save) return h('div', { class: 'empty' }, h('h2', {}, 'Deck cleared'), h('p', {}, 'Nothing in Inbox or To try right now. Snoozed cards come back on their date.'), h('button', { type: 'button', onclick: () => ((state.deck = null), renderView()) }, 'Shuffle again'));
    const next = (statusBody, message) => async () => {
      if (await patch(save, statusBody, message)) {
        state.deckSeen.add(save.id);
        renderView();
        els.view.querySelector('.deck .card')?.focus();
      }
    };
    const task = voyDone(save, 'voy_task');
    const resource = voyDone(save, 'voy_resource');
    const voyReady = state.status?.configured.voy;
    return h(
      'div',
      { class: 'deck' },
      h('p', { class: 'deck-count' }, `${remaining.length} to go`),
      h(
        'article',
        { class: 'card', tabindex: '-1', dataset: { status: save.meta.status }, 'aria-labelledby': 'deck-gist' },
        h('p', { class: 'gist', id: 'deck-gist' }, save.meta.gist ?? `Post by @${save.handle}`),
        save.meta.nextStep ? h('p', {}, h('strong', {}, 'Next: '), save.meta.nextStep, save.meta.effortMin ? ` (~${save.meta.effortMin} min)` : '') : h('p', { class: 'muted' }, save.text ? save.text.slice(0, 240) : 'Not summarised yet.'),
        chips(save),
        h('div', { class: 'row' }, h('span', {}, `@${save.handle}`), h('span', {}, STATUS_LABEL[save.meta.status]), h('a', { href: save.url, target: '_blank', rel: 'noopener' }, 'Open on Threads ↗'), h('button', { type: 'button', class: 'quiet', onclick: () => select(save.id) }, 'Details')),
      ),
      h(
        'div',
        { class: 'deck-actions', role: 'group', 'aria-label': 'Card actions' },
        h('button', { type: 'button', class: 'primary', onclick: next({ status: 'done' }, 'Marked done') }, 'Did it'),
        h('button', { type: 'button', onclick: next({ status: 'learned' }, 'Marked learned') }, 'Learned it'),
        h('button', { type: 'button', onclick: next({ snoozeDays: 3 }, 'Snoozed 3 days') }, 'Later · 3 days'),
        h('button', { type: 'button', onclick: next({ snoozeDays: 7 }, 'Snoozed 7 days') }, 'Later · 7 days'),
        h('button', { type: 'button', onclick: next({ status: 'let-go' }, 'Let go') }, 'Let go'),
        task ? h('span', { class: 'small' }, voyLink(task)) : h('button', { type: 'button', disabled: !voyReady, onclick: () => openVoy(save, 'voy_task') }, 'Make task'),
        resource ? h('span', { class: 'small' }, voyLink(resource)) : h('button', { type: 'button', disabled: !voyReady || state.status?.voy.linkResources === false, onclick: () => openVoy(save, 'voy_resource') }, 'Add resource'),
        h('button', { type: 'button', class: 'quiet', onclick: () => (state.deckSeen.add(save.id), renderView()) }, 'Skip'),
      ),
    );
  }

  function boardView() {
    const list = filtered().filter((s) => !s.removedAt);
    const board = h(
      'div',
      { class: 'board', role: 'list', 'aria-label': 'Board by status' },
      STATUSES.map((st) => {
        const items = list.filter((s) => s.meta.status === st.id);
        return h('section', { class: 'column', role: 'listitem', dataset: { column: st.id, status: st.id }, 'aria-labelledby': `col-${st.id}` }, h('h2', { id: `col-${st.id}` }, st.label, h('span', { class: 'muted' }, String(items.length))), h('ul', { class: 'cards' }, items.map((s) => card(s, { board: true }))));
      }),
    );
    enableDrag(board);
    return board;
  }

  // Pointer drag between columns. Keyboard and screen-reader users use the Status select on each card.
  function enableDrag(board) {
    let drag = null;
    const clearTarget = () => board.querySelectorAll('[data-drop-target]').forEach((c) => c.removeAttribute('data-drop-target'));
    const end = (commit) => {
      if (!drag) return;
      const { item, column, save } = drag;
      item.classList.remove('dragging');
      item.style.translate = '';
      clearTarget();
      drag = null;
      if (commit && column && column !== save.meta.status) patch(save, { status: column }, `Moved to ${STATUS_LABEL[column]}`);
    };
    board.addEventListener('pointerdown', (event) => {
      const grip = event.target.closest('.grip');
      if (!grip || drag || event.button !== 0) return;
      const item = grip.closest('.card');
      const save = byId(Number(item.dataset.id));
      grip.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, item, save, x: event.clientX, y: event.clientY, column: save.meta.status };
      item.classList.add('dragging');
      event.preventDefault();
    });
    board.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.item.style.translate = `${event.clientX - drag.x}px ${event.clientY - drag.y}px`;
      const col = document.elementFromPoint(event.clientX, event.clientY)?.closest('.column');
      clearTarget();
      if (col) {
        drag.column = col.dataset.column;
        if (drag.column !== drag.save.meta.status) col.setAttribute('data-drop-target', '');
      }
    });
    board.addEventListener('pointerup', (event) => event.pointerId === drag?.pointerId && end(true));
    board.addEventListener('pointercancel', () => end(false));
    board.addEventListener('lostpointercapture', () => drag && end(true));
    document.addEventListener('keydown', (event) => event.key === 'Escape' && drag && end(false));
  }

  function listGroups(groups) {
    if (!groups.length) return h('div', { class: 'empty' }, h('p', {}, 'Nothing to show.'));
    return h('div', { class: 'groups' }, groups.map((g) => h('section', { class: 'group', 'aria-label': g.title }, h('h2', {}, g.title, g.meta ? h('span', { class: 'small muted' }, g.meta) : null), g.note ? h('p', { class: 'why' }, g.note) : null, h('ul', { class: 'cards' }, g.items.map((s) => [card(s), g.why?.(s) ? h('li', { class: 'why' }, `Why: ${g.why(s)}`) : null])))));
  }

  function themesView() {
    const list = filtered().filter((s) => !s.removedAt);
    const themes = new Map();
    for (const s of state.saves.filter((x) => !x.removedAt)) for (const t of s.meta.themes) themes.set(t, [...(themes.get(t) ?? []), s]);
    const sorted = [...themes].sort((a, b) => b[1].length - a[1].length);
    if (!sorted.length) return h('div', { class: 'empty' }, h('p', {}, 'Themes appear after posts are summarised.'));
    return h(
      'div',
      {},
      h(
        'ul',
        { class: 'theme-grid' },
        sorted.map(([theme, items]) => {
          const done = items.filter((s) => ['done', 'learned'].includes(s.meta.status)).length;
          return h(
            'li',
            { class: 'theme-tile' },
            h('span', { class: 'name' }, theme),
            h('span', { class: 'small muted' }, `${items.length} saves · ${done} done or learned`),
            h('progress', { max: String(items.length), value: String(done), 'aria-label': `${theme}: ${done} of ${items.length} done or learned` }),
            h('div', { class: 'btnrow' }, h('button', { type: 'button', 'aria-pressed': String(state.theme === theme), onclick: () => ((state.theme = state.theme === theme ? null : theme), renderView()) }, state.theme === theme ? 'Showing' : 'Show'), h('button', { type: 'button', class: 'quiet', onclick: () => renameThemeDialog(theme) }, 'Rename')),
          );
        }),
      ),
      state.theme ? listGroups([{ title: `Theme: ${state.theme}`, items: list }]) : null,
    );
  }

  function renameThemeDialog(theme) {
    const dialog = document.getElementById('theme-dialog');
    const input = document.getElementById('theme-to');
    input.value = theme;
    document.getElementById('theme-dialog-title').textContent = `Rename “${theme}”`;
    dialog.returnValue = '';
    dialog.onclose = async () => {
      const choice = dialog.returnValue;
      dialog.returnValue = '';
      if (choice !== 'confirm' || !input.value.trim() || input.value.trim() === theme) return;
      try {
        await api('/socials/api/owner/threads/themes/rename', { method: 'POST', body: { from: theme, to: input.value } });
        if (state.theme === theme) state.theme = input.value.trim().toLowerCase();
        await loadOwner();
        renderAll({ keepDeck: true });
        announce('Theme renamed');
      } catch (error) {
        handleError(error, 'Rename failed');
      }
    };
    dialog.showModal();
  }

  function projectsView() {
    const list = filtered().filter((s) => !s.removedAt);
    if (!state.status?.configured.voy) return h('div', { class: 'empty' }, h('p', {}, 'Project matching uses your Voy Spaces. Connect Voy to see this view (docs/setup.md).'));
    const groups = new Map();
    const none = [];
    for (const s of list) {
      if (!s.meta.projectMatches.length) none.push(s);
      for (const m of s.meta.projectMatches) groups.set(m.spaceId, [...(groups.get(m.spaceId) ?? []), s]);
    }
    return listGroups([
      ...[...groups].sort((a, b) => b[1].length - a[1].length).map(([spaceId, items]) => ({ title: spaceName(spaceId), meta: `${items.length}`, items, why: (s) => s.meta.projectMatches.find((m) => m.spaceId === spaceId)?.why })),
      ...(none.length ? [{ title: 'No project match', meta: `${none.length}`, items: none }] : []),
    ]);
  }

  function toolboxView() {
    if (!state.toolbox) {
      const e = epoch;
      api('/socials/api/owner/threads/toolbox')
        .then((r) => {
          if (e !== epoch) return;
          state.toolbox = r.items;
          renderView();
        })
        .catch((e) => handleError(e, 'Toolbox didn’t load'));
      return h('p', { class: 'muted', 'aria-busy': 'true' }, 'Collecting tools…');
    }
    const q = state.q.trim().toLowerCase();
    const items = state.toolbox.filter((t) => !q || t.name.toLowerCase().includes(q) || t.url?.toLowerCase().includes(q));
    if (!items.length) return h('div', { class: 'empty' }, h('p', {}, 'No tools yet. Tools come from links in saved posts and from summaries.'));
    return h(
      'ul',
      { class: 'tools' },
      items.map((t) =>
        h(
          'li',
          {},
          t.url ? h('a', { href: t.url, target: '_blank', rel: 'noopener noreferrer' }, t.name) : h('strong', {}, t.name),
          h('span', { class: 'count' }, `${t.mentions} ${t.mentions === 1 ? 'mention' : 'mentions'}${t.saves.length > t.mentions ? ` (${t.saves.length} saves, duplicates merged)` : ''}`),
          h('div', { class: 'btnrow' }, t.saves.map((id) => byId(id)).filter(Boolean).map((s) => h('button', { type: 'button', class: 'quiet small', onclick: () => select(s.id) }, s.meta.gist ? s.meta.gist.slice(0, 48) : `@${s.handle}`))),
        ),
      ),
    );
  }

  function timelineView() {
    const list = filtered();
    const synced = new Map();
    const backfill = new Map();
    for (const s of list) {
      if (s.backfill) {
        const key = (s.postedAt ?? s.firstSeenAt).slice(0, 7);
        backfill.set(key, [...(backfill.get(key) ?? []), s]);
      } else {
        const key = weekKey(s.firstSeenAt);
        synced.set(key, [...(synced.get(key) ?? []), s]);
      }
    }
    const monthFmt = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' });
    return listGroups([
      ...[...synced].sort((a, b) => b[0].localeCompare(a[0])).map(([key, items]) => ({ title: `Week of ${date(`${key}T12:00:00`)}`, meta: `${items.length} saved`, items })),
      ...[...backfill].sort((a, b) => b[0].localeCompare(a[0])).map(([key, items]) => ({ title: `Before sync began · posted ${monthFmt.format(new Date(`${key}-15T12:00:00`))}`, meta: `${items.length}`, note: 'Threads doesn’t say when these were saved, so they’re grouped by when they were posted.', items })),
    ]);
  }

  function renderView() {
    if (!els.view || mode() !== 'owner') return;
    const views = { deck: deckView, board: boardView, themes: themesView, projects: projectsView, toolbox: toolboxView, timeline: timelineView };
    replace(els.view, (views[state.view] ?? deckView)());
  }

  function renderSyncbar() {
    if (els.syncbar) els.syncbar.replaceWith((els.syncbar = syncbar()));
  }

  function viewbar() {
    return h(
      'div',
      { class: 'viewbar' },
      h(
        'fieldset',
        { class: 'segmented' },
        h('legend', { class: 'visually-hidden' }, 'View'),
        VIEWS.map((v) =>
          h(
            'label',
            {},
            h('input', {
              type: 'radio',
              name: 'saved-view',
              value: v.id,
              checked: state.view === v.id,
              onchange: () => {
                state.view = v.id;
                sessionStorage.setItem('socials-view', v.id);
                renderView();
              },
            }),
            v.label,
          ),
        ),
      ),
      h('label', { class: 'search' }, h('span', { class: 'visually-hidden' }, 'Search saved posts'), h('input', { type: 'search', placeholder: 'Search saved', value: state.q, oninput: (e) => ((state.q = e.target.value), renderView()) })),
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: state.includeRemoved, onchange: async (e) => ((state.includeRemoved = e.target.checked), await loadOwner(), renderAll({ keepDeck: true })) }), ' Show unsaved'),
    );
  }

  // Text fields save on change. A redraw (a background summary landing, another field saving) rebuilds
  // them from stored values, so unsaved text, focus and the caret are carried over to the new field.
  // A carried-over draft saves when the field loses focus, since no change event follows a scripted value.
  // The field counts as saved only once the server accepts it: a failed save stays a draft, survives
  // redraws, and is retried the next time the field is left.
  // Saves of one field run one after another, so an earlier save can never land after a newer one.
  const fieldSaves = new Map();
  function commitDraft(save, key, label, toValue = (v) => v) {
    return (e) => {
      const el = e.target;
      const value = el.value;
      const queueKey = `${save.id}:${key}`;
      if (el.dataset.saving === value) return; // change and blur both fire
      // Back to the stored value: nothing to do, unless a pending save is about to store something else.
      if (value === el.defaultValue && !fieldSaves.has(queueKey)) return;
      el.dataset.saving = value;
      const run = (fieldSaves.get(queueKey) ?? Promise.resolve())
        .then(() =>
          patch(save, { [key]: toValue(value) }, `${label} saved`, () => {
            if (el.value === value) el.defaultValue = value;
          }),
        )
        .catch(() => {})
        .finally(() => {
          if (el.dataset.saving === value) delete el.dataset.saving;
          if (fieldSaves.get(queueKey) === run) fieldSaves.delete(queueKey);
        });
      fieldSaves.set(queueKey, run);
      return run;
    };
  }
  function captureDrafts() {
    const active = document.activeElement;
    return [...document.querySelectorAll('[data-draft]')]
      .filter((el) => el.value !== el.defaultValue || el === active)
      .map((el) => ({ key: el.dataset.draft, inDialog: !!el.closest('dialog'), value: el.value, dirty: el.value !== el.defaultValue, focused: el === active, start: el.selectionStart, end: el.selectionEnd }));
  }
  function restoreDrafts(drafts) {
    for (const d of drafts) {
      const el = [...document.querySelectorAll('[data-draft]')].find((x) => x.dataset.draft === d.key && !!x.closest('dialog') === d.inDialog);
      if (!el) continue;
      if (d.dirty) el.value = d.value;
      if (d.focused) {
        el.focus({ preventScroll: true });
        try {
          el.setSelectionRange(d.start, d.end);
        } catch {}
      }
    }
  }

  function renderAll(options) {
    const drafts = captureDrafts();
    renderAllNow(options);
    if (drafts.length) restoreDrafts(drafts);
  }
  function renderAllNow({ keepDeck = false } = {}) {
    if (mode() !== 'owner') return renderPublic();
    view++;
    if (!keepDeck) state.deck = null;
    if (!state.saves.length && !state.includeRemoved) {
      els.syncbar = syncbar();
      replace(
        root,
        h(
          'div',
          { class: 'workspace' },
          els.syncbar,
          h(
            'div',
            { class: 'empty' },
            h('h2', {}, 'No saved posts yet'),
            h('p', {}, extensionPresent() ? 'Press Sync, or open threads.com/saved in Chrome. New saves arrive here within about 30 seconds.' : 'Install the Socials extension in Chrome on your computer, then open threads.com/saved. Sync runs from there.'),
          ),
        ),
      );
      return;
    }
    els.syncbar = syncbar();
    els.view = h('div', { class: 'view' });
    els.detail = h('aside', { class: 'detail-pane', tabindex: '-1', 'aria-label': 'Selected post' });
    els.panes = h('div', { class: `panes${state.selectedId ? ' has-detail' : ''}` }, els.view, els.detail);
    replace(root, h('div', { class: 'workspace' }, els.syncbar, summary(), viewbar(), els.panes));
    renderView();
    renderDetail();
  }

  let first = true;
  return {
    async show() {
      if (mode() !== 'owner') {
        closePrivateDialogs(); // e.g. "View as visitor" while a Voy request was pending
        return renderPublic();
      }
      if (!state.loaded) {
        view++;
        replace(root, h('p', { class: 'muted', 'aria-busy': 'true' }, 'Loading your saved posts…'));
        try {
          await loadOwner();
        } catch (error) {
          if (error.status === 401) return signedOut();
          replace(root, h('p', { class: 'error', role: 'alert' }, `Saved posts didn’t load: ${error.message}`));
          return;
        }
      }
      renderAll();
      if (first) {
        first = false;
        // The extension marks the page after it loads; give it a moment.
        setTimeout(maybeSyncOnLoad, 800);
      }
    },
    requestSync,
  };
}
