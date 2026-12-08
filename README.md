# snap-watch

> **Status, 8 Dec 2026:** Eurostar blocks automated checks from cloud servers, so the 15-minute cloud schedule is paused. Checks now run from your own Chrome through the [extension](extension/README.md). The web page is still where you add and edit watches.

Get a phone alert when Eurostar Snap tickets open for your dates.

- **One web page.** Add a watch with a route, dates and number of adults. You get your own alert channel and a private link to edit or delete the watch. No GitHub account needed.
- **Two kinds of journey.** *Specific dates*: watch each date in a range, optionally in both directions, with optional time of day (morning or afternoon) and a price limit. Each direction and date is bought separately. *Flexible trip*: give a window and a range of nights, and it alerts when an outbound and a matching return are both on sale, cheapest first.
- **Alerts you can tune.** Mark a journey urgent to break through silent mode, or leave it quiet for backup dates. Price alerts can report rises and drops, drops only, or nothing.
- **Every 15 minutes, free.** A Cloudflare Worker starts a check on GitHub Actions. Nobody's computer has to be on.
- **Light on Eurostar.** Each route takes one page load per check, however many people are watching it. Each open watched date takes one more. The checker reads the data block the public Snap search page already contains.
- **Useful alerts** through [ntfy](https://ntfy.sh), a free push app with no account needed. Each alert gives the slot, the exact train and departure time (Snap hides these until 48 hours before), the total price and seats left. Tap it to open the Snap booking page.
- **Read only.** It never books. If Eurostar starts blocking it, the owner is told and the checker stops. It doesn't try to get round the block.

## What's where

| Part | Where | File |
|---|---|---|
| Web page and API | Cloudflare Worker, redeployed automatically from this repo | `worker/worker.js`, `wrangler.toml` |
| Watches | This repo (first names, routes, dates; no alert channels) | `watches.json` |
| Checker | This repo, GitHub Actions | `watch.py`, `.github/workflows/watch.yml` |

Setup is in [SETUP.md](SETUP.md).
