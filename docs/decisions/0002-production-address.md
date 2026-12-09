# 0002 — Production address: johnapaz.com/socials

Date: 2026-12-09. Decided by John (supersedes the `socials.johnapaz.com` proposal in [0001](0001-architecture.md#hosting-subdomain-first-apex-route-when-john-approves)).

## Decision

Production is served at **`johnapaz.com/socials`**. Everything the Worker serves lives under that one prefix:

| What | Path |
| --- | --- |
| Page (feed and Saved) | `/socials/` (`/socials` redirects there) |
| Owner sign-in (Access) | `/socials/signin` |
| Public API | `/socials/api/public/*` |
| Owner API (Access + JWT) | `/socials/api/owner/*` |
| Status, health | `/socials/api/me`, `/socials/api/health` |

Staging uses the same paths on `socials-staging.johnapaz.workers.dev`, so code and tests are identical in both. The Worker routes are `johnapaz.com/socials` and `johnapaz.com/socials/*` (`worker/wrangler.jsonc`). The rest of johnapaz.com stays on GitHub Pages.

## What it needs before production can go live

A Worker route runs only on a **proxied** hostname. Today the apex `A` records for `johnapaz.com` point at GitHub Pages as DNS-only (checked 2026-12-09; SSL mode is already "Full"). Going live means switching those four records to proxied, which puts the whole johnapaz.com site behind Cloudflare:

- Every page of the Jekyll site is then served through Cloudflare. Check the home page, posts, `/privacy/` and the feed after the switch.
- GitHub Pages renews its certificate with an HTTP challenge. It normally still passes through the proxy; if a renewal fails, SSL mode "Full" (not "Full (strict)") keeps the site up while it is fixed.
- `www.johnapaz.com` can stay DNS-only; it redirects to the apex at GitHub.
- Rollback is switching the records back to DNS-only (minutes).

This switch is a live-site change. It needs John's explicit go-ahead at the time it is made, separately from choosing the address.

## Consequences

- **Shared origin.** The site's origin is now `https://johnapaz.com`, shared with the Jekyll pages. The Worker's write check (`Origin` must be the site's own) therefore also admits scripts on John's own Jekyll pages. Those are John's static pages, so this is acceptable, but nothing third-party should be added to them without remembering this. The extension narrows itself further: its bridge runs only on `/socials/*`, and the service worker accepts a Sync request only from a page under `/socials/`.
- **Cookie.** Access sets `CF_Authorization` for `johnapaz.com`, so the browser also sends it to the Jekyll pages, which ignore it. Owner routes still verify the JWT themselves.
- **Access.** Created 2026-12-09. The production app "Socials owner" covers `johnapaz.com/socials/api/owner` and `johnapaz.com/socials/signin`. A bypass app covers `johnapaz.com/socials/api/health`.
