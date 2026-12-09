# Agent entry point

Read [README.md](README.md), the [architecture decision](docs/decisions/0001-architecture.md), [how sync works](docs/sync.md) and the newest file in [docs/handoffs/](docs/handoffs/) before changing anything.

## Rules

- **Privacy is the product.** Public routes and public rendering must never expose scraped post text, gists, next steps, statuses, notes, project matches or Voy actions. Keep `worker/test/privacy.test.mjs` and the privacy tests in `worker/browser/ui.test.mjs` passing, and extend them when you add a field.
- **Respect Threads.** The extension runs only in John's signed-in browser, only when he presses Sync or opens the page. Don't add unattended scraping, stored Threads credentials, clicks or writes on Threads, or faster scrolling than the limits in [sync](docs/sync.md#limits-that-protect-threads-and-the-data).
- **Settled decisions** (don't reopen): public shelf with private actions; no phone share flow and no scheduled scraping; Voy push chosen per card (task or resource); as few secrets for John as possible, with Access cookies over tokens.
- **Voy** changes go through Voy's supported assistant tools API. Changes to Voy itself go through a Voy pull request under Voy's own rules.
- Work on a branch and open pull requests to `main`. CI (`.github/workflows/ci.yml`) must be green. John doesn't review pull requests by default: record decisions in `docs/decisions/` and finish each session with a new file in `docs/handoffs/`.
- Attribute work with an `Agent: <name>` line in each commit message and pull request description.
- Never commit secrets, real Threads data or personal records. Tests use synthetic data only (`worker/dev/fixture.mjs`, `worker/browser/fixtures/`).
- Run `npm run check`, `npm test` and `npm run test:browser` in `worker/` before pushing. Say plainly in the pull request which checks ran.
