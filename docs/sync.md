# How Saved sync works

[← README](../README.md) · decision record: [0001](decisions/0001-architecture.md)

Threads has no API for saved posts, so the Chrome extension in `extension/` reads them from `threads.com/saved` in John's own signed-in browser. Nothing runs unattended, and no Threads credentials are stored anywhere.

## The flow

1. **Sync** on `/socials/` → Saved (or sync on load, when the last full sync is more than 6 h old) posts a `sync-request` message to the page.
2. `bridge.js`, the extension's content script on the Socials site, passes it to the service worker (`background.js`).
3. The service worker checks the limits below, then opens `https://www.threads.com/saved#sync` in the foreground.
4. `harvest.js` asks the service worker for permission, then scrolls the page's real scroll container in steps under one screen high. It waits at least 2.5 s (plus jitter) per step, reads every post on screen each time (the list is virtualized), and stops after 8 steps at the bottom of the list that find nothing new. Steps with nothing new anywhere else (a tall post, a slow batch) don't count. A run is complete only when it ends that way: if scrolling stops moving before the bottom, or a cap is hit, the run is sent as incomplete, so nothing is marked removed. A full run first scrolls back to the top of the list, so a restored scroll position cannot skip posts. If the tab leaves Saved mid-run, the harvest is cancelled and nothing is sent.
5. The service worker sends the harvest to the site tab. `bridge.js` posts it to `/socials/api/owner/threads/saves/sync` as a same-origin request, so Cloudflare Access sees an ordinary first-party request with its cookie. With no site tab open, the service worker posts directly with `credentials: "include"`.
6. The Worker records a `sync_runs` row, adds new saves, restores returning ones, marks removals (complete full runs only), and queues enrichment for new saves. The hourly run summarises any still waiting, never-tried saves first. A save that fails waits 1 h, 2 h, 4 h and so on (at most a week) before the next automatic try, so a few posts the model refuses never hold up the rest. "Summarise" on a card always tries at once.
7. The site shows "Sync finished: N found, M new…", and the extension closes the Threads tab it opened.

Every visit to `threads.com/saved` also runs a **quick sync** of the top ~20 posts, without scrolling, at most every 2 minutes.

## Limits that protect Threads and the data

| Rule | Where |
| --- | --- |
| Full sync at most once every 10 minutes, counted from when a full harvest is allowed to scroll (so a run that is closed, ends incomplete or fails to upload still counts; a page that shows no posts at all does not). The button explains when it can run again. | `background.js` `FULL_MIN_GAP_MS` |
| Quick sync at most every 2 minutes | `background.js` `QUICK_MIN_GAP_MS` |
| At least 2.5 s per scroll step; stop after 8 empty steps at the bottom; hard caps of 800 steps and 3,000 posts; leaving Saved cancels | `harvest.js` |
| Only one sync at a time. The lock is a lease that every progress report renews, so a long healthy run keeps it; it lapses after 10 min with no progress. A tab that has lost the lock cannot upload a full harvest. Closing the Threads tab cancels it. | `background.js` |
| Removals only on a complete full run, and never when it found fewer than half the active saves | `worker/src/sync.mjs` `REMOVAL_GUARD` |
| The harvester never clicks, types or posts on Threads | `harvest.js` |

Don't lower these to make syncs faster.

## What is captured

For each post: canonical URL (`https://www.threads.com/@handle/post/<code>`), posted time, the visible text with UI labels and counts removed (≤4,000 characters), outbound links (unwrapped from `l.threads.com` on the server, tracking parameters removed) and a media kind (text, image, carousel, video; text with links becomes `link`). The text is stored privately for enrichment and the owner view. Public pages show only the official Threads embed.

## Known limits

- **Quoted posts.** A post quoted inside a saved post has its own timestamp link, so it's harvested as if it were saved. If that's noisy, John can set it to Let go. The browser test `harvest.test.mjs` documents the behaviour.
- **Threads markup changes.** The harvester relies only on `a[href*="/post/"]` containing `time[datetime]`. If Threads changes that, syncs report "No saved posts showed up" and remove nothing.
- **Direct posting without a site tab** depends on Chrome sending the Access cookie on an extension request. The tested path is through the site tab, which is what the Sync button uses. Check the direct path once on staging (see [setup](setup.md#7-check-it-works)).
- **Phone.** There's no extension on the phone, so the Saved tab there shows the last sync time and "Sync from your computer".

## Testing without Threads

`worker/browser/fixtures/threads-saved.html` is a synthetic Saved page: a scrolling `div`, lazy batches and a virtualized window. `harvest.test.mjs` runs the harvester against it with short waits. `extension.test.mjs` loads the real extension in Chromium, maps `www.threads.com` to a local HTTPS server serving the fixture, and runs the whole Sync flow against the local dev server at full human pace (~25 s).
