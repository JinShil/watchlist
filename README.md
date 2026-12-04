# Watchlist

Track seven intervals of stock price changes, trailing dividend yields, and ETF expense ratios. The app saves your tickers and market history in a JSON file on your computer. [Open Watchlist](https://jinshil.github.io/watchlist/)

## Open or create a watchlist

1. Open the site in a browser with File System Access support, such as desktop Chrome or Edge.
2. Select **Open watchlist** to use an existing Watchlist JSON file, including one made by the previous Google Drive version. Select **Create watchlist** to start an empty file, with the suggested name `watchlist.json`. The native Save dialog lets you choose the name and location. Confirming a replacement in that dialog replaces the existing file.
3. Add a Yahoo Finance symbol such as `AAPL`, `BRK-B`, or `005930.KS`. The app saves ticker edits automatically and writes price updates in batches. **Saved to file** confirms the local write.

Select a ticker symbol to open its quote and chart on Google Finance in a new tab. When the app can’t identify the listing, the link searches for matching Google Finance quotes.

To use Google Drive, select a file in a folder synced by **Google Drive for desktop**. The desktop app handles sign-in and cloud sync. Choose that same file once on each computer. For offline access, mirror the file or make it available offline in Drive. [Google Drive for desktop](https://support.google.com/drive/answer/13401938)

## Returning to your file

The browser remembers the last file. If permission has expired, select **Reconnect to file**. Use **Change file** to open a different watchlist. Canceling the dialog keeps the current watchlist open.

Edits are retained in this browser until the file can be written. If the file moved, use **Locate file** to choose its new location. **Save a copy** can recover the cached watchlist to a new file. Wait for **Saved to file** before clearing browser data.

The app rereads the file before saving and merges ticker changes and complete price histories. Open tabs coordinate writes. A separate desktop sync provider controls when another computer receives a change and how conflicts between devices are resolved.

If this browser has watchlists from an earlier version, select a source under **Previous watchlist on this browser** and choose **Import tickers and history**. Imports include changes previously waiting to sync. Each source can be imported or dismissed once.

## Market data

The app calculates price changes using completed, split-adjusted closes. One day compares the two latest closes. Longer intervals use the close on or before the target date in the exchange’s calendar. Yield uses the trailing twelve months of cash dividends through the latest close.

Fresh history from the file is used immediately. When more prices are due, the app requests missing dates from Yahoo Finance through cors.dev. A change to the split or currency basis triggers a history rebuild. The cached application and locally available watchlist can reopen offline.

The app fetches net ETF expense ratios from Yahoo Finance each time the watchlist loads, even when price history is current. Expense ratios are only available during that visit and display as N/A when Yahoo does not report a value.

## Development

Run `python -m http.server 8000` in this directory and open `http://localhost:8000/`. GitHub Pages serves the root of `main` over HTTPS. Update the cache version in [sw.js](sw.js) when changing cached application files.

Run `node --test` with Node.js 22 or later. With Playwright and Chromium installed, run `node qa/file-smoke.cjs` to test the browser workflow. Add `--native` to exercise the desktop Open and Save dialogs with a temporary file.
