# Setting up snap-watch

About 30 minutes, once. After that, everyone uses the web page and nobody touches GitHub.

## How it fits together

```
Web page  ──>  Cloudflare Worker  ──>  snap-watch-data (private repo, watches.json)
                    │                              │
                    │ every 15 min: "run now"      │ read each run
                    v                              v
              snap-watch (this public repo: checks Snap, sends ntfy alerts)
```

- **The page and the Worker** are on Cloudflare (free). The Worker holds the GitHub key, so the page never sees it.
- **The watches** live in a private repo, so nobody's dates are public.
- **The checker** lives in this public repo, because public repos get free unlimited GitHub Actions time.

## 1. Create the private data repo

[github.com/new](https://github.com/new). Name it `snap-watch-data`, set it to **Private**, and leave everything else off. Leave it empty. The Worker creates `watches.json` the first time someone signs up.

## 2. Create two GitHub tokens

Go to GitHub, then **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**. Create both tokens yourself. Don't paste them into a chat.

There are two because each job gets only the access it needs.

**Token A: `snap-watch worker`** (goes into Cloudflare)
- Repository access: **Only select repositories**, then `snap-watch-data` and `snap-watch`.
- Permissions:
  - **Contents: Read and write**
  - **Actions: Read and write**
- Expiry: 1 year. Set a reminder to renew it.

**Token B: `snap-watch reader`** (goes into GitHub)
- Repository access: only `snap-watch-data`.
- Permissions: **Contents: Read-only**.

## 3. Give the checker its settings

Go to this repo, then **Settings**, **Secrets and variables**, **Actions**.

- **Secrets** tab, **New repository secret**:
  - `DATA_TOKEN`: Token B
  - `ADMIN_TOPIC`: your own ntfy channel for health alerts, for example `snap-horatio-5a22820950fe`
- **Variables** tab, **New repository variable**:
  - `DATA_REPO`: `horatiolyons/snap-watch-data`

## 4. Put the Worker on Cloudflare

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com). It's free.
2. Go to **Workers & Pages**, **Create**, **Create Worker**. Name it `snap-watch`, then click **Deploy**.
3. Click **Edit code**. Delete everything in it and paste the whole of [`worker/worker.js`](worker/worker.js). Click **Deploy**.
4. Go to **Settings**, **Variables and Secrets**, and add:
   - `GITHUB_TOKEN`: type **Secret**, value Token A
   - `DATA_REPO`: type **Text**, value `horatiolyons/snap-watch-data`
   - `WATCHER_REPO`: type **Text**, value `horatiolyons/snap-watch`
   - `MAX_WATCHES` (optional): **Text**, default `50`
5. Go to **Settings**, **Trigger Events**, **Add**, **Cron Triggers**. Set it to every 15 minutes: `*/15 * * * *`.

Your page is now live at the address Cloudflare shows, something like `snap-watch.<you>.workers.dev`.

## 5. Test it

1. Open the page and add a watch. Pick a route with Snap tickets right now, so you see a real alert. London to Amsterdam often has some.
2. Follow the page's instructions to subscribe in ntfy. A welcome message should be waiting.
3. In this repo, go to **Actions**, **Snap watch**, **Run workflow**. Leave the test box unticked. Within a minute or two you should get an **OPEN** alert for that date.
4. Delete the test watch from its edit link and add your real one.

## Sharing it

Send friends the page address. Each person gets their own alert channel and a private edit link. Nobody sees anyone else's watch.

## Alerts

- **OPEN**: a watched date has Snap tickets. Tap the alert to book. Batches can sell out in minutes.
- **Price change**: still open, at a new price.
- **Gone**: sold out or withdrawn.
- **snap-watch is being blocked** (sent only to `ADMIN_TOPIC`): Eurostar stopped serving the page four checks in a row. The watcher deliberately doesn't try to get round this.

## Pausing it

In Cloudflare, delete the Cron Trigger. In GitHub, go to **Actions**, **Snap watch**, **...**, **Disable workflow**.
