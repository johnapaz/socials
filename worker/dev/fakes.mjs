// In-memory stand-ins for Voy's tools API and the enrichment model, used by tests and the
// local dev server. They follow the real contracts' shapes; nothing here talks to a network.
export const FAKE_SPACES = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'WriMo', lifecycle: 'active' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Voy', lifecycle: 'active' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'johnapaz.com', lifecycle: 'active' },
];
export const FAKE_EFFORTS = [
  { id: '22222222-2222-4222-8222-222222222222', name: 'Docs', spaceId: FAKE_SPACES[0].id, lifecycle: 'active' },
  { id: '55555555-5555-4555-8555-555555555555', name: 'Design system', spaceId: FAKE_SPACES[2].id, lifecycle: 'active' },
];

export function fakeVoy({ links = true, conflictOnce = false, key = 'voy-key', spaces = FAKE_SPACES.slice(0, 1), efforts = FAKE_EFFORTS.slice(0, 1) } = {}) {
  const state = { revision: 5, spaces: structuredClone(spaces), efforts: structuredClone(efforts), workItems: [], resources: [], associations: [] };
  let conflicts = conflictOnce ? 1 : 0;
  let n = 0;
  const applied = [];
  const ok = (body) => new Response(JSON.stringify(body), { status: 200 });
  const err = (status, code, message = code) => new Response(JSON.stringify({ code, message }), { status });
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.authorization ?? init.headers?.Authorization;
    if (auth !== `Bearer ${key}`) return err(401, 'unauthenticated');
    const path = new URL(url).pathname;
    if (path === '/v1/tools') {
      const commands = links ? 'createWorkItem, associateRepository, associateLink' : 'createWorkItem, associateRepository';
      return ok({ tools: [{ name: 'apply_command', description: `Allowed command types: ${commands}`, inputSchema: {} }] });
    }
    const args = JSON.parse(init.body ?? '{}');
    if (path.endsWith('/get_portfolio')) return ok(structuredClone(state));
    if (path.endsWith('/apply_command')) {
      if (conflicts-- > 0) return err(409, 'revision_conflict');
      if (args.expectedRevision !== state.revision) return err(409, 'revision_conflict');
      const c = args.command;
      applied.push(c);
      const created = [];
      if (c.type === 'createWorkItem') {
        const w = { id: `w${++n}`, name: c.name, spaceId: c.spaceId, effortId: c.effortId ?? null, state: 'open' };
        state.workItems.push(w);
        created.push({ collection: 'workItems', id: w.id, name: w.name });
      } else if (c.type === 'associateLink') {
        if (!links) return err(400, 'invalid_command', 'invalid_command: command type "associateLink" is not allowed over MCP');
        let r = state.resources.find((x) => x.source.url === c.url);
        if (!r) {
          r = { id: `r${++n}`, name: c.name, source: { provider: c.provider, installation: 'threads.com', type: 'link', externalId: c.url, url: c.url } };
          state.resources.push(r);
          created.push({ collection: 'resources', id: r.id, name: r.name });
        }
        if (state.associations.some((a) => a.resourceId === r.id && a.spaceId === c.spaceId && a.effortId === (c.effortId ?? null))) return err(409, 'duplicate');
        state.associations.push({ id: `a${++n}`, resourceId: r.id, spaceId: c.spaceId, effortId: c.effortId ?? null });
      } else return err(400, 'invalid_command');
      state.revision += 1;
      return ok({ revision: state.revision, created, changed: [] });
    }
    return err(404, 'not_found');
  };
  return { state, applied, fetchImpl };
}

// Deterministic keyword "model" returning the raw (uncleaned) enrichment shape.
const THEME_WORDS = {
  'design tools': ['palette', 'color', 'figma', 'font', 'typography', 'icon'],
  writing: ['writing', 'novel', 'draft', 'scene', 'manuscript', 'prose'],
  ai: ['ai', 'claude', 'model', 'prompt', 'agent', 'llm'],
  'web platform': ['css', 'html', 'browser', 'javascript', 'container', 'dialog'],
  productivity: ['habit', 'focus', 'calendar', 'notes', 'task', 'routine'],
};
export function fakeModel({ spaces = FAKE_SPACES } = {}) {
  return async (_system, content) => {
    const raw = String(content);
    const text = raw.toLowerCase();
    const original = (raw.split('<text>')[1] ?? raw).split('</text>')[0];
    const body = original.toLowerCase();
    const themes = Object.entries(THEME_WORDS)
      .filter(([, words]) => words.some((w) => new RegExp(`\\b${w}\\b`).test(body)))
      .map(([t]) => t);
    const first = original.replace(/\s+/g, ' ').trim().split(' ').slice(0, 14).join(' ');
    const project = themes.includes('writing') ? spaces[0] : themes.includes('web platform') || themes.includes('design tools') ? spaces[2] ?? spaces[0] : null;
    const urls = [...(text.split('<links>')[1] ?? '').split('</links>')[0].matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((m) => m[0]);
    return {
      gist: `Saved idea: ${first}`,
      next_step: themes.length ? `Spend ten minutes trying this for ${themes[0]}` : 'Skim it again and decide keep or let go',
      effort_min: 5 + (body.length % 10),
      themes,
      project_matches: project ? [{ spaceId: project.id, why: `Fits ${project.name}` }] : [],
      tools: urls.slice(0, 2).map((url) => ({ name: new URL(url).hostname.replace(/^www\./, ''), url })),
    };
  };
}
