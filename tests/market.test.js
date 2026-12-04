import test from "node:test";
import assert from "node:assert/strict";
import { marketDay, marketInstant, shiftMonths } from "../js/dates.js";
import { googleFinanceQuote, googleFinanceSearch } from "../js/google-finance.js";
import { isFresh, measure, periods, refreshHistory } from "../js/market.js";
import { normalizeSymbol, parseChart } from "../js/yahoo.js";

const ms = Date.parse;
const price = (day, close) => ({ day, close });
const dividend = (day, amount, currency = "USD") => ({ day, id: day, amount, currency });
function batch(day, prices, extra = {}) {
  return {
    meta: { name: "Example", currency: "USD", zone: "America/New_York", type: "EQUITY",
      firstDay: "2026-11-01", marketTime: ms(day + "T21:00Z"),
      sessionStart: ms(day + "T14:30Z"), sessionEnd: ms(day + "T21:00Z") },
    prices, dividends: [], splits: [], ...extra
  };
}

// Selected Yahoo daily closes and distributions displayed by the reference on Dec 4, 2026.
const spy = {
  from: "2024-11-20", meta: { firstDay: "1993-01-29", currency: "USD" },
  prices: [
    price("2024-12-04", 607.659973), price("2025-12-04", 684.390015),
    price("2026-06-04", 757.090027), price("2026-09-04", 770.190002),
    price("2026-11-04", 766.809998), price("2026-11-27", 728.320007),
    price("2026-12-02", 738.859985), price("2026-12-03", 739.179993)
  ],
  dividends: [dividend("2025-12-19", 1.993), dividend("2026-03-20", 1.797),
    dividend("2026-06-18", 1.904), dividend("2026-09-18", 1.889)]
};

test("all seven SPY price returns and trailing yield match the reference", () => {
  const metrics = measure(spy, "2026-12-04");
  assert.deepEqual(periods.map(p => metrics[p.key].toFixed(2)),
    ["21.64", "8.01", "-2.37", "-4.03", "-3.60", "1.49", "0.04"]);
  assert.equal(metrics.yield.toFixed(2), "1.03");
});

test("calendar intervals clamp leap days and pick the previous close across a weekend", () => {
  assert.equal(shiftMonths("2024-03-31", -1), "2024-02-29");
  assert.equal(shiftMonths("2024-02-29", -12), "2023-02-28");
  const history = { ...spy, prices: [price("2024-02-29", 80), price("2024-03-22", 88),
    price("2024-03-27", 100), price("2024-03-28", 110)] };
  const m = measure(history, "2024-03-31");
  assert.equal(m["1m"].toFixed(2), "37.50");
  assert.equal(m["1w"].toFixed(2), "25.00");
  assert.equal(m["1d"].toFixed(2), "10.00");
  assert.equal(m["2y"], null);
});

test("exchange dates and scheduled closing times respect DST and the exchange timezone", () => {
  const friday = marketInstant("2026-03-06", 16 * 3600, "America/New_York");
  const monday = marketInstant("2026-03-09", 16 * 3600, "America/New_York");
  assert.equal(friday, ms("2026-03-06T21:00Z"));
  assert.equal(monday, ms("2026-03-09T20:00Z"));
  assert.equal(marketDay(friday, "Asia/Seoul"), "2026-03-07");
});

test("recent listings and absent dividends show unavailable values", () => {
  const history = { ...spy, meta: { firstDay: "2026-12-03", currency: "USD" }, prices: spy.prices.slice(-1) };
  const m = measure(history, "2026-12-04");
  assert.equal(m["1d"], null);
  assert.equal(m["1y"], null);
  assert.equal(m.yield, null);
  assert.equal(measure({ ...spy, dividends: [] }, "2026-12-04").yield, null);
  assert.deepEqual(measure({ ...spy, prices: [] }, "2026-12-04"), {});
});

test("dividends use an open lower bound, an inclusive close date, and comparable currency units", () => {
  const history = { ...spy, meta: { ...spy.meta, currency: "GBp" }, prices: [price("2026-12-03", 2000)],
    dividends: [dividend("2025-12-03", 90, "GBP"), dividend("2026-12-03", 1, "GBP"),
      dividend("2026-12-04", 20, "GBP")] };
  assert.equal(measure(history, "2026-12-04").yield, 5);
  assert.equal(measure({ ...history, dividends: [dividend("2026-12-03", 1, "USD")] }, "2026-12-04").yield, null);
});

test("Yahoo symbols preserve exchange punctuation and leading zeros", () => {
  assert.deepEqual([" brk-b ", "005930.ks", "^gspc", "gc=f", "m&m.ns"].map(normalizeSymbol),
    ["BRK-B", "005930.KS", "^GSPC", "GC=F", "M&M.NS"]);
  assert.equal(normalizeSymbol("AAPL/SPY"), "");
});

test("Google Finance links preserve the listing, share class and exchange-specific symbol", () => {
  for (const [symbol, exchange, quote] of [
    ["AAPL", "NMS", "AAPL:NASDAQ"], ["IBM", "NYQ", "IBM:NYSE"], ["SPY", "PCX", "SPY:NYSEARCA"],
    ["BRK-B", "NYQ", "BRK.B:NYSE"], ["F-PB", "NYQ", "F-B:NYSE"], ["VFIAX", "NAS", "VFIAX:MUTF"],
    ["BABA", "NYQ", "BABA:NYSE"], ["9988.HK", undefined, "9988:HKG"], ["0700.HK", undefined, "0700:HKG"],
    ["005930.KS", "KSC", "005930:KRX"], ["247540.KQ", undefined, "247540:KOSDAQ"],
    ["RCI-B.TO", "TOR", "RCI.B:TSE"], ["VOLV-B.ST", undefined, "VOLV-B:STO"],
    ["M&M.NS", undefined, "M%26M:NSE"], ["^GSPC", undefined, ".INX:INDEXSP"],
    ["EURUSD=X", undefined, "EUR-USD"], ["JPY=X", undefined, "USD-JPY"], ["GC=F", undefined, "GCW00:COMEX"]
  ]) {
    assert.equal(googleFinanceQuote(symbol, { exchange }), "https://www.google.com/finance/quote/" + quote, symbol);
  }
  assert.equal(googleFinanceQuote("BTC-USD", { type: "CRYPTOCURRENCY" }), "https://www.google.com/finance/quote/BTC-USD");
});

test("unresolved tickers have a search restricted to Google Finance quote pages", () => {
  assert.equal(googleFinanceQuote("IBM"), null);
  assert.equal(googleFinanceQuote("UNKNOWN", { exchange: "unrecognized" }), null);
  assert.equal(googleFinanceQuote("RELIANCE.BO"), null);
  const url = new URL(googleFinanceSearch("A&B", "A & B Inc."));
  assert.equal(url.origin + url.pathname, "https://www.google.com/search");
  assert.equal(url.searchParams.get("q"), "site:google.com/finance/quote/ A&B A & B Inc.");
});

test("Yahoo parsing uses exchange dates, the price close field, and skips null quotes", () => {
  const timestamp = ms("2026-12-02T23:30Z") / 1000;
  const result = { meta: { symbol: "005930.KS", exchangeName: "KSC", exchangeTimezoneName: "Asia/Seoul", currency: "KRW" },
    timestamp: [timestamp, timestamp + 86400],
    indicators: { quote: [{ close: [52, null] }], adjclose: [{ adjclose: [48, 90] }] },
    events: { dividends: { x: { date: timestamp, amount: 2 } } } };
  const data = parseChart(result, "2026-12-03", "2026-12-04");
  assert.equal(data.meta.exchange, "KSC");
  assert.deepEqual(data.prices, [price("2026-12-03", 52)]);
  assert.equal(data.dividends[0].currency, "KRW");
});

test("an open session is excluded, a warm reload does no work, and only the new day is fetched", async () => {
  const today = "2026-12-04";
  const during = ms(today + "T16:00Z");
  const history = await refreshHistory("TEST", null, during, async () =>
    batch(today, [price("2026-12-03", 100), price(today, 500)]));
  assert.deepEqual(history.prices, [price("2026-12-03", 100)]);
  assert.equal(history.through, "2026-12-03");
  assert.equal(history.nextCheck, ms(today + "T21:15Z"));
  assert.equal(await refreshHistory("TEST", history, during + 60_000, assert.fail), history);
  const next = await refreshHistory("TEST", history, ms(today + "T21:20Z"), async (symbol, from, to) => {
    assert.deepEqual([symbol, from, to], ["TEST", today, today]);
    return batch(today, [price(today, 110)]);
  });
  assert.equal(measure(next, today)["1d"].toFixed(2), "10.00");
  assert.ok(isFresh(next, ms("2026-12-06T18:00Z")));
});

test("a covered holiday without bars is retained across visits", async () => {
  const prior = await refreshHistory("TEST", null, ms("2026-11-25T22:00Z"),
    async () => batch("2026-11-25", [price("2026-11-25", 100)]));
  const holiday = await refreshHistory("TEST", prior, ms("2026-11-26T22:00Z"), async () => batch("2026-11-27", []));
  assert.equal(holiday.through, "2026-11-26");
  assert.deepEqual(holiday.prices, prior.prices);
  assert.equal(await refreshHistory("TEST", holiday, ms("2026-11-27T10:00Z"), assert.fail), holiday);
});

test("a delayed daily bar is retried without marking the trading day complete", async () => {
  const now = ms("2026-12-04T21:20Z");
  const result = await refreshHistory("TEST", null, now, async () => batch("2026-12-04", []));
  assert.equal(result.through, "2026-12-03");
  assert.equal(result.nextCheck, now + 15 * 60_000);
});

test("an overdue close stays in the next request even when the quote timestamp also lags", async () => {
  const late = batch("2026-12-04", []);
  late.meta.marketTime = ms("2026-12-03T21:00Z");
  const history = await refreshHistory("TEST", null, ms("2026-12-05T00:30Z"), async () => late);
  assert.equal(history.through, "2026-12-03");
  await refreshHistory("TEST", history, ms("2026-12-07T22:00Z"), async (_, from) => {
    assert.equal(from, "2026-12-04");
    return batch("2026-12-07", [price("2026-12-04", 98), price("2026-12-07", 102)]);
  });
});

test("a split rebuilds prices and dividends together and a failed rebuild preserves the old record", async () => {
  const old = await refreshHistory("TEST", null, ms("2026-12-02T22:00Z"), async () =>
    batch("2026-12-02", [price("2026-12-01", 100), price("2026-12-02", 102)],
      { dividends: [dividend("2026-12-01", 2)] }));
  const split = { day: "2026-12-03", ratio: "2:1" };
  const tail = batch("2026-12-03", [price("2026-12-03", 52)], { splits: [split] });
  const full = batch("2026-12-03", [price("2026-12-01", 50), price("2026-12-02", 51), ...tail.prices],
    { splits: [split], dividends: [dividend("2026-12-01", 1)] });
  const now = ms("2026-12-03T22:00Z");
  const requests = [];
  const updated = await refreshHistory("TEST", old, now, async (_, from) => {
    requests.push(from);
    return requests.length === 1 ? tail : full;
  });
  assert.deepEqual(requests, ["2026-12-03", "2024-11-19"]);
  assert.deepEqual(updated.prices, full.prices);
  assert.deepEqual(updated.dividends, full.dividends);
  assert.equal(measure(updated, "2026-12-03")["1d"].toFixed(2), "1.96");
  await assert.rejects(refreshHistory("TEST", old, now, async (_, from) => {
    if (from === "2026-12-03") return tail;
    throw new Error("Relay offline");
  }), /Relay offline/);
  assert.equal(old.prices.at(-1).close, 102);
  assert.equal(old.dividends[0].amount, 2);
});

test("a thinly traded ticker can use a close before the initial two-year buffer", async () => {
  const full = batch("2026-12-04", [price("2026-12-04", 150)]);
  full.meta.firstDay = "2014-01-02";
  const requested = [];
  const history = await refreshHistory("THIN", null, ms("2026-12-04T22:00Z"), async (_, from, to) => {
    requested.push([from, to]);
    return requested.length === 1 ? full : { ...full, prices: [price("2024-08-01", 100)] };
  });
  assert.deepEqual(requested[1], ["2014-01-02", "2024-11-19"]);
  assert.equal(measure(history, "2026-12-04")["2y"], 50);
});
