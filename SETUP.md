# Setting up snap-watch

About 20 minutes, once. After that, everyone uses the web page and nobody touches GitHub.

## How it fits together

```
Web page  ──>  Cloudflare Worker  ──writes──>  watches.json (in this repo)
                    │                                 │
                    │ every 15 min: "run now"         │ read each run
                    v                                 v
              Snap watch workflow (this repo: checks Snap, sends ntfy alerts)
```

- **The page and the Worker** run on Cloudflare (free). The Worker holds the GitHub key, so the page never sees it.
- **`watches.json`** sits in this repo. It holds only first names, routes and dates. Alert channels aren't stored. They're worked out from each watch's ID plus a secret phrase that only the Worker and the checker know. So the repo can stay public, which keeps GitHub Actions free.

## 1. Make up a secret phrase

Make a long random phrase. A password manager's generator is ideal. Keep it somewhere safe. It goes into both Cloudflare and GitHub, and must be identical in both. If you change it later, everyone's alert channel changes too.

## 2. Create one GitHub token (you do this; don't paste it into a chat)

1. Go to GitHub, then **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**.
2. Name: `snap-watch worker`. Expiry: 1 year. Set yourself a renewal reminder.
3. Repository access: **Only select repositories**, then `snap-watch`.
4. Permissions:
   - **Contents: Read and write**
   - **Actions: Read and write**
5. Generate the token and copy it.

## 3. Give the checker its two secrets

In this repo, go to **Settings**, **Secrets and variables**, **Actions**, **New repository secret**.

- `TOPIC_SECRET`: the phrase from step 1
- `ADMIN_TOPIC`: your own ntfy channel for health alerts, for example `snap-horatio-5a22820950fe`

## 4. Put the Worker on Cloudflare

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com). It's free.
2. Go to **Workers & Pages**, **Create**, **Create Worker**. Name it `snap-watch`, then **Deploy**.
3. Click **Edit code**. Delete everything in it and paste the whole of [`worker/worker.js`](worker/worker.js). Click **Deploy**.
4. Go to **Settings**, **Variables and Secrets**, and add:
   - `GITHUB_TOKEN`: type **Secret**, the token from step 2
   - `TOPIC_SECRET`: type **Secret**, the phrase from step 1
   - `WATCHER_REPO`: type **Text**, `horatiolyons/snap-watch`
5. Go to **Settings**, **Trigger Events**, **Add**, **Cron Triggers**. Set it to every 15 minutes: `*/15 * * * *`.

The page is now live at the address Cloudflare shows, something like `snap-watch.<you>.workers.dev`.

## 5. Test it

1. Open the page and add a watch on a route that has Snap tickets right now. London to Amsterdam often does.
2. Subscribe in ntfy as the page tells you. A welcome message should already be there.
3. In this repo, go to **Actions**, **Snap watch**, **Run workflow**. Leave the test box unticked. Within a couple of minutes you should get an **OPEN** alert.
4. Delete the test watch from its edit link and add your real one.

## Sharing

Send friends the page address. Each person gets their own alert channel and a private edit link.

## Alerts

- **OPEN**: a watched date has Snap tickets. Tap to book. Batches can sell out in minutes.
- **TRIP OPEN**: a flexible trip has a matching outbound and return. It lists up to three, cheapest first. Book both legs.
- **Cheaper** / **Pricier**: still open, and the price has moved. Each journey can be set to report rises and drops, drops only, or neither.
- **Gone** / **Trip gone**: sold out, withdrawn, or now over your price limit.
- **snap-watch is being blocked** (only to `ADMIN_TOPIC`): Eurostar stopped serving the page four checks in a row. The watcher deliberately doesn't try to get round this.

## Making the repo private later

It still works. GitHub Actions then counts against your plan's monthly allowance, at about 2,900 runs a month. To keep the cost down, switch the workflow to GitHub's cheapest runner, `ubuntu-slim`.

## Automatic Worker updates (one-off)

Cloudflare can redeploy the Worker by itself whenever the code in this repo changes. Set it up once:

1. In Cloudflare, open the `snap-watch` Worker, then **Settings**, then **Build**, then **Connect**.
2. Choose **GitHub**. Let the Cloudflare app see the `snap-watch` repo when GitHub asks. Only that repo is needed.
3. Pick the repo `horatiolyons/snap-watch` and the branch `main`.
4. Leave the build command empty, the deploy command as `npx wrangler deploy`, and the path as `/`.
5. Save. Cloudflare runs a first deploy straight away. It should go green within a minute or two.

From then on, every change to `worker/worker.js` or `wrangler.toml` goes live on its own. The settings come from [`wrangler.toml`](wrangler.toml), which holds the repo name and the 15-minute schedule. Your two secrets stay in Cloudflare and aren't touched.

Changes to the checker (`watch.py`) never needed a deploy. The next run picks them up.

## Pausing it

In Cloudflare, delete the Cron Trigger. In GitHub, go to **Actions**, **Snap watch**, **...**, **Disable workflow**.
