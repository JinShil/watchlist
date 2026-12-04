import { marketDay, marketInstant, shiftDays, utcStart } from "./dates.js";

const RELAY = "https://proxy.cors.dev/";
const YAHOO = "https://query1.finance.yahoo.com";
const CHART = YAHOO + "/v8/finance/chart/";

export function normalizeSymbol(input) {
  if (typeof input !== "string") return "";
  const symbol = input.trim().toUpperCase();
  return /^[A-Z0-9^][A-Z0-9.^=&_+-]{0,63}$/.test(symbol) ? symbol : "";
}

export async function fetchExchange(symbol) {
  const query = new URLSearchParams({ q: symbol, quotesCount: "5", newsCount: "0", listsCount: "0" });
  try {
    const response = await fetch(RELAY + YAHOO + "/v1/finance/search?" + query, {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) return null;
    const { quotes } = await response.json();
    const exchange = quotes?.find(quote => quote.symbol === symbol)?.exchange;
    return typeof exchange === "string" ? exchange : null;
  } catch { return null; }
}

export async function fetchExpenseRatio(symbol) {
  const url = `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/`;
  try {
    const response = await fetch(RELAY + url, {
      cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) return null;
    // Parse the quote's visible ETF field without loading resources from the page.
    const page = document.createElement("template");
    page.innerHTML = await response.text();
    const value = page.content.querySelector('[title="Expense Ratio (net)"] + .value')?.textContent.trim();
    return /^\d+(?:\.\d+)?%$/.test(value) ? Number.parseFloat(value) : null;
  } catch { return null; }
}

export function parseChart(result, from, to) {
  const source = result.meta;
  if (!source?.symbol || !source.exchangeTimezoneName) {
    throw new Error("Yahoo returned incomplete exchange information.");
  }
  const zone = source.exchangeTimezoneName;
  const dayOf = seconds => marketDay(seconds * 1000, zone);
  const inRange = day => day >= from && day <= to;
  const prices = [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  for (const [i, timestamp] of (result.timestamp ?? []).entries()) {
    const close = closes[i];
    if (!Number.isFinite(timestamp) || !Number.isFinite(close) || close <= 0) continue;
    const day = dayOf(timestamp);
    if (inRange(day)) prices.push({ day, close });
  }
  const events = name => Object.values(result.events?.[name] ?? {})
    .filter(event => Number.isFinite(event.date))
    .map(event => ({ ...event, day: dayOf(event.date) }))
    .filter(event => inRange(event.day));
  const session = source.currentTradingPeriod?.regular;
  return {
    meta: {
      name: source.longName || source.shortName || source.symbol,
      exchange: typeof source.exchangeName === "string" ? source.exchangeName : "",
      currency: source.currency || "", zone, type: source.instrumentType,
      priceHint: source.priceHint ?? 2,
      firstDay: Number.isFinite(source.firstTradeDate) ? dayOf(source.firstTradeDate) : null,
      marketTime: (source.regularMarketTime || 0) * 1000,
      sessionStart: (session?.start || 0) * 1000, sessionEnd: (session?.end || 0) * 1000
    },
    prices,
    dividends: events("dividends").map(e => ({
      day: e.day, id: String(e.date), amount: Number.isFinite(e.amount) ? e.amount : null,
      currency: e.currency || source.currency || ""
    })),
    splits: events("splits").map(e => ({ day: e.day, ratio: e.splitRatio || `${e.numerator}:${e.denominator}` }))
  };
}

// Both dates are inclusive. Before the first response the exchange timezone is unknown.
export async function fetchChart(symbol, from, to, zone, now = Date.now()) {
  const start = zone ? marketInstant(from, 0, zone) : utcStart(shiftDays(from, -1));
  const end = zone ? marketInstant(shiftDays(to, 1), 0, zone) : utcStart(shiftDays(to, 2));
  const query = new URLSearchParams({
    period1: String(Math.floor(start / 1000)),
    period2: String(Math.min(Math.ceil(now / 1000), Math.floor(end / 1000))),
    interval: "1d", events: "div,splits", includePrePost: "false"
  });
  let response;
  try {
    response = await fetch(RELAY + CHART + encodeURIComponent(symbol) + "?" + query, {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20_000)
    });
  } catch {
    throw new Error("Couldn’t reach the Yahoo data relay.");
  }
  if (response.status === 429) {
    const error = new Error("The data service is rate-limiting requests.");
    const retry = response.headers.get("Retry-After");
    const waitUntil = /^\d+$/.test(retry ?? "") ? now + Number(retry) * 1000 : Date.parse(retry);
    error.retryAt = Number.isFinite(waitUntil) ? waitUntil : now + 60_000;
    throw error;
  }
  const payload = await response.json().catch(() => null);
  const chart = payload?.chart;
  if (chart?.error?.code === "Not Found") {
    const error = new Error("Yahoo couldn’t find this ticker.");
    error.unknownSymbol = true;
    throw error;
  }
  if (!response.ok || chart?.error || !chart?.result?.[0]) {
    throw new Error(chart?.error?.description || "Yahoo price history is unavailable.");
  }
  return parseChart(chart.result[0], from, to);
}
