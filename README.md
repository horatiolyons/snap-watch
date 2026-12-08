# snap-watch

Get a phone alert when Eurostar Snap tickets open for your dates.

- **One web page.** Add a watch with a route, dates and number of adults. You get your own alert channel and a private link to edit or delete the watch. No GitHub account needed.
- **Every 15 minutes, free.** A Cloudflare Worker starts a check on GitHub Actions. Nobody's computer has to be on.
- **Light on Eurostar.** Each route takes one page load per check, however many people are watching it. Each open watched date takes one more. The checker reads the data block the public Snap search page already contains.
- **Useful alerts** through [ntfy](https://ntfy.sh), a free push app with no account needed. Each alert gives the slot, the exact train and departure time (Snap hides these until 48 hours before), the total price and seats left. Tap it to open the Snap booking page.
- **Read only.** It never books. If Eurostar starts blocking it, the owner is told and the checker stops. It doesn't try to get round the block.

## What's where

| Part | Where | File |
|---|---|---|
| Web page and API | Cloudflare Worker | `worker/worker.js` |
| Watches | This repo (first names, routes, dates; no alert channels) | `watches.json` |
| Checker | This repo, GitHub Actions | `watch.py`, `.github/workflows/watch.yml` |

Setup is in [SETUP.md](SETUP.md).
