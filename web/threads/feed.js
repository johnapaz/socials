// Feed tab: John's own Threads posts, from /api/socials/public/threads/*.
import { ago, api, h, replace, time } from './dom.js';

const MEDIA_LABEL = { IMAGE: 'Image', VIDEO: 'Video', CAROUSEL_ALBUM: 'Carousel', TEXT_POST: null, AUDIO: 'Audio' };
const numberFmt = new Intl.NumberFormat('en', { notation: 'compact' });

export function createFeed({ isOwner }) {
  const list = document.getElementById('feed-list');
  const more = document.getElementById('feed-more');
  const form = document.getElementById('feed-controls');
  const statsEl = document.getElementById('feed-stats');
  let offset = 0;
  let pending = null; // the AbortController of the request in flight
  let searchTimer;

  const params = () => {
    const data = new FormData(form);
    return { type: data.get('type'), q: data.get('q') ?? '', sort: data.get('sort') };
  };

  function postCard(post) {
    const media = MEDIA_LABEL[post.mediaType];
    const img = post.mediaType === 'IMAGE' || post.mediaType === 'CAROUSEL_ALBUM' ? post.mediaUrl : post.mediaType === 'VIDEO' ? post.thumbnailUrl : null;
    const s = post.stats ?? {};
    const stat = (n, label) => (n === null || n === undefined ? null : h('span', {}, `${numberFmt.format(n)} ${label}`));
    return h(
      'article',
      { class: 'post', 'aria-label': `${post.kind === 'reply' ? 'Reply' : 'Post'} from ${new Date(post.postedAt).toLocaleDateString()}` },
      h('div', { class: 'post-meta' }, time(post.postedAt), post.kind === 'reply' ? h('span', { class: 'kind' }, 'Reply') : null, post.isQuote ? h('span', { class: 'kind' }, 'Quote') : null, media ? h('span', { class: 'kind' }, media) : null),
      post.text ? h('p', { class: 'post-text' }, post.text) : null,
      img ? h('img', { src: img, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' }) : null,
      h('div', { class: 'post-stats' }, stat(s.likes, 'likes'), stat(s.replies, 'replies'), stat(s.reposts, 'reposts'), stat(s.views, 'views'), h('a', { href: post.url, rel: 'noopener', target: '_blank' }, 'Open on Threads ↗')),
    );
  }

  // A filter change (reset) replaces any request in flight, so the list always matches the
  // latest controls and a stale "Load more" offset is never reused. "Load more" while a request
  // is running is ignored.
  async function load(reset = true) {
    if (!reset && pending) return;
    pending?.abort();
    const mine = new AbortController();
    pending = mine;
    list.setAttribute('aria-busy', 'true');
    if (reset) offset = 0;
    try {
      const q = new URLSearchParams({ ...params(), offset: String(offset), limit: '20' });
      const data = await api(`/api/socials/public/threads/feed?${q}`, { signal: mine.signal });
      if (pending !== mine) return;
      const cards = data.items.map(postCard);
      if (reset) replace(list, cards);
      else list.append(...cards);
      if (reset && !data.items.length) {
        const filtered = params().q || params().type !== 'all';
        replace(
          list,
          h(
            'div',
            { class: 'empty' },
            h('h2', {}, filtered ? 'Nothing matches' : 'No posts yet'),
            h('p', {}, filtered ? 'Try another filter or search.' : isOwner() ? 'Posts appear here after the Threads token is set up and the hourly refresh runs. See docs/setup.md.' : 'Check back soon.'),
          ),
        );
      }
      const profile = data.items[0]?.url?.match(/^(https:\/\/www\.threads\.(?:com|net)\/@[^/]+)/)?.[1];
      if (profile) document.getElementById('threads-profile')?.setAttribute('href', profile);
      offset = data.nextOffset ?? offset;
      more.hidden = data.nextOffset === null;
    } catch (error) {
      if (pending !== mine) return; // replaced by a newer request
      replace(list, h('p', { class: 'error', role: 'alert' }, `The feed didn’t load: ${error.message}`));
      more.hidden = true;
    } finally {
      if (pending === mine) {
        pending = null;
        list.setAttribute('aria-busy', 'false');
      }
    }
  }

  async function loadStats() {
    try {
      const s = await api('/api/socials/public/threads/stats');
      const max = Math.max(s.goal, ...s.weeks.map((w) => w.posts));
      const goalText = `${s.thisWeek} of ${s.goal} posts this week`;
      replace(
        statsEl,
        h(
          'div',
          { class: 'goal' },
          h('strong', {}, String(s.thisWeek)),
          h('span', {}, `of ${s.goal} posts this week`),
          h('span', { class: 'goal-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.max(s.goal, s.thisWeek) }, (_, i) => h('span', { class: i < s.thisWeek ? 'on' : '' }))),
          h('span', { class: 'visually-hidden' }, s.thisWeek >= s.goal ? `${goalText}: goal met.` : goalText),
        ),
        h(
          'div',
          { class: 'weeks', role: 'img', 'aria-label': `Posts in the last four weeks: ${s.weeks.map((w) => w.posts).join(', ')}` },
          s.weeks.map((w, i) => h('span', { class: i === s.weeks.length - 1 ? 'current' : '', style: `height:${Math.max(2, (w.posts / max) * 28)}px`, title: `Week of ${new Date(w.weekStart).toLocaleDateString()}: ${w.posts}` })),
        ),
        h('span', { class: 'muted small' }, `${s.totals.posts} posts · ${s.totals.replies} replies`),
        h('span', { class: 'muted small' }, s.refreshedAt ? `Updated ${ago(s.refreshedAt)}` : 'Not refreshed yet'),
      );
    } catch {
      replace(statsEl, h('span', { class: 'muted' }, 'Stats are unavailable right now.'));
    }
  }

  form.addEventListener('change', (event) => {
    if (event.target.name === 'density') {
      list.dataset.density = event.target.value;
      return;
    }
    load(true);
  });
  form.addEventListener('input', (event) => {
    if (event.target.name !== 'q') return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => load(true), 300);
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    load(true);
  });
  more.addEventListener('click', () => load(false));

  let started = false;
  return {
    show() {
      if (started) return;
      started = true;
      loadStats();
      load(true);
    },
  };
}
