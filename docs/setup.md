# One-time setup

[← README](../README.md)

Everything here is done once. Steps marked **(John)** need John's accounts. The rest is done by the deploy workflow or by an agent with Cloudflare access. Status as of 2026-12-09 is in the [latest handoff](handoffs/).

Secrets John manages, all set once: `THREADS_TOKEN` (refreshed by the Worker afterwards), `ANTHROPIC_API_KEY` and `VOY_ASSISTANT_KEY`. Nothing goes into the browser or the extension.

## 1. Repository and deploy credentials (John)

1. Create the private repository `johnapaz/socials` (empty) and allow Claude's GitHub app on it. The code is pushed to it on branch `claude/fervent-brown-zqgio8`.
2. Add the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, the same pattern as WriMo. The token needs Workers Scripts: Edit, D1: Edit, and (for the production custom domain) Workers Routes: Edit on `johnapaz.com`. WriMo's deploy token works if it already has those.

## 2. Cloudflare resources

| Resource | Staging | Production |
| --- | --- | --- |
| D1 database | `socials-staging` | `socials-production` |
| Worker | `socials-staging` on `socials-staging.johnapaz.workers.dev` | `socials` on the routes `johnapaz.com/socials` and `johnapaz.com/socials/*` (needs the apex proxied: [ADR 0002](decisions/0002-production-address.md)) |
| Access application | **Socials staging**: the whole hostname, John's email only | **Socials owner**: paths `johnapaz.com/socials/api/owner` and `johnapaz.com/socials/signin`, John's email only |

Each environment also gets a small **Bypass** Access application for the single path `<host>/socials/api/health`. That path returns only `{ok, version, environment}`, so the deploy workflow can confirm the served version without a token.

**Staging is created** (2026-12-09): D1 `socials-staging`, the Access apps "Socials staging" and "Socials staging health (bypass)". Their IDs are in `wrangler.jsonc`. The staging bypass was moved to `/socials/api/health` when the paths moved. **Production resources are created** (2026-12-09): D1 `socials-production`, the Access apps "Socials owner" (`johnapaz.com/socials/api/owner` and `/socials/signin`) and "Socials health (bypass)" (`johnapaz.com/socials/api/health`). Their IDs are in `wrangler.jsonc`. Production still waits on the deploy secrets and the apex switch (ADR 0002). Until the repository secrets exist, a push to `main` skips the deploy with a warning instead of failing.

Put each database's ID into `worker/wrangler.jsonc` (`database_id`) and each Access application's audience tag into `ACCESS_AUD`. `npm run check` with `CHECK_DEPLOY=staging` (or `production`) refuses to deploy while a `REPLACE_WITH_…` placeholder remains. Session length: 24 h. Set the application's cookie `SameSite` to **None** (or Lax) so the extension's direct posts carry it.

## 3. Threads API token (John)

1. In the Meta developer dashboard, create an app with the **Access the Threads API** use case, and add John's Threads account as a Threads tester (accept the invite in Threads → Settings → Account → Website permissions).
2. Give the app the `threads_basic` and `threads_manage_insights` permissions.
3. Generate a user token for John in the use case's token generator, then exchange it for a long-lived (60-day) token:

   ```bash
   curl -s "https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=APP_SECRET&access_token=SHORT_TOKEN"
   ```

4. Store it on the Worker: `npx wrangler secret put THREADS_TOKEN --env staging` (and `--env production`). The hourly cron refreshes it weekly and keeps the refreshed copy in D1. Putting a new secret later replaces the stored copy.

## 4. Anthropic API key (John)

Create a key in the Claude Console (a workspace with a monthly limit is sensible; enrichment uses Claude Haiku at a few hundred tokens per save), then `npx wrangler secret put ANTHROPIC_API_KEY --env staging`. Without it, saves still sync and show "Not summarised yet".

## 5. Voy key (John)

In Voy, open **Participation** and tap **Create key**. Name it "Socials". The key (`voy_ak_…`) is shown once: put it straight into `npx wrangler secret put VOY_ASSISTANT_KEY --env staging`. Everything the Worker does in Voy is recorded under that assistant's name, and **Disconnect** on the same page stops it everywhere.

**Add as resource** needs Voy's `associateLink` command (Voy pull request linked from the handoff). Until that's deployed, the button explains that Voy can't store links yet. **Make it a task** works without it.

## 6. Chrome extension (John, on the computer)

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select the `extension/` folder of this repository.
2. Check that the ID shown is `hmjkjjhnbjdolgjolkcokkclblebihno`. The `key` in `manifest.json` fixes it, and the Worker accepts only that ID (`EXTENSION_IDS`).
3. Stay signed in to Threads in the same Chrome profile.
4. Pin the extension to see its badge: the count while syncing, ✓ or `+N` when done, `!` on a problem.

## 7. Check it works

1. Open `https://socials-staging.johnapaz.workers.dev/socials/` and sign in through Access.
2. **Saved** → **Sync**. A Threads tab opens on your Saved posts, scrolls for a while, then closes. The bar shows "Sync finished: N found, M new." The first sync of a long list takes a few minutes; later ones stop as soon as they reach the end.
3. Within a minute, cards show a gist, a next step and themes (needs step 4).
4. On a card: **Make task** → **Create task**. Then follow "In Voy ↗" to see it (needs step 5).
5. Direct posting (no site tab): close the Socials tabs, open `threads.com/saved` and wait a few seconds. The extension badge should show ✓ or `+N`. If it shows `!`, Chrome didn't send the Access cookie: set the Access cookie's SameSite to None (step 2), sign in again, and retry. Syncs started from the Sync button aren't affected.
6. **View as visitor** (top right) shows exactly what the public sees.
