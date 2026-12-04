import test from "node:test";
import assert from "node:assert/strict";
import { createDocument, readDocument, synchronize } from "../js/sync.js";
import { editTicker, emptyWatchlist, importTickers, mergeWatchlists, parseWatchlist, updateHistory } from "../js/watchlist-file.js";

const add = (doc, symbol, writer = "desktop") => editTicker(doc, symbol, true, writer);
const active = doc => doc.tickers.filter(i => i.present).map(i => i.symbol);
function history(symbol, close = 25, checkedAt = 100) {
  return { symbol, meta: { name: symbol, zone: "America/New_York", currency: "USD" },
    from: "2024-12-01", through: "2026-12-01", prices: [{ day: "2026-12-01", close }],
    splits: [], dividends: [], checkedAt, nextCheck: 200 };
}

test("watchlist JSON round trips complete price records and rejects incompatible files", () => {
  const doc = updateHistory(add(emptyWatchlist(), "005930.KS"), history("005930.KS"));
  doc.tickers[0].history.dividends.push({ id: "payment", day: "2026-11-30", amount: null, currency: "USD" });
  assert.deepEqual(parseWatchlist(JSON.stringify(doc)), doc);
  assert.throws(() => parseWatchlist("{"), /invalid JSON/);
  for (const invalid of [{ ...doc, version: 2 }, { ...doc, tickers: [...doc.tickers, ...doc.tickers] },
    { ...doc, tickers: [{ ...doc.tickers[0], present: false }] }]) {
    assert.throws(() => parseWatchlist(JSON.stringify(invalid)));
  }
  doc.tickers[0].history.meta.zone = "invalid timezone";
  assert.throws(() => parseWatchlist(JSON.stringify(doc)), /market record/);
});

test("removals survive stale price refreshes and explicit re-additions take effect", () => {
  const first = add(emptyWatchlist(), "SPY");
  const prices = updateHistory(first, history("SPY"));
  const removed = editTicker(first, "SPY", false, "phone");
  assert.deepEqual(mergeWatchlists(prices, removed), removed);
  assert.deepEqual(mergeWatchlists(removed, prices), removed);
  assert.equal(updateHistory(removed, history("SPY")), removed);
  assert.deepEqual(active(mergeWatchlists(add(removed, "SPY"), removed)), ["SPY"]);
});

test("history snapshots merge as a unit and concurrent edits converge in either order", () => {
  const first = add(emptyWatchlist(), "SPY");
  const a = add(updateHistory(first, history("SPY", 100)), "AMD");
  const splitAdjusted = { ...history("SPY", 50, 101), splits: [{ day: "2026-12-01", ratio: "2:1" }] };
  const b = add(updateHistory(first, splitAdjusted), "AAPL", "phone");
  const merged = mergeWatchlists(a, b);
  assert.deepEqual(merged, mergeWatchlists(b, a));
  assert.deepEqual(merged, mergeWatchlists(merged, merged));
  assert.deepEqual(merged.tickers.find(i => i.symbol === "SPY").history, splitAdjusted);
  assert.deepEqual(active(merged), ["AAPL", "AMD", "SPY"]);
});

test("legacy import preserves existing entries and the freshest available history", () => {
  const first = updateHistory(add(emptyWatchlist(), "SPY"), history("SPY", 30, 110));
  const doc = importTickers(first, [{ symbol: "SPY", history: history("SPY") }, { symbol: "AMD" }], "local");
  assert.deepEqual(active(doc), ["AMD", "SPY"]);
  assert.deepEqual(doc.tickers[1], first.tickers[0]);
});

test("adding a listing exchange to an older file preserves its price history in either merge order", () => {
  const old = history("IBM");
  const doc = updateHistory(add(emptyWatchlist(), "IBM"), old);
  const enriched = { ...old, meta: { ...old.meta, exchange: "NYQ" } };
  const saved = updateHistory(doc, enriched);
  assert.deepEqual(parseWatchlist(JSON.stringify(saved)).tickers[0].history, enriched);
  assert.deepEqual(mergeWatchlists(doc, saved), saved);
  assert.deepEqual(mergeWatchlists(saved, doc), saved);
});

function disk(doc = emptyWatchlist()) {
  return {
    text: JSON.stringify(doc), writes: 0, closes: 0, aborts: 0, permission: "granted",
    async queryPermission() { return this.permission; },
    async getFile() { return new Blob([this.text]); },
    async createWritable(options) {
      assert.equal(options.mode, "exclusive");
      this.writes++;
      let staged;
      return {
        write: async value => { staged = value; await this.onWrite?.(); },
        close: async () => {
          if (this.full) throw new DOMException("The disk is full.", "QuotaExceededError");
          this.text = staged;
          this.closes++;
          await this.onClose?.();
        },
        abort: async () => { this.aborts++; }
      };
    }
  };
}

function device(document, dirty = false) {
  return { record: { document, dirty },
    async changeFile(key, change) { assert.equal(key, "file"); this.record = change(this.record); return this.record; }
  };
}

test("create initializes an empty file and preserves contents that appear before commit", async () => {
  const handle = disk();
  handle.text = "";
  assert.deepEqual(await createDocument(handle), emptyWatchlist());
  assert.equal(handle.closes, 1);
  handle.text = "someone else’s data";
  await assert.rejects(createDocument(handle), /contains data/);
  assert.equal(handle.text, "someone else’s data");
  assert.equal(handle.aborts, 1);
});

test("opening an up-to-date file never rewrites it", async () => {
  const base = add(emptyWatchlist(), "SPY");
  const handle = disk(base), store = device(base);
  await synchronize("file", handle, store);
  assert.equal(handle.writes, 0);
  assert.deepEqual(await readDocument(handle), base);
});

test("external additions and removals merge with pending edits and cached prices", async () => {
  const base = add(emptyWatchlist(), "SPY");
  const handle = disk(add(editTicker(base, "SPY", false, "other"), "AMD"));
  const store = device(add(updateHistory(base, history("SPY")), "QQQ"), true);
  await synchronize("file", handle, store);
  assert.deepEqual(active(await readDocument(handle)), ["AMD", "QQQ"]);
  assert.equal(store.record.dirty, false);
});

test("an external edit while a write is staged is reread before retrying", async () => {
  const base = emptyWatchlist(), store = device(add(base, "AAA"), true), handle = disk(base);
  handle.onWrite = () => {
    if (handle.writes === 1) handle.text = JSON.stringify(add(base, "BBB", "other"));
  };
  await synchronize("file", handle, store);
  assert.deepEqual(active(await readDocument(handle)), ["AAA", "BBB"]);
  assert.deepEqual([handle.aborts, handle.closes], [1, 1]);
});

test("edits made during close and an immediately replaced file are reconciled", async () => {
  const base = emptyWatchlist(), store = device(add(base, "AAA"), true), handle = disk(base);
  handle.onClose = () => {
    if (handle.closes === 1) {
      store.record = { document: add(store.record.document, "BBB"), dirty: true };
      handle.text = JSON.stringify(add(base, "CCC", "other"));
    }
  };
  await synchronize("file", handle, store);
  assert.deepEqual(active(await readDocument(handle)), ["AAA", "BBB", "CCC"]);
  assert.equal(store.record.dirty, false);
});

test("invalid data before or during a save stays intact and the edit stays pending", async () => {
  for (const afterWrite of [false, true]) {
    const handle = disk(), store = device(add(emptyWatchlist(), "SPY"), true);
    if (afterWrite) handle.onWrite = () => { handle.text = "unrelated"; };
    else handle.text = "unrelated";
    await assert.rejects(synchronize("file", handle, store), /invalid JSON/);
    assert.equal(handle.text, "unrelated");
    assert.equal(handle.closes, 0);
    assert.equal(store.record.dirty, true);
  }
});

test("revoked permission and interrupted close retain pending edits until retry", async () => {
  const handle = disk(), store = device(add(emptyWatchlist(), "SPY"), true);
  handle.permission = "prompt";
  await assert.rejects(synchronize("file", handle, store), { name: "NotAllowedError" });
  assert.equal(handle.writes, 0);
  handle.permission = "granted"; handle.full = true;
  await assert.rejects(synchronize("file", handle, store), { name: "QuotaExceededError" });
  assert.equal(store.record.dirty, true);
  assert.deepEqual(await readDocument(handle), emptyWatchlist());
  handle.full = false;
  await synchronize("file", handle, store);
  assert.equal(store.record.dirty, false);
  assert.deepEqual(active(await readDocument(handle)), ["SPY"]);
});
