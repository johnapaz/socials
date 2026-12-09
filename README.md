# Socials — johnapaz.com/socials

John's Threads, on his own site. Two tabs:

- **Feed**: John's public Threads posts and replies, from the Threads API, with filters, search, sort, list or grid, and a "3 posts this week" goal with a 4-week trend.
- **Saved**: posts John saves on Threads, synced from his browser by a Chrome extension.
  - **Public:** a shelf of the posts he marks public, shown as official Threads embeds with his optional note.
  - **Private (only John, signed in through Cloudflare Access):** a workspace where every save gets a short gist, a next step of 15 minutes or less, themes and matching Voy projects (Claude Haiku). Its views are Deck, Board, Themes, By project, Toolbox and Timeline, plus statuses, snoozes and notes. Two taps send a card to Voy as a task or a resource.

Branded with johnapaz.com's canyon palette (Light, Dark, Darker), built for the Galaxy Z Fold 6: one column at 360 px on the cover screen, list beside detail at 720–900 px when open.

## Layout

| Path | What |
| --- | --- |
| `worker/` | Cloudflare Worker (plain ES modules) + D1. Everything under `/socials/`: the page at `/socials/`, the API at `/socials/api/` ([ADR 0002](docs/decisions/0002-production-address.md)). Cron: Threads token refresh, feed pull, enrichment. |
| `web/socials/` | Front end: HTML, CSS and JavaScript with no build step or dependencies. |
| `extension/` | Chrome MV3 extension (loaded unpacked) that syncs `threads.com/saved` in John's browser. |
| `docs/` | [Architecture decision](docs/decisions/0001-architecture.md), [one-time setup](docs/setup.md), [how sync works](docs/sync.md), [handoffs](docs/handoffs/). |

## Privacy model

- Public routes (`/socials/api/public/*`) return only John's own posts, and for saves: the URL, handle, John's public note and themes. Scraped text, gists, next steps, statuses, notes, project matches and Voy actions are owner-only. `worker/test/privacy.test.mjs` and `worker/browser/ui.test.mjs` plant a sentinel in every private field and check that no public response or rendered page contains it.
- Owner routes need Cloudflare Access, and the Worker re-verifies the Access JWT (signature, issuer, audience, expiry, owner email). Writes require JSON and an allowed `Origin`.
- No Threads credentials are stored anywhere. Sync runs only in John's signed-in browser, when he presses Sync or opens the page, at human pace.

## Develop

Node 22.5 or later.

```bash
cd worker && npm ci
```

```bash
npm run dev
```

That serves `http://localhost:8787/socials/` with synthetic data, a fake Voy and a fake summariser, so no keys are needed. Sign in as owner at `/socials/signin` (local only).

| Command (in `worker/`) | Checks |
| --- | --- |
| `npm run check` | Syntax of every file, extension manifest and pinned ID, deploy config |
| `npm test` | API, auth (real RS256 tokens), sync and removal guard, privacy, feed, enrichment rules, Voy idempotency, week keys across time zones, enrichment backoff, DST-safe week stats, duplicate detection, the extension's sync lock (50 tests) |
| `npm run test:browser` | Harvester on a virtualized fixture; the real extension's Sync flow end to end; layouts at 360 and 900 px, light and dark; two-tap Voy; board drag and keyboard; axe |
| `npm run test:lighthouse` | Lighthouse accessibility ≥ 95 on the feed, shelf and workspace (mobile and desktop) |

Browser tests use Playwright's Chromium. CI installs it; cloud agent containers already have it.

## Deploy

`.github/workflows/deploy.yml`: pushes to `main` deploy staging (`socials-staging.johnapaz.workers.dev`, all behind Access). Production (`johnapaz.com/socials`) is a manual run of the same workflow with `environment: production`, after the apex switch in [ADR 0002](docs/decisions/0002-production-address.md). Both apply D1 migrations first and check the deployed version afterwards. One-time steps are in [setup](docs/setup.md).

## Bluesky plan

Bluesky is the next source. Same Worker, same tables, a `/bluesky` tab:

1. **Feed.** `app.bsky.feed.getAuthorFeed` on the public AppView (`public.api.bsky.app`) needs no credentials for John's own public posts. Map posts and replies into `posts` with a `source` column (`threads`, `bluesky`), and reuse the cron and stats. Likes, reposts and replies come with each post; Bluesky has no view counts.
2. **Saved.** Bluesky bookmarks are private and need a signed-in session, so they follow the Threads rule: no stored credentials. Add a content script for `bsky.app/saved` to the same extension, using the same quick/full harvest and the same sync endpoint with `source: "bluesky"`.
3. **Public shelf.** Use Bluesky's official embed (`embed.bsky.app`, `blockquote.bluesky-embed`) in place of the Threads embed. Add its hosts to the CSP.
4. **Schema.** Migration `0003`: add `source` to `posts`, `saves` and `sync_runs`; make `post_code` unique per source. Enrichment, statuses, views and Voy actions work unchanged.

Open question for John then: whether Bluesky posts join the same Feed (with a source filter) or get their own tab.
