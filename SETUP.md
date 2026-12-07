# Setting up snap-watch

About 20 minutes the first time.

## 1. Get alerts on your phone

1. Install **ntfy** from the App Store or Google Play.
2. Tap **+** and subscribe to your topic name. It's the `ntfy` value in your watch, for example `snap-horatio-5a22820950fe`.
3. Treat the topic name like a password. Anyone who knows it can read your alerts.

## 2. Check alerts arrive

1. In the repo, open **Actions**, then **Snap watch**, then **Run workflow**.
2. Tick **Only send a test alert** and run it.
3. A test alert should reach your phone within a minute.

## 3. Make it run every 15 minutes

GitHub's own timer runs hours late on free accounts, so a free service called cron-job.org starts each run instead. It needs a GitHub token that can only start this one workflow.

**Create the token (you do this yourself; don't paste it into Claude):**

1. GitHub: **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**.
2. Name: `snap-watch trigger`. Expiration: 90 days.
3. Repository access: **Only select repositories**, then pick `snap-watch`.
4. Permissions: **Actions: Read and write**. Leave everything else as No access.
5. Generate it and copy it.

**Create the cron job:**

1. Sign up at [cron-job.org](https://cron-job.org) (free).
2. **Create cronjob**.
   - URL: `https://api.github.com/repos/horatiolyons/snap-watch/actions/workflows/watch.yml/dispatches`
   - Schedule: every 15 minutes.
3. Open the **Advanced** tab.
   - Request method: **POST**
   - Headers:
     - `Authorization`: `Bearer ` followed by your token
     - `Accept`: `application/vnd.github+json`
   - Request body: `{"ref":"main"}`
4. Save. Use **Test run**. It should answer **204**.
   - 404 means the URL is wrong or the token isn't limited to this repo.
   - 401 means the Authorization header is malformed.

After that, **Actions** should show a new run roughly every 15 minutes.

## 4. Change dates or add a friend

The watches live in the repo secret `WATCHES` (**Settings**, **Secrets and variables**, **Actions**). It's a JSON list. Copy the shape from `watches.example.json`.

For each friend:

1. Pick a random topic name for them, for example `snap-sam-` plus a few random letters and numbers.
2. Add an entry with their name, topic, routes, number of adults and dates. Stations: london, paris, brussels, lille, amsterdam, rotterdam, cologne.
3. Send them the topic name and step 1 above.

Keep the total small. Each route costs one page load per check, and each open watched date costs one more. A handful of friends is fine.

## What the alerts mean

- **OPEN**: a watched date has Snap tickets. Book fast, because batches can sell out in minutes.
- **Price change**: still open, new price.
- **Gone**: sold out or withdrawn.
- **snap-watch is being blocked**: Eurostar stopped serving the page four checks in a row. The watcher stays as it is and does not try to get round the block.

## Pausing it

Pause the cron job on cron-job.org. Also disable the workflow under **Actions**, **Snap watch**, **...**, **Disable workflow**.
