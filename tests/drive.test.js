import test from "node:test";
import assert from "node:assert/strict";
import { configFrom, DriveSession } from "../js/google-drive.js";
import { fileKey, incorporate, readSnapshot, synchronize } from "../js/sync.js";
import { editTicker, emptyWatchlist, importTickers, mergeWatchlists, parseWatchlist, updateHistory } from "../js/watchlist-file.js";

const key = fileKey("account-a", "file-1");
const add = (doc, symbol, writer = "desktop") => editTicker(doc, symbol, true, writer);
const active = doc => doc.tickers.filter(i => i.present).map(i => i.symbol);
function history(symbol, close = 25, checkedAt = 100) {
  return { symbol, meta: { name: symbol, zone: "America/New_York", currency: "USD" },
    from: "2024-12-01", through: "2026-12-01", prices: [{ day: "2026-12-01", close }],
    splits: [], dividends: [], checkedAt, nextCheck: 200 };
}

function remote(document = emptyWatchlist()) {
  return { account: "account-a", document, version: 1, name: "watchlist.json", uploads: 0, downloads: 0,
    async metadata() { return { name: this.name, version: String(this.version) }; },
    async download() { this.downloads++; return parseWatchlist(JSON.stringify(this.document)); },
    async upload(_, contents) {
      this.uploads++; this.document = structuredClone(contents); this.version++;
      return this.metadata();
    }
  };
}

function device(document, dirty = false) {
  return { file: { key, fileId: "file-1", account: "account-a", version: "1", document, dirty },
    async getFile() { return structuredClone(this.file); },
    async changeFile(_, change) { this.file = change(await this.getFile()); return this.getFile(); }
  };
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

test("a stable current file needs no transfer of its JSON, and a rename is followed by ID", async () => {
  const drive = remote(), store = device(drive.document);
  await synchronize(key, drive, store);
  assert.deepEqual([drive.downloads, drive.uploads], [0, 0]);
  drive.name = "renamed.json"; drive.version++;
  await synchronize(key, drive, store);
  assert.equal(store.file.name, drive.name);
  assert.equal(store.file.fileId, "file-1");
  assert.equal(drive.uploads, 0);
});

test("two browsers merge offline edits, including a stale browser after removing a ticker", async () => {
  const first = add(emptyWatchlist(), "SPY");
  const a = device(editTicker(first, "SPY", false, "desktop"), true);
  const b = device(add(updateHistory(first, history("SPY")), "AMD", "phone"), true);
  const drive = remote(first);
  await synchronize(key, drive, a);
  await synchronize(key, drive, b);
  await synchronize(key, drive, a);
  assert.deepEqual(active(drive.document), ["AMD"]);
  assert.deepEqual(a.file.document, b.file.document);
  assert.equal(a.file.dirty, false);
});

test("edits made during an upload and intervening remote revisions are retried", async () => {
  const base = emptyWatchlist(), store = device(add(base, "AAA"), true), drive = remote(base);
  const upload = drive.upload.bind(drive);
  drive.upload = async (file, doc) => {
    const receipt = await upload(file, doc);
    if (drive.uploads === 1) {
      store.file.document = add(store.file.document, "BBB");
      drive.document = add(base, "CCC", "phone");
      drive.version++;
    }
    return receipt;
  };
  await synchronize(key, drive, store);
  assert.deepEqual(active(drive.document), ["AAA", "BBB", "CCC"]);
  assert.equal(store.file.dirty, false);
});

test("a later device sync repairs an upload overwritten after its acknowledgement", async () => {
  const base = emptyWatchlist(), store = device(add(base, "AAA"), true), drive = remote(base);
  await synchronize(key, drive, store);
  drive.document = add(base, "BBB", "phone"); drive.version++;
  await synchronize(key, drive, store);
  assert.deepEqual(active(drive.document), ["AAA", "BBB"]);
});

test("bad remote JSON or an account mismatch preserves pending work and remote contents", async () => {
  const drive = remote(), store = device(add(emptyWatchlist(), "SPY"), true);
  drive.version++; drive.document = { example: true };
  await assert.rejects(synchronize(key, drive, store), /supported Watchlist/);
  assert.equal(store.file.dirty, true);
  assert.equal(drive.uploads, 0);
  drive.account = "different";
  await assert.rejects(synchronize(key, drive, store), /Google account/);
});

test("reads retry when the downloaded file and the metadata describe different versions", async () => {
  const drive = remote();
  const download = drive.download.bind(drive);
  drive.download = async () => {
    const old = await download();
    if (drive.downloads === 1) { drive.version++; drive.document = add(emptyWatchlist(), "NEW"); }
    return old;
  };
  const s = await readSnapshot(drive, {});
  assert.deepEqual(active(s.document), ["NEW"]);
  assert.equal(s.meta.version, "2");
  assert.equal(incorporate(null, s).dirty, false);
});

test("Google configuration extracts the project number from a web client ID", () => {
  assert.equal(configFrom({}), null);
  assert.equal(configFrom({ clientId: "bad", pickerApiKey: "key" }), null);
  assert.equal(configFrom({ clientId: "123-abc.apps.googleusercontent.com", pickerApiKey: "key" }).projectNumber, "123");
});

test("Drive transport targets Google and uses a resumable upload for a large file", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options });
    if (url.includes("uploadType=resumable")) return new Response("", { headers: { Location: "https://www.googleapis.com/upload/session" } });
    return Response.json({ version: "2" });
  });
  const drive = new DriveSession("test-token", Date.now() + 60_000);
  await drive.upload({ fileId: "abc", resourceKey: "link" }, emptyWatchlist());
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].headers.get("X-Goog-Drive-Resource-Keys"), "abc/link");
  await drive.upload({ fileId: "abc" }, { text: "x".repeat(5_000_000) });
  assert.deepEqual(calls.slice(1).map(r => r.method), ["PATCH", "PUT"]);
  await assert.rejects(drive.request("https://example.org/session"), /Unexpected Drive upload/);
  assert.equal(calls.length, 3);
});

test("expired credentials and read-only files cannot upload a cached watchlist", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ capabilities: { canEdit: false } }));
  const drive = new DriveSession("test", Date.now() + 60_000);
  await assert.rejects(drive.metadata({ fileId: "f" }), /read-only/);
  drive.expiresAt = 0;
  await assert.rejects(drive.upload({ fileId: "f" }, emptyWatchlist()), /Reconnect/);
  assert.equal(fetch.mock.callCount(), 1);
});
