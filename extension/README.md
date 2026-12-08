# snap-watch Chrome extension

Checks Eurostar Snap from your own Chrome and alerts your phone (ntfy) and computer when a journey you watch opens, changes price or sells out. It never books anything.

Eurostar blocks automated checks from servers, so checks run here, in your real browser. They only happen while Chrome is open.

## Install (about 2 minutes)

1. Download `snap-watch-extension.zip` and unzip it. Keep the folder somewhere permanent, such as Documents. Chrome loads it from there.
2. In Chrome, go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the unzipped `snap-watch-extension` folder.
5. The settings page opens. Paste your **edit link** from the snap-watch page and click **Save**.
6. Optional: pin it with the puzzle-piece icon so the bell sits in your toolbar.

## Using it

- Click the bell to see when it last checked, what's open, and a **Check now** button.
- Change journeys on your snap-watch page through **Edit my watch**. The extension picks up changes at its next check.
- Sometimes Snap shows a quick check page first. The extension then opens Snap in a minimised window for a few seconds and closes it again.

## Updating

Download the new zip, replace the folder's contents, then click the reload arrow on the extension in `chrome://extensions`.
