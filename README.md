# snap-watch

Sends a phone alert when Eurostar Snap tickets open for the dates you care about.

- Checks every 15 minutes, for free, on GitHub Actions. Your computer can be off.
- One page load per route per check. It reads the data block the public Snap search page already contains.
- Alerts go through [ntfy](https://ntfy.sh), a free push app with no account needed.
- Each alert gives the slot, the exact train and departure time (Snap hides these until 48 hours before), the total price and seats left. Tap it to open the Snap booking page.
- Read only. It never books anything. If Eurostar starts blocking it, it tells you and stops. It does not try to get round the block.

Dates and alert channels are stored in a GitHub secret called `WATCHES`, so nothing personal is in this public repo. The format is in `watches.example.json`.

Setup, and how to add a friend, are in [SETUP.md](SETUP.md).
