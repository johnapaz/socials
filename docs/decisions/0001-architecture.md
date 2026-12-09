# 0001 — Architecture for johnapaz.com/socials

> The production address was later decided as `johnapaz.com/socials`, with every path under `/socials/`: see [0002](0002-production-address.md). Paths below are updated; the hosting options are kept as the record of what was weighed.

- Status: accepted for build; two items await John (see [Open decisions](#open-decisions-for-john))
- Date: 2026-12-09
- Agent: claude

## Context

John wants a branded page with two tabs: **Feed** (his public Threads posts) and **Saved** (posts he saves on Threads, turned into cards with summaries, statuses and Voy actions). It's the first of several social feeds.

These are settled and not reopened here: public shelf with private actions; sync only via a **Sync** button and sync-on-load, with no phone share flow and no unattended scraping; a per-card choice between **Add as resource** and **Make it a task** in Voy; as few secrets for John to manage as possible.

## Phase 0 findings (verified 2026-12-09)

| Question | Finding | Evidence |
| --- | --- | --- |
| How johnapaz.com is hosted | Jekyll on GitHub Pages (`johnapaz/johnapaz.github.io`, `CNAME` = `johnapaz.com`). Staging is a separate Pages repo at `staging.johnapaz.com`. | Repository README and CNAME |
| Is DNS on Cloudflare? | Yes: zone `johnapaz.com` is active on Cloudflare (Free plan). The apex `A` records point at GitHub Pages and are **DNS-only (not proxied)**. `www` and `staging` are DNS-only CNAMEs to `johnapaz.github.io`. `admin.johnapaz.com` is a proxied Worker custom domain. | Cloudflare API: zone, DNS records, Worker domains |
| Can a Worker serve `johnapaz.com/threads` today? | **No.** A Worker route runs only on proxied hostnames. Serving `/threads` on the apex means switching the apex records to proxied, which then puts the whole production site behind Cloudflare. The site's own admin record notes that change "has not been made or authorized." | `johnapaz.github.io/docs/admin-dashboard.md` |
| Existing Access precedent | Owner-only Access app "John Paz Admin" on `admin.johnapaz.com` (team `johnapaz.cloudflareaccess.com`, 6 h session), and a path-scoped app on `vamopr.com/dash`. Both Workers re-verify the Access JWT themselves. | Cloudflare Access apps; `backend/admin/worker.mjs` |
| Brand | Canyon palette (`#F8EBD3` sand background, `#2B1605` ink, `#754116` accent, `#92795D` borders, `#F2D8A8` tonal surface). Light, Dark and Darker themes switched with `data-theme` and saved under `johnapaz-appearance-v2`. Georgia italic headings, Palatino italic section labels, system-ui body. Voice: "Curious, Creative, Clever." | `assets/css/theme-v2.css`, `_sass/_home-v2.scss`, README |
| Voy write surface for a Worker | `/api/v1` is owner-only (Access JWT plus same-origin `Origin`). `/mcp` accepts one configured Access service token. The **supported server-to-server path** is Voy's assistant access: John creates a key for an assistant **with a passkey**, and the assistant calls `POST https://assist.voy.ac/v1/tools/<tool>` with `Authorization: Bearer <key>`. Browser requests (with `Origin`) are refused, so it has to be called from the Worker. Changes are recorded under the assistant's own name. | `voy/backend/src/assistant-access.mjs` |
| Voy resources beyond GitHub? | **Not yet.** The `Source` schema is generic, but the only command that creates a resource is `associateRepository` (GitHub). | `voy/backend/src/domain.mjs` |
| Voy work-item body? | **No.** A work item has a `name` (≤160 characters), `state`, `spaceId` and `effortId`, with no description or URL field. | `contracts/v1.openapi.json` `WorkItem` |
| Voy idempotency for `apply_command` | **No idempotency key.** `Command` is `{expectedRevision, command}`. Resource creation is deduplicated by canonical source, and duplicate associations are refused. | Contract and domain rules |
| Threads saved posts | Not in the Threads API or the data export. The Threads API does expose John's own posts and replies. | Brief (verified Dec 8) |

## Decision

### One Worker, one repository

New private monorepo **`johnapaz/socials`**:

- `worker/` — a Cloudflare Worker in plain ES modules (like Voy and the site's admin Worker), using D1 for storage, a cron trigger for the feed, and static assets for the front end. Its only runtime dependencies are `@anthropic-ai/sdk` and `zod` for enrichment.
- `web/socials/` — the `/socials/` front end: dependency-free HTML, CSS and JavaScript served by the Worker.
- `extension/` — a private Chrome MV3 extension, loaded unpacked, that does the Saved-page sync in John's own browser.

The Worker doesn't depend on its hostname. Every path lives under `/socials/`, so the same code serves staging on workers.dev and production on `johnapaz.com/socials`.

### Hosting: subdomain first, apex route when John approves

- **Staging:** `socials-staging.johnapaz.workers.dev`, with the whole hostname behind Access (staging is private, like WriMo staging). An owner-only **View as visitor** toggle shows the public rendering there.
- **Production (proposed):** `socials.johnapaz.com` as a Worker custom domain, plus a "Threads" link from the site. This changes nothing about how johnapaz.com is served.
- **Later, if John approves:** proxy the apex through Cloudflare and add the routes `johnapaz.com/threads*` and `johnapaz.com/api/socials/*`. This is a whole-site infrastructure change: GitHub Pages certificate renewal behind the proxy, SSL mode "Full", and a check of every page. It's recorded as an open decision rather than done here.

### Auth: Cloudflare Access cookie, verified again in the Worker

- One Access application, **"Socials owner"**, owner-only (John's email; one-time PIN or Google), with a 24 h session. It covers the paths `<host>/socials/api/owner` and `<host>/socials/signin`. Public paths stay open.
- Access sets `CF_Authorization` for the hostname, so after signing in at `/socials/signin`, the public `/socials/` page and `/socials/api/me` also receive the cookie. The Worker **verifies the JWT itself** (RS256 against the team's published keys, issuer, audience, expiry and owner email) on every owner route, and optionally on `/socials/api/me`. If Access is misconfigured, owner routes fail closed.
- Writes require JSON and an allowed `Origin`: the site origin, or a `chrome-extension://` origin for the extension's sync endpoint. A JSON body from another site triggers a CORS preflight that the Worker never approves.
- No tokens for John. The extension rides the same Access cookie: it posts through the open site tab (first-party), or from its service worker with `credentials: "include"` when no site tab is open.

### Storage (D1)

`posts` (feed cache), `saves`, `save_meta`, `actions`, `sync_runs`, and `settings` (the refreshed Threads token, the cached Voy targets). The schema is in `worker/migrations/0001_init.sql`. Points that differ from the brief:

- `saves.post_code` (the shortcode in `/post/<code>`) is the identity. URLs are normalised to `https://www.threads.com/@handle/post/<code>`.
- `saves.private_text` keeps the scraped text **for enrichment only**. No public route selects it, and an automated test enforces that.
- `saves.backfill` marks saves first seen before the first complete sync. Their real saved-at time is unknown, so the Timeline shows them by posted date under a "before sync" label instead of piling them into one week.
- `saves.dup_group` links near-identical posts (word-shingle Jaccard ≥ 0.8) so the Toolbox can merge them.

### Sync: Chrome extension in John's browser

- The content script on `threads.com/saved` harvests `a[href*="/post/"]` that contain a `time[datetime]`. It scrolls the real scroll container, harvests on every step, waits at least 2.5 s per step, and stops only after 8 empty rounds at the bottom. **Quick** sync (the top ~20, every load) and **full** sync (to the end, at most once every 10 minutes, or whenever the URL has `#sync`).
- Only a **complete** full sync can mark removals. If a "complete" harvest finds fewer than half the active saves, removals are skipped and the run records why, so a half-loaded page can't wipe the list.
- The **Sync** button on `/socials/` asks the extension, through a bridge content script on the site, to open `threads.com/saved#sync`. The tab opens in the foreground: hidden tabs don't render or lazy-load reliably, and John can watch it work. The extension runs the full sync, posts the result, tells the site tab, closes the tab it opened and returns to the site. The site also polls `sync_runs` as a fallback.
- The harvest is posted **through the open site tab** (the bridge makes a same-origin request, so Access sees an ordinary first-party request with its cookie). Only when no site tab is open does the service worker post directly with `credentials: "include"`. See [sync](../sync.md).
- **Sync on load** (owner view): if the last sync is more than 6 h old and the extension's DOM marker is present, the same flow starts in the background. Without the extension (for example on the phone), the page shows the last-synced time and "Sync from your computer." It never fakes a sync.
- No Threads credentials are stored anywhere. The harvest runs only in John's signed-in browser, at human pace.

### Feed: Threads API

A long-lived token, set once as the Worker secret `THREADS_TOKEN`, then refreshed by the cron (at most weekly, well inside its 60-day life) and stored in `settings`. The hourly cron pulls posts and replies, plus insights for the 25 newest. The setup steps are in [setup](../setup.md).

### Public display of other people's posts

Only Threads' official embed (`blockquote.text-post-media` plus `threads.com/embed.js`), with John's public note and theme tags. Scraped text is never rendered publicly.

### Enrichment: Claude Haiku 5.5

`claude-haiku-5-5` (named in the brief as the cheap model; $0.10 / $0.50 per million tokens) through `@anthropic-ai/sdk` with structured outputs (`messages.parse` + a Zod schema). It returns `{gist ≤25 words in its own words, next_step ≤15 min, effort_min, themes[≥1], project_matches[{spaceId, why}], tools[{name, url}]}`. Enrichment runs after a sync for new saves only, a few at a time; re-enrichment is on demand. The post text is passed as delimited data, never as instructions. `spaceId` values are checked against the current Voy list. **Secret:** `ANTHROPIC_API_KEY`. Without it, cards still sync and show "Not summarised yet."

### Voy actions

- The Worker calls Voy's assistant tools API (`get_portfolio`, `apply_command`) with an assistant key John creates once in Voy with a passkey. **Secret:** `VOY_ASSISTANT_KEY`. This is the supported surface, and every change shows in Voy under the assistant's name ("Socials").
- **Make it a task:** `createWorkItem` (name = `next_step`, ≤160 characters) in the chosen Space or Effort, plus the post linked to the same place as a resource, because a work item has no body or URL field.
- **Add as resource:** needs a Voy change. A small Voy PR adds `associateLink` (`provider` `threads`/`link`, https URL, name) next to `associateRepository`, following Voy's issue, contract and test rules. Until that merges and deploys, the button explains what's missing instead of failing silently.
- **Idempotency:** `actions` has `UNIQUE(save_id, kind)` and stores `voy_id`. Before creating a work item, the Worker looks in the portfolio for one with the same name in the same place, to cover a crash between Voy's commit and ours. On `revision_conflict` it reads again and retries once. A send first claims its `actions` row atomically (a claim token, held for at most 2 minutes), so a second tab sending the same card at the same time is refused with `voy_action_in_progress` instead of writing to Voy too; only the claim holder records the outcome.

## Consequences

- Secrets John sets once: `ANTHROPIC_API_KEY`, `THREADS_TOKEN` (refreshed automatically) and `VOY_ASSISTANT_KEY` (created in Voy with a passkey). Deployment uses repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, the same pattern as WriMo. No tokens in the browser or the extension.
- Phone use is read-only for sync, by design: sync needs the desktop extension.
- The work-item body (gist + URL) the brief describes isn't possible until Voy adds a description or source URL to work items. That's proposed as a Voy follow-up, not done here.

## Open decisions for John

1. ~~**Production address.**~~ Decided: `johnapaz.com/socials` ([0002](0002-production-address.md)). Still open: the go-ahead to proxy the apex when production goes live.
2. **Voy contract change.** Approve the `associateLink` command (link resources) in Voy, and decide whether work items should get an optional source URL or description.

## Bluesky next

Bluesky's public API serves John's own posts without auth (`app.bsky.feed.getAuthorFeed`). Saved posts (bookmarks) need an authenticated session, so they follow the same rule as Threads: no stored credentials, captured by the extension in John's signed-in browser. Add a `source` column, reuse `posts`, `saves` and `save_meta`, and add a `/bluesky` tab. See the README.
