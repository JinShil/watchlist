# Watchlist

A browser-based stock watchlist with closing prices, seven price-change intervals, and trailing dividend yields. Open the [watchlist on GitHub Pages](https://jinshil.github.io/watchlist/).

Add a Yahoo Finance symbol such as `AAPL`, `BRK-B`, or `005930.KS`. Each browser saves its own tickers in local storage and its price history in IndexedDB. Yahoo requests pass through the public cors.dev relay, which receives the requested ticker and date range.

Returns use completed, split-adjusted daily closes. The one-day return compares the last two closes. Longer intervals compare the latest close with the close on or before the target date in the exchange’s calendar. Dividend yield uses the previous 12 months of cash dividends through the latest close. Missing history and unreported dividends display as `N/A`.

## Development

Serve this directory with `python -m http.server 8000` and open `http://localhost:8000/`. Run `node --test` with Node.js 22 or later. GitHub Pages serves the root of the `main` branch directly.
