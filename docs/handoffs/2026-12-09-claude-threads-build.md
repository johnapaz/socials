# 2026-12-09 — Claude — johnapaz.com/socials first build

Agent: claude · Branch `claude/fervent-brown-zqgio8` · [johnapaz/socials#1](https://github.com/johnapaz/socials/pull/1) · Voy [johnapaz/voy#150](https://github.com/johnapaz/voy/pull/150) (issue [johnapaz/voy#149](https://github.com/johnapaz/voy/issues/149))

## Done and verified

- Phases 0–5 are built. See [README](../../README.md), [ADR 0001](../decisions/0001-architecture.md), [sync](../sync.md) and [setup](../setup.md).
- **Checks**, run in the cloud container. GitHub CI passes `npm run check`, `npm test` and the browser and Lighthouse jobs; the CI run on #1 succeeded.
  - `npm run check`: passed.
  - `npm test`: 52 passed.
  - `npm run test:browser`: 36 passed. The real extension's Sync flow finishes end to end in about 24 s against a synthetic Threads page.
  - `npm run test:lighthouse`: accessibility 100 on all six pages.
- **Voy `associateLink`** ([#150](https://github.com/johnapaz/voy/pull/150)):
  - Backend tests: 170 of 172 pass. The 2 failures also fail on `main` in a shallow clone.
  - Web: unit 139 passed, e2e 81 passed. Both contract pin scripts pass.
- **Review fixes** (Codex review on #1, all threads resolved in `7671c0c`):
  - A full sync starts from the top of the list, and counts as complete only after empty rounds at the bottom; a scroller that stops early ends incomplete.
  - Leaving Saved mid-run cancels the harvest and sends nothing.
  - Enrichment ids go to D1 in chunks of 90; the test D1 shim now enforces D1's 100-parameter limit.
  - A feed filter change replaces any request in flight, so the list always matches the latest filter.
  - When the owner sign-in expires, the workspace, open dialogs and cached saves are cleared before the public shelf shows.
  - Owner requests that resolve after sign-out, or after switching to visitor view, are dropped (a session epoch), so no private dialog or data comes back.
  - A shelf response that lands after a newer render (visitor view and straight back) is dropped.
  - Access signing keys are cached across requests (10 min; one download for concurrent misses; unknown key ids refetch at most every 30 s).
  - Toolbox rebuilds after any reload of the saves.
  - Search and theme filters apply to the Deck.
  - Enrichment never overwrites an edit John makes while the model request is pending (checked inside the one UPDATE).
  - Week grouping uses the viewer's local Monday in every time zone.
  - The weekly posting goal and four-week trend use local calendar weeks in New York, correct across daylight-saving changes.
  - The Deck tracks handled cards one by one, so acting on a searched card never drops others.
  - Toolbox keys app store items by their own id (Play, App Store, Chrome Web Store, Figma Community, scoped npm).
  - Failed summaries back off (1 h doubling to a week, migration `0002_enrich_attempts`) behind never-tried saves, so refused posts never starve the queue.
  - Voy #150: link keys keep path and query case.
  - The 10-minute full-sync limit starts when a full harvest is allowed to scroll, so closed, incomplete or failed runs count too.
  - Near-duplicate detection uses exact prefix filtering (same groups as the pairwise scan; 3,000 posts of 400 words in about 1.2 s, where the pairwise scan took 86 s).
  - The sync lock is a lease renewed by progress; a tab that lost it cannot upload a full harvest.
  - A refused single-card summary shows as a failure and keeps the old summary.
  - A sync that fails partway is recorded as incomplete and never counts as the last full sync.
  - Taking the sync lock is serialised in the service worker, so two tabs can never both be allowed to scroll; a retried sync repairs missing metadata rows.
  - "Acted on this week" counts Voy actions completed this week, the same definition as the total.
  - After a sync, the workspace reloads every 5 s (up to 3 min) while new cards wait for their background summary.
  - A re-summary that fails keeps the old summary and is retried automatically after its backoff.
  - A send to Voy claims its card first (migration `0003_action_claim`), so two tabs can't both write to Voy; a crashed claim expires after 2 minutes.
  - Note and themes fields keep unsaved text, focus and caret across redraws; a field counts as saved only once the server accepts it, and a failed save retries when the field is left.
  - Saves of one field run in order (a change back included), so the newest edit always lands last.
  - Edits apply to the current copy of a card after a background reload.
- **Production address** (John, 2026-12-09): `johnapaz.com/socials`. Every path moved under `/socials/` (page, sign-in, API), and the extension only bridges and accepts Sync requests under `/socials/`. See [ADR 0002](../decisions/0002-production-address.md). The staging health bypass app was moved to `/socials/api/health`.
- **Production resources** (created 2026-12-09 under John's overnight go-ahead): D1 `socials-production` (`c179150a-…`), Access "Socials owner" and "Socials health (bypass)" on `johnapaz.com/socials/...`. IDs are in `wrangler.jsonc`; migrations are applied by the deploy workflow on its first production run.
- **Not deployed, and why:** the Worker bundle (2 MB with the Anthropic SDK) is too large to upload through the Cloudflare connector, this session's proxy blocks writing GitHub Actions secrets, and using a temporary Cloudflare token from the container was refused by the session's permission check. That token was deleted unused. The deploy workflow now skips with a warning on `main` until the secrets exist.
- **Cloudflare, created 2026-12-09:**
  - D1 database `socials-staging` (`937ac522-…`).
  - Access app "Socials staging": the whole `socials-staging.johnapaz.workers.dev`, John only, 24 h. Its AUD is in `wrangler.jsonc`.
  - Access app "Socials staging health (bypass)": `/socials/api/health` only (moved from `/api/socials/health` with the path change).

## Not done, and why

| Item | Blocked on |
| --- | --- |
| Staging deploy | Repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (John). Once they're set, merging to `main`, or running **Deploy** by hand, migrates D1, deploys, and checks the served version. |
| Feed data, summaries, Voy push on staging | Worker secrets `THREADS_TOKEN`, `ANTHROPIC_API_KEY`, `VOY_ASSISTANT_KEY` ([setup](../setup.md) steps 3–5). |
| Add as resource | John's answer on keeping path and query case in link keys, then merge and release of Voy #150 (owner decision: Voy contract change). |
| Production | Address decided: `johnapaz.com/socials` ([ADR 0002](../decisions/0002-production-address.md)); D1 and Access apps exist. Needs the deploy secrets, then John's go-ahead to proxy the apex records (a whole-site change). |
| Real-world sync | Loading the extension in John's Chrome. Never run against the real threads.com yet. |

## Unverified

- The harvester's selectors against the live threads.com Saved page (only a synthetic page so far).
- Chrome sending the Access cookie on direct service-worker posts. The Sync button uses the site-tab path, which is tested.
- Threads API field names and insights against a real token (only fakes so far).

## Next

1. John: the two repository secrets, then the three Worker secrets, then load the extension ([setup](../setup.md)).
2. Agent: merge #1 when CI is green, watch the staging deploy, then run setup step 7 with John and fix whatever the live Threads markup needs.
