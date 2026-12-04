// Run with Playwright installed. The Google account, Picker, Drive, and Yahoo responses are fixtures.
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { readFile } = require("node:fs/promises");
const { chromium } = require("playwright");

const base = path.resolve(__dirname, "..");
const files = new Map();
let allocated = 0;
const errors = [];
const now = Date.parse("2026-12-04T16:00:00Z");
const testConfig = { clientId: "123-example.apps.googleusercontent.com", pickerApiKey: "test-picker-key" };
const savedHistory = { symbol: "SPY", checkedAt: now - 1000, nextCheck: now + 3600000,
  from: "2024-11-20", through: "2026-12-03", meta: { name: "Cached SPY", zone: "America/New_York",
    currency: "USD", firstDay: "1993-01-29" }, prices: [{ day: "2026-12-02", close: 100 },
    { day: "2026-12-03", close: 110 }], dividends: [], splits: [] };

async function serve(req, res) {
  const route = new URL(req.url, "http://localhost").pathname;
  if (!route.startsWith("/watchlist/")) { res.writeHead(404).end(); return; }
  const name = route.slice("/watchlist/".length) || "index.html";
  if (!/^(?:index\.html|privacy\.html|styles\.css|sw\.js|google-config\.json|js\/[\w-]+\.js)$/.test(name)) {
    res.writeHead(404).end(); return;
  }
  const contentType = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json" };
  try { res.writeHead(200, { "Content-Type": contentType[path.extname(name)] }).end(await readFile(path.join(base, name))); }
  catch { res.end(); }
}

function googleIdentity() {
  window.google = { accounts: { oauth2: {
    hasGrantedAllScopes: () => true,
    initTokenClient: options => ({ requestAccessToken: () => options.callback({
      access_token: "fixture-" + (window.testAccount || "owner"), expires_in: 3600
    }) })
  } } };
}

function googlePicker() {
  window.gapi = { load: (_, options) => {
    class DocsView {
      setIncludeFolders() { return this; }
      setSelectFolderEnabled(enabled) { this.folders = enabled; return this; }
      setMimeTypes() { return this; }
    }
    class PickerBuilder {
      addView(view) { this.view = view; return this; }
      setAppId() { return this; }
      setDeveloperKey() { return this; }
      setOAuthToken() { return this; }
      setOrigin() { return this; }
      setTitle() { return this; }
      setCallback(fn) { this.callback = fn; return this; }
      build() { return { setVisible: () => this.callback({ action: "picked",
        docs: [{ id: this.view.folders ? "folder" : (window.testFile || "id-1") }] }) }; }
    }
    window.google.picker = { DocsView, PickerBuilder, ViewId: { DOCS: "docs" }, Action: { PICKED: "picked", CANCEL: "cancel" } };
    options.callback();
  } };
}

async function fakeDrive(route) {
  const req = route.request(), url = new URL(req.url());
  const who = req.headers().authorization?.replace("Bearer fixture-", "");
  const reply = (json, status = 200) => route.fulfill({ status, json });
  if (!who) return reply({}, 401);
  if (url.pathname.endsWith("/about")) return reply({ user: { permissionId: who, emailAddress: who + "@example.test" } });
  if (url.pathname.endsWith("/generateIds")) return reply({ ids: ["id-" + ++allocated] });
  if (req.method() === "POST") {
    const boundary = req.headers()["content-type"].split("boundary=")[1];
    const [meta, document] = req.postData().split("--" + boundary).slice(1, -1)
      .map(part => JSON.parse(part.split("\r\n\r\n")[1].trim()));
    files.set(meta.id, { ...meta, document, owner: who, version: 1 });
    return reply({ id: meta.id });
  }
  const file = files.get(url.pathname.split("/").at(-1));
  if (!file || who !== file.owner) return reply({}, 404);
  if (req.method() === "PATCH") { file.document = req.postDataJSON(); file.version++; }
  if (url.searchParams.get("alt") === "media") return reply(file.document);
  return reply({ id: file.id, name: file.name, version: String(file.version), mimeType: "application/json",
    capabilities: { canEdit: true } });
}

async function newDevice(browser, url) {
  const ctx = await browser.newContext();
  const quotes = [];
  await ctx.route("https://accounts.google.com/gsi/client", r => r.fulfill({ contentType: "text/javascript", body: "(" + googleIdentity + ")()" }));
  await ctx.route("https://apis.google.com/js/api.js", r => r.fulfill({ contentType: "text/javascript", body: "(" + googlePicker + ")()" }));
  await ctx.route("https://www.googleapis.com/**", fakeDrive);
  await ctx.route("https://proxy.cors.dev/**", r => {
    const s = new URL(r.request().url()).pathname.split("/").at(-1);
    quotes.push(s);
    return r.fulfill({ json: { chart: { result: [{ meta: { symbol: s, longName: s + " market",
      exchangeTimezoneName: "America/New_York", currency: "USD", firstTradeDate: Date.parse("2026-12-02T15:00Z") / 1000,
      currentTradingPeriod: { regular: { start: now / 1000 - 3000, end: now / 1000 + 18000 } } },
      timestamp: [Date.parse("2026-12-03T14:30Z") / 1000], indicators: { quote: [{ close: [120] }] } }] } } });
  });
  const p = await ctx.newPage();
  p.setDefaultTimeout(7000);
  p.on("pageerror", e => errors.push(e.message));
  await p.clock.setFixedTime(now);
  await p.goto(url);
  await p.locator("#file-chooser").waitFor();
  return { p, ctx, quotes };
}

async function configure(p) {
  await p.locator("#client-id").fill(testConfig.clientId);
  await p.locator("#picker-key").fill(testConfig.pickerApiKey);
  await p.locator("#config-form button").click();
  await p.waitForFunction(() => window.google?.picker?.Action);
}

async function seedLegacy(p) {
  await p.evaluate(h => new Promise((resolve, reject) => {
    localStorage.setItem("jinshil.watchlist.v1.ticker.SPY", "1");
    const req = indexedDB.open("jinshil.watchlist.history", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("tickers", { keyPath: "symbol" });
    req.onsuccess = () => {
      const tx = req.result.transaction("tickers", "readwrite");
      tx.objectStore("tickers").put(h);
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), savedHistory);
  await p.reload(); await p.locator("#file-chooser").waitFor();
}

async function add(p, s) {
  await p.locator("#ticker-input").fill(s);
  await p.locator("#ticker-input").press("Enter");
  await p.locator("tbody").getByText(s, { exact: true }).waitFor();
}
async function waitFor(check) {
  for (let i = 0; i < 140; i++) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("The expected Drive update did not arrive.");
}

async function smoke(browser, url) {
  const a = await newDevice(browser, url);
  assert.equal(await a.p.locator("#performance").isVisible(), false);
  await seedLegacy(a.p);
  await configure(a.p);
  await a.p.locator("#new-drive").click();
  await a.p.locator("#drive-name").fill("portfolio");
  await a.p.locator("#seed-legacy").check();
  await a.p.locator("#create-folder").click();
  await a.p.getByText("+10.00%", { exact: true }).first().waitFor();
  await waitFor(() => files.get("id-1")?.document.tickers[0]?.history);
  const file = files.get("id-1");
  assert.deepEqual([file.name, file.parents], ["portfolio.json", ["folder"]]);
  assert.deepEqual(a.quotes, []);
  const b = await newDevice(browser, url);
  await configure(b.p);
  await b.p.locator("#open-drive").click();
  await b.p.getByText("Cached SPY").waitFor();
  assert.deepEqual(b.quotes, []);
  console.log("PASS first-use gate, folder creation, legacy import, fresh second-device cache");

  await a.p.waitForFunction(() => navigator.serviceWorker.controller);
  await a.ctx.setOffline(true);
  await a.p.reload();
  await a.p.getByRole("button", { name: "Remove SPY" }).click();
  await add(a.p, "QQQ");
  await a.p.reload();
  await a.p.getByText("QQQ", { exact: true }).waitFor();
  assert.equal(await a.p.locator("tbody .symbol").count(), 1);
  assert.deepEqual(a.quotes, []);
  await add(b.p, "AMD");
  await waitFor(() => file.document.tickers.find(t => t.symbol === "AMD")?.history);
  file.name = "renamed.json"; file.version++;
  await a.ctx.setOffline(false);
  await a.p.waitForFunction(() => window.google?.picker?.Action);
  await a.p.evaluate(() => { window.testAccount = "other"; });
  await a.p.locator("#sync-file").click();
  await a.p.getByText(/This is a different Google account/).waitFor();
  await a.p.evaluate(() => { window.testAccount = "owner"; });
  await a.p.locator("#sync-file").click();
  await a.p.getByText("renamed.json", { exact: true }).waitFor();
  await waitFor(() => file.document.tickers.some(t => t.symbol === "SPY" && !t.present) &&
    file.document.tickers.find(t => t.symbol === "QQQ")?.history);
  await b.p.locator("#sync-file").click();
  await b.p.getByText("QQQ", { exact: true }).waitFor();
  assert.deepEqual((await b.p.locator("tbody .symbol").allTextContents()).sort(), ["AMD", "QQQ"]);
  console.log("PASS offline reopen and edits, account isolation, rename, two-device convergence");

  file.document = { unrelated: true }; file.version++;
  await b.p.locator("#sync-file").click();
  await b.p.getByText(/Choose a supported Watchlist JSON file/).waitFor();
  assert.deepEqual(file.document, { unrelated: true });
  await b.p.locator("#change-file").click(); await b.p.locator("#new-drive").click();
  await b.p.evaluate(() => { window.testAccount = "other"; });
  await b.p.locator("#create-root").click();
  await b.p.getByRole("heading", { name: "Your watchlist is empty" }).waitFor();
  assert.deepEqual(files.get("id-2").parents, ["root"]);
  assert.equal(files.get("id-2").owner, "other");
  assert.deepEqual(files.get("id-2").document.tickers, []);
  assert.deepEqual(errors, []);
  console.log("PASS invalid-file preservation, changing files and accounts");
}

(async () => {
  const server = http.createServer(serve);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ["--enable-logging=stderr"],
      executablePath: process.env.WATCHLIST_TEST_CHROMIUM });
    await smoke(browser, "http://127.0.0.1:" + server.address().port + "/watchlist/");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
