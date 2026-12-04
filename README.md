# Watchlist

Track stock price changes across seven intervals and trailing dividend yields in a browser. The watchlist and its market history live in a JSON file you select in Google Drive. [Open Watchlist](https://jinshil.github.io/watchlist/)

## Using your file

Choose **Open from Google Drive** to select an existing Watchlist JSON file, or **Create watchlist** to choose its name and folder. The browser remembers the account and file ID, including after a rename or move. **Change file** opens another watchlist. If you used the earlier local-only app, you can import that browser’s saved tickers and prices once.

Add a Yahoo Finance symbol such as `AAPL`, `BRK-B`, or `005930.KS`. The app calculates price changes from completed, split-adjusted closes. One day compares the two most recent closes. Longer intervals compare with the close on or before the target date in the exchange’s calendar. Yield uses the trailing twelve months of cash dividends through the latest close.

Edits are saved in IndexedDB before they sync to Drive. A previously opened watchlist can reopen offline once its application files have been cached. On a later visit, **Reconnect to sync** authorizes Google again. Pending edits stay with their original file and account when you switch. Wait for **Synced to Drive** before clearing browser data.

Two devices can edit different tickers offline. Each keeps its latest membership edit for each ticker, including removals. Sync merges these records and retains a complete price history on one split basis for each symbol. If devices upload simultaneously, the next sync from a device holding a missing edit reconciles the file.

## Google Drive setup

The site needs a Google Cloud **web OAuth client ID** and a **Google Picker browser API key** from the same project. The app sends authorized file requests directly from the browser to Google.

1. Select a project in Google Cloud and enable the **Google Drive API** and **Google Picker API**. [Google Cloud API library](https://console.cloud.google.com/apis/library)
2. Configure Google Auth Platform branding, audience, and data access. Declare `https://www.googleapis.com/auth/drive.file`. For an external app in testing, add the Google accounts that will test it. For the published site, the home page is `https://jinshil.github.io/watchlist/` and the privacy page is `https://jinshil.github.io/watchlist/privacy.html`. [Google Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
3. Create an OAuth client of type **Web application**. Add `https://jinshil.github.io` under **Authorized JavaScript origins**. For local development, also add `http://localhost` and `http://localhost:8000`. [Google web client setup](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid)
4. Create an API key, select **Websites** for the application restriction, and allow `https://jinshil.github.io/*` plus `http://localhost:8000/*` if testing locally. Restrict the key to the **Google Picker API**. [Google Picker setup](https://developers.google.com/workspace/drive/picker/guides/overview)
5. For a personal test, enter those two public browser values in **Google Drive setup** on the watchlist and select **Save setup on this browser**. To configure the site for all visitors, set `clientId` and `pickerApiKey` in [google-config.json](google-config.json) and deploy it. The project number is read from the client ID. Keep OAuth client secrets and user tokens out of that file.

## Development

Run `python -m http.server 8000` in this directory and open `http://localhost:8000/`. Run `node --test` with Node.js 22 or later. GitHub Pages serves the root of `main`. When changing cached application assets, update the cache version in [sw.js](sw.js).

With Playwright and its Chromium browser installed, run `node qa/drive-smoke.cjs` to exercise Google Drive setup, offline reopening, and two-device sync using simulated Google and Yahoo services.
