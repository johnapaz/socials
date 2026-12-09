import { api, h, replace } from './dom.js';
import { createFeed } from './feed.js';
import { createSaved } from './saved.js';

const APPEARANCE_KEY = 'socials-appearance';
const state = { owner: false, asVisitor: sessionStorage.getItem('socials-as-visitor') === '1', environment: 'unknown' };
const mode = () => (state.owner && !state.asVisitor ? 'owner' : 'public');

// ---------- Appearance (System / Light / Dark / Darker) ----------
function applyAppearance(value) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  meta.content = value === 'light' ? 'light' : value === 'dark' || value === 'darker' ? 'dark' : 'light dark';
  if (value === 'darker') document.documentElement.dataset.theme = 'darker';
  else delete document.documentElement.dataset.theme;
}
const appearance = document.getElementById('appearance');
try {
  appearance.value = localStorage.getItem(APPEARANCE_KEY) ?? '';
} catch {
  appearance.value = '';
}
appearance.addEventListener('change', () => {
  applyAppearance(appearance.value);
  try {
    if (appearance.value) localStorage.setItem(APPEARANCE_KEY, appearance.value);
    else localStorage.removeItem(APPEARANCE_KEY);
  } catch {
    /* still applied for this page */
  }
});
window.addEventListener('storage', (event) => {
  if (event.key !== APPEARANCE_KEY) return;
  appearance.value = event.newValue ?? '';
  applyAppearance(appearance.value);
});

// ---------- Tabs ----------
const tabs = [...document.querySelectorAll('[role="tab"]')];
const feed = createFeed({ isOwner: () => state.owner });
const saved = createSaved({
  root: document.getElementById('saved-root'),
  mode,
  onSignedOut: () => {
    state.owner = false;
    renderWho();
  },
});

function activate(tab, { focus = false, push = true } = {}) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !selected;
  }
  if (focus) tab.focus();
  const name = tab.id === 'tab-saved' ? 'saved' : 'feed';
  if (push && location.hash.slice(1) !== name) history.replaceState(null, '', name === 'feed' ? location.pathname + location.search : `#${name}`);
  if (name === 'saved') saved.show();
  else feed.show();
}
for (const tab of tabs) {
  tab.addEventListener('click', () => activate(tab));
  tab.addEventListener('keydown', (event) => {
    const i = tabs.indexOf(tab);
    const next = { ArrowRight: tabs[(i + 1) % tabs.length], ArrowLeft: tabs[(i - 1 + tabs.length) % tabs.length], Home: tabs[0], End: tabs.at(-1) }[event.key];
    if (next) {
      event.preventDefault();
      activate(next, { focus: true });
    }
  });
}
window.addEventListener('hashchange', () => activate(location.hash === '#saved' ? tabs[1] : tabs[0], { push: false }));

// ---------- Owner ----------
function renderWho() {
  const who = document.getElementById('who');
  if (!state.owner) {
    replace(who, h('a', { href: '/socials/signin', class: 'small' }, 'Sign in'));
    return;
  }
  replace(
    who,
    h('span', { class: 'badge' }, state.environment === 'production' ? 'Signed in' : `Signed in · ${state.environment}`),
    h(
      'button',
      {
        type: 'button',
        class: 'quiet small',
        'aria-pressed': String(state.asVisitor),
        onclick: () => {
          state.asVisitor = !state.asVisitor;
          sessionStorage.setItem('socials-as-visitor', state.asVisitor ? '1' : '0');
          renderWho();
          if (location.hash === '#saved') saved.show();
        },
      },
      'View as visitor',
    ),
  );
}

async function init() {
  try {
    const me = await api('/socials/api/me');
    state.owner = !!me.owner;
    state.environment = me.environment;
  } catch {
    state.owner = false;
  }
  renderWho();
  if (new URLSearchParams(location.search).has('signedin')) {
    history.replaceState(null, '', location.pathname + (location.hash || '#saved'));
  }
  activate(location.hash === '#saved' ? tabs[1] : tabs[0], { push: false });
}
init();
