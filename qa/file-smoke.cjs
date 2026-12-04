// Run with Playwright installed. --native exercises the desktop file dialogs.
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { readFile, mkdtemp, unlink, rmdir } = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { chromium } = require("playwright");

const base = path.resolve(__dirname, "..");
const errors = [];
const now = Date.parse("2026-12-04T16:00:00Z");
const savedHistory = { symbol: "SPY", checkedAt: now - 1000, nextCheck: now + 3600000,
  from: "2024-11-20", through: "2026-12-03", meta: { name: "Cached SPY", zone: "America/New_York",
    currency: "USD", firstDay: "1993-01-29" }, prices: [{ day: "2026-12-02", close: 100 },
    { day: "2026-12-03", close: 110 }], dividends: [], splits: [] };

async function serve(req, res) {
  const route = new URL(req.url, "http://localhost").pathname;
  if (!route.startsWith("/watchlist/")) { res.writeHead(404).end(); return; }
  const name = route.slice("/watchlist/".length) || "index.html";
  if (!/^(?:index\.html|privacy\.html|styles\.css|sw\.js|js\/[\w-]+\.js)$/.test(name)) {
    res.writeHead(404).end(); return;
  }
  const contentType = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json" };
  try {
    const content = await readFile(path.join(base, name));
    res.writeHead(200, { "Content-Type": contentType[path.extname(name)] }).end(content);
  } catch { res.writeHead(404).end(); }
}

function pickerFixture() {
  if (!globalThis.FileSystemHandle) return;
  const proto = FileSystemHandle.prototype;
  const query = proto.queryPermission, request = proto.requestPermission;
  proto.queryPermission = function(options) {
    return sessionStorage.testPermission ? Promise.resolve(sessionStorage.testPermission) : query.call(this, options);
  };
  proto.requestPermission = function(options) {
    if (sessionStorage.testPermission) {
      delete sessionStorage.testPermission;
      return Promise.resolve("granted");
    }
    return request.call(this, options);
  };
  window.testHandle = async (folder = "alpha", create = false) => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(folder, { create: true });
    return dir.getFileHandle("watchlist.json", { create });
  };
  async function pick(create) {
    if (!navigator.userActivation.isActive) throw new Error("Picker requires a user gesture.");
    if (window.testCancel) { window.testCancel = false; throw new DOMException("Canceled", "AbortError"); }
    return window.testHandle(window.testFolder, create);
  }
  window.showOpenFilePicker = async () => [await pick(false)];
  window.showSaveFilePicker = async () => pick(true);
}

async function newDevice(browser, fixture = true) {
  const ctx = await browser.newContext();
  if (fixture) await ctx.addInitScript(pickerFixture);
  const quotes = [];
  const exchangeLookups = [];
  const expenseLookups = [];
  const expenseRatios = new Map([["SPY", "0.09%"], ["QQQ", "0.18%"]]);
  await ctx.route("https://proxy.cors.dev/**", r => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith("/finance/search")) {
      const symbol = url.searchParams.get("q");
      exchangeLookups.push(symbol);
      return r.fulfill({ json: { quotes: [{ symbol: symbol + ".F", exchange: "FRA" }, { symbol, exchange: "PCX" }] } });
    }
    if (url.pathname.startsWith("/https://finance.yahoo.com/quote/")) {
      const symbol = url.pathname.split("/").at(-2);
      expenseLookups.push(symbol);
      return r.fulfill({ contentType: "text/html", body: `<li><span title="Expense Ratio (net)">
        <span>Expense Ratio (net)</span></span> <span class="value">${expenseRatios.get(symbol) ?? "--"}</span></li>` });
    }
    const s = url.pathname.split("/").at(-1);
    quotes.push(s);
    return r.fulfill({ json: { chart: { result: [{ meta: { symbol: s, longName: s + " market",
      exchangeName: s === "SPY" ? "PCX" : "NMS", instrumentType: expenseRatios.has(s) ? "ETF" : "EQUITY",
      exchangeTimezoneName: "America/New_York", currency: "USD", firstTradeDate: Date.parse("2026-12-02T15:00Z") / 1000,
      currentTradingPeriod: { regular: { start: now / 1000 - 3000, end: now / 1000 + 18000 } } },
      timestamp: [Date.parse("2026-12-03T14:30Z") / 1000], indicators: { quote: [{ close: [120] }] } }] } } });
  });
  ctx.on("page", p => {
    p.setDefaultTimeout(8000);
    p.on("pageerror", e => errors.push(e.message));
  });
  return { ctx, quotes, exchangeLookups, expenseLookups, expenseRatios };
}

async function visit(ctx, url) {
  const p = await ctx.newPage();
  await p.clock.setFixedTime(now);
  await p.goto(url);
  return p;
}

const readDisk = (p, folder = "alpha") => p.evaluate(async f =>
  (await (await window.testHandle(f)).getFile()).text(), folder);
const diskDoc = async (p, folder) => JSON.parse(await readDisk(p, folder));
const members = doc => doc.tickers.filter(i => i.present).map(i => i.symbol);
const writeDisk = (p, folder, text) => p.evaluate(async ([f, content]) => {
  const w = await (await window.testHandle(f, true)).createWritable();
  await w.write(content);
  await w.close();
}, [folder, text]);

async function selectFile(p, folder, button) {
  await p.evaluate(f => { window.testFolder = f; }, folder);
  await p.locator(button).click();
}
async function add(p, symbol) {
  await p.locator("#ticker-input").fill(symbol);
  await p.locator("#ticker-input").press("Enter");
  await p.locator("tbody").getByText(symbol, { exact: true }).waitFor();
}
async function until(check, description) {
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + description);
}

async function seedLegacy(p) {
  await p.evaluate(async history => {
    const open = (name, upgrade) => new Promise((res, rej) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => upgrade(r.result);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const put = (db, store, value) => new Promise((res, rej) => {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(value);
      tx.oncomplete = () => { db.close(); res(); };
      tx.onabort = () => rej(tx.error);
    });
    localStorage.setItem("jinshil.watchlist.v1.ticker.DIA", "1");
    const old = await open("jinshil.watchlist.history", db => db.createObjectStore("tickers", { keyPath: "symbol" }));
    await put(old, "tickers", { ...history, symbol: "DIA", meta: { ...history.meta, name: "Cached DIA" } });
    const drive = await open("jinshil.watchlist.drive", db => {
      db.createObjectStore("files", { keyPath: "key" }); db.createObjectStore("settings");
    });
    await put(drive, "files", { key: "old-file", email: "owner@example.test", name: "portfolio.json", dirty: true,
      document: { format: "jinshil.watchlist", version: 1, tickers: [
        { symbol: "SPY", revision: 1, writer: "old", present: true, history },
        { symbol: "OLD", revision: 2, writer: "old", present: false }
      ] } });
  }, savedHistory);
}
async function smoke(browser, url) {
  const { ctx, quotes, exchangeLookups, expenseLookups, expenseRatios } = await newDevice(browser);
  const p = await visit(ctx, url);
  await p.locator("#file-chooser").waitFor();
  assert.equal(await p.locator("#performance").isVisible(), false);
  await p.evaluate(() => { window.testCancel = true; });
  await p.locator("#open-file").click();
  await writeDisk(p, "unrelated", "This is not a watchlist.");
  await selectFile(p, "unrelated", "#open-file");
  await p.locator("#file-notice").getByText(/invalid JSON/).waitFor();
  assert.equal(await readDisk(p, "unrelated"), "This is not a watchlist.");
  assert.deepEqual(quotes, []);
  await seedLegacy(p);
  await p.reload();
  await selectFile(p, "alpha", "#create-file");
  await p.locator("#empty-state").waitFor();
  assert.deepEqual(members(await diskDoc(p)), []);
  await p.locator("#legacy-source").selectOption("old-file");
  await p.locator("#import-legacy").click();
  await p.getByText("Cached SPY").waitFor();
  await p.locator("#legacy-source").selectOption("browser");
  await p.locator("#import-legacy").click();
  await p.getByText("Cached DIA").waitFor();
  await until(async () => (await diskDoc(p)).tickers.filter(i => i.present && i.history?.meta.exchange === "PCX").length === 2,
    "listing exchanges saved to the imported file");
  assert.deepEqual(members(await diskDoc(p)), ["DIA", "SPY"]);
  assert.equal(await p.locator("#legacy-import").isVisible(), false);
  assert.deepEqual(quotes, []);
  assert.deepEqual([...exchangeLookups].sort(), ["DIA", "SPY"]);
  assert.equal(await p.getByRole("link", { name: "SPY", exact: true }).getAttribute("href"),
    "https://www.google.com/finance/quote/SPY:NYSEARCA");
  const tickerRow = symbol => p.getByRole("row").filter({ has: p.getByRole("link", { name: symbol, exact: true }) });
  await tickerRow("SPY").getByRole("cell", { name: "0.09%", exact: true }).waitFor();
  expenseRatios.set("SPY", "0.10%");
  await p.reload();
  await tickerRow("SPY").getByRole("cell", { name: "0.10%", exact: true }).waitFor();
  assert.deepEqual(expenseLookups.filter(s => s === "SPY"), ["SPY", "SPY"]);
  assert.deepEqual(quotes, []);
  assert.doesNotMatch(await readDisk(p), /expenseRatio/);
  const cached = await p.evaluate(async () => {
    const { getFile, setting } = await import("./js/storage.js");
    return JSON.stringify(await getFile(await setting("selected")));
  });
  assert.doesNotMatch(cached, /expenseRatio/);
  console.log("PASS ETF expense ratios refetch with fresh prices and stay out of storage");
  console.log("PASS first-use gate, cancel, validation, create and both one-time migrations");

  const second = await newDevice(browser);
  const other = await visit(second.ctx, url);
  await writeDisk(other, "copy", await readDisk(p));
  await selectFile(other, "copy", "#open-file");
  await other.getByText("Cached SPY").waitFor();
  assert.deepEqual(second.quotes, []);
  assert.deepEqual(second.exchangeLookups, []);
  await second.ctx.close();

  const tab = await visit(ctx, url);
  await tab.getByText("Cached SPY").waitFor();
  await Promise.all([add(p, "AMD"), add(tab, "QQQ")]);
  await until(async () => {
    const doc = await diskDoc(p);
    return ["AMD", "QQQ"].every(s => doc.tickers.find(t => t.symbol === s)?.history);
  }, "both tabs’ edits and quotes on disk");
  await tickerRow("QQQ").getByRole("cell", { name: "0.18%", exact: true }).waitFor();
  assert(!expenseLookups.includes("AMD"));
  for (const symbol of ["AMD", "DIA"]) {
    assert.equal(await tickerRow(symbol).getByRole("cell").last().textContent(), "N/A");
  }
  await p.getByRole("button", { name: "Sort Expense ratio ascending" }).click();
  assert.deepEqual((await p.locator("#rows .symbol").allTextContents()).slice(0, 2), ["SPY", "QQQ"]);
  await tab.close();
  const amdQuote = "https://www.google.com/finance/quote/AMD:NASDAQ";
  const amd = p.getByRole("link", { name: "AMD", exact: true });
  assert.equal(await amd.getAttribute("href"), amdQuote);
  await ctx.route(amdQuote, r => r.fulfill({ contentType: "text/html", body: "<title>AMD</title>" }));
  const opened = p.waitForEvent("popup");
  await amd.focus();
  await amd.press("Enter");
  const quoteTab = await opened;
  await quoteTab.waitForURL(amdQuote);
  assert.equal(await quoteTab.evaluate(() => window.opener), null);
  await quoteTab.close();
  console.log("PASS Google Finance links for imported and newly fetched tickers, including keyboard activation");
  const external = await diskDoc(p);
  const spy = external.tickers.find(t => t.symbol === "SPY");
  spy.revision++; spy.present = false; delete spy.history;
  await writeDisk(p, "alpha", JSON.stringify(external));
  await p.locator("#file-action").click();
  await p.getByText("Cached SPY").waitFor({ state: "hidden" });
  console.log("PASS fresh history without Yahoo chart requests, remembered handle, two tabs and external edits");

  await p.waitForFunction(() => navigator.serviceWorker.controller);
  await ctx.setOffline(true);
  await ctx.route("https://proxy.cors.dev/https://finance.yahoo.com/**", r => r.abort("internetdisconnected"));
  await p.evaluate(() => { sessionStorage.testPermission = "prompt"; });
  await p.reload();
  await p.getByRole("button", { name: "Reconnect to file" }).waitFor();
  assert.equal(await p.getByRole("link", { name: "AMD", exact: true }).getAttribute("href"), amdQuote);
  assert.equal(await tickerRow("QQQ").getByRole("cell").last().textContent(), "N/A");
  await add(p, "OFF");
  assert(!members(await diskDoc(p)).includes("OFF"));
  await p.reload();
  await p.getByText("OFF", { exact: true }).waitFor();
  await p.getByRole("button", { name: "Reconnect to file" }).click();
  await until(async () => members(await diskDoc(p)).includes("OFF"), "offline file save after reconnect");
  await p.locator("#change-file").click();
  await p.evaluate(() => { window.testCancel = true; });
  await p.locator("#open-file").click();
  await p.locator("#cancel-choice").click();
  await p.getByText("OFF", { exact: true }).waitFor();
  await p.locator("#change-file").click();
  await selectFile(p, "beta", "#create-file");
  await p.locator("#empty-state").waitFor();
  await add(p, "BETA");
  await until(async () => members(await diskDoc(p, "beta")).includes("BETA"), "second file save");
  assert(!members(await diskDoc(p)).includes("BETA"));

  const moved = await readDisk(p, "beta");
  await writeDisk(p, "moved", moved);
  await p.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("beta");
    await dir.removeEntry("watchlist.json");
  });
  await add(p, "PENDING");
  await p.getByRole("button", { name: "Locate file" }).waitFor();
  await selectFile(p, "moved", "#file-action");
  await until(async () => members(await diskDoc(p, "moved")).includes("PENDING"), "moved file with pending edit");
  await writeDisk(p, "moved", "invalid data");
  await add(p, "RECOVER");
  await p.locator("#file-notice").getByText(/invalid JSON/).waitFor();
  assert.equal(await readDisk(p, "moved"), "invalid data");
  await selectFile(p, "recovered", "#save-copy");
  await p.locator("#save-copy").waitFor({ state: "hidden" });
  await until(async () => members(await diskDoc(p, "recovered")).includes("RECOVER"), "recovered copy");
  assert.equal(await readDisk(p, "moved"), "invalid data");
  console.log("PASS offline reload, permission renewal, same-name isolation, moved file and recovery copy");
  await ctx.close();

  const unsupported = await browser.newContext();
  await unsupported.addInitScript(() => { window.showSaveFilePicker = undefined; });
  const u = await visit(unsupported, url);
  await u.locator("#unsupported").waitFor();
  assert.equal(await u.locator("#add-form").isVisible(), false);
  assert.equal(await u.locator("#file-chooser").isVisible(), false);
  await unsupported.close();
  console.log("PASS guidance on unsupported browsers");
}

// Opt in only on a disposable Linux Xvfb display with a window manager.
// The ordinary --native run leaves both dialogs to the person running the test.
async function virtualDesktopPicker(p, selector, file) {
  if (process.env.WATCHLIST_TEST_XVFB !== "1") return;
  assert.equal(process.platform, "linux");
  assert.match(process.env.DISPLAY || "", /^:\d+/);
  const run = promisify(execFile);
  const xdo = async (...args) => (await run("xdotool", args)).stdout.trim();
  const browserWindow = await xdo("getactivewindow");
  await p.locator(selector).click();
  let dialog;
  await until(async () => {
    dialog = await xdo("getactivewindow");
    const title = await xdo("getwindowname", dialog);
    return dialog !== browserWindow && /save|open|select a file|this site can see/i.test(title);
  }, "native file dialog");
  console.log("Native dialog: " + await xdo("getwindowname", dialog));
  await xdo("key", "--clearmodifiers", "ctrl+l");
  await xdo("key", "--clearmodifiers", "ctrl+a");
  await xdo("type", "--clearmodifiers", "--delay", "2", file);
  await xdo("key", "--clearmodifiers", "Return");
}

async function nativeSmoke(browser, url) {
  const dir = await mkdtemp(path.join(tmpdir(), "watchlist-picker-"));
  const file = path.join(dir, "native-watchlist.json");
  const { ctx, quotes } = await newDevice(browser, false);
  const p = await visit(ctx, url);
  await p.evaluate(() => { document.title = "Watchlist native dialog test"; });
  try {
    console.log("Testing at " + url + "\nClick Create watchlist and save this temporary file:\n" + file);
    await virtualDesktopPicker(p, "#create-file", file);
    await p.getByText("native-watchlist.json", { exact: true }).waitFor({ timeout: 480_000 });
    await add(p, "SPY");
    await until(async () => JSON.parse(await readFile(file, "utf8")).tickers[0]?.history, "native file and prices");
    const count = quotes.length;
    await p.reload();
    await p.getByText("SPY market").waitFor();
    assert.equal(quotes.length, count);
    await p.evaluate(() => { document.title = "Watchlist native dialog test"; });
    console.log("Click Open watchlist and choose the same temporary file:\n" + file);
    await p.locator("#change-file").click();
    await virtualDesktopPicker(p, "#open-file", file);
    await p.locator("#file-chooser").waitFor({ state: "hidden", timeout: 480_000 });
    await p.getByText("SPY market").waitFor();
    assert.equal(quotes.length, count);
    assert.deepEqual(members(JSON.parse(await readFile(file, "utf8"))), ["SPY"]);
    console.log("PASS native Save, autosave, reload and native Open with saved market history");
  } finally {
    await ctx.close();
    await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(dir);
  }
}

(async () => {
  const native = process.argv.includes("--native");
  const server = http.createServer(serve);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: !native, args: ["--enable-logging=stderr"],
      executablePath: process.env.WATCHLIST_TEST_CHROMIUM });
    const url = "http://127.0.0.1:" + server.address().port + "/watchlist/";
    if (native) await nativeSmoke(browser, url);
    else await smoke(browser, url);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
