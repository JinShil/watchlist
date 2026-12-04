import { marketDay, utcStart } from "./dates.js";
import { googleFinanceQuote, googleFinanceSearch } from "./google-finance.js";
import { isFresh, measure, periods, refreshHistory } from "./market.js";
import { getFile } from "./storage.js";
import { Workspace, withLock } from "./workspace.js";
import { fetchExchange, fetchExpenseRatio, normalizeSymbol } from "./yahoo.js";

const tableBody = document.querySelector("#rows");
const input = document.querySelector("#ticker-input");
const formNotice = document.querySelector("#form-notice");
const rows = new Map();
const queue = [];
const sort = { key: "symbol", direction: 1 };
const dayFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const priceFormats = new Map();
const columns = [
  { key: "symbol", label: "Ticker" },
  { key: "close", label: "Latest close" },
  { key: "date", label: "Latest date" },
  ...periods.map(p => ({ ...p, title: p.key === "1d" ? "Price change between the two latest closes" :
    `Price change from the close on or before ${p.name} ago` })),
  { key: "yield", label: "Dividend yield (TTM)", title: "Trailing 12 months of cash dividends divided by the latest close" },
  { key: "expenseRatio", label: "Expense ratio", title: "ETF net expense ratio reported by Yahoo Finance" }
];
let active = 0;
const workspace = new Workspace();
let displayedKey;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function storageWarning(message) {
  const notice = document.querySelector("#storage-notice");
  notice.textContent = message;
  notice.hidden = false;
}

function showNotice(message) {
  formNotice.textContent = message;
  formNotice.hidden = !message;
}

async function changeList(symbol, add) {
  const file = workspace.file;
  if (!file) return;
  if (add && rows.has(symbol)) {
    showNotice(`${symbol} is already on your watchlist.`);
    return;
  }
  try { await workspace.edit(file.key, symbol, add); }
  catch { storageWarning("The ticker change couldn’t be saved on this device. Please retry."); return; }
  if (workspace.file?.key !== file.key) return;
  showNotice("");
  if (add) input.value = "";
  input.focus();
}

function makeHeaders() {
  const header = document.querySelector("#columns");
  const action = element("th");
  action.scope = "col";
  action.append(element("span", "visually-hidden", "Remove ticker"));
  header.append(action);
  for (const column of columns) {
    const cell = element("th");
    cell.scope = "col";
    const button = element("button", "sort", column.label);
    button.type = "button";
    button.title = column.title || column.label;
    const indicator = element("span", "sort-indicator");
    indicator.ariaHidden = "true";
    button.append(indicator);
    button.addEventListener("click", () => {
      sort.direction = sort.key === column.key ? -sort.direction : 1;
      sort.key = column.key;
      render();
    });
    cell.append(button);
    header.append(cell);
    column.header = cell;
  }
}

function makeRow(symbol) {
  const tr = element("tr");
  const actionCell = tr.insertCell();
  const remove = element("button", "remove");
  remove.type = "button";
  remove.title = remove.ariaLabel = `Remove ${symbol}`;
  remove.append(document.querySelector("#remove-icon").content.cloneNode(true));
  remove.addEventListener("click", () => changeList(symbol, false));
  actionCell.append(remove);
  const ticker = tr.insertCell();
  const link = element("a", "symbol", symbol);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const company = element("span", "company");
  const status = element("div", "row-status");
  const message = element("span");
  const retry = element("button", "retry", "Retry");
  retry.type = "button";
  retry.ariaLabel = `Retry ${symbol}`;
  status.append(message, retry);
  ticker.append(link, company, status);
  const cells = {};
  for (const col of columns.slice(1)) cells[col.key] = tr.insertCell();
  const row = { symbol, key: displayedKey, tr, link, company, status, message, retry, cells, phase: "idle", history: null,
    triedExchangeLookup: false, error: "", retryAt: 0, rateLimitUntil: 0, values: {} };
  retry.addEventListener("click", () => { if (Date.now() >= row.rateLimitUntil) enqueue(row); });
  return row;
}

function priceText(value, hint) {
  const digits = Math.max(0, Math.min(8, Number.isInteger(hint) ? hint : 2));
  if (!priceFormats.has(digits)) {
    priceFormats.set(digits, new Intl.NumberFormat("en-US", {
      minimumFractionDigits: Math.min(2, digits), maximumFractionDigits: digits
    }));
  }
  return priceFormats.get(digits).format(value);
}

function updateRow(row, now) {
  const { history, cells } = row;
  const asOf = history && marketDay(isFresh(history, now) ? now : history.checkedAt, history.meta.zone);
  row.values = history ? measure(history, asOf) : {};
  if (canHaveExpenseRatio(history)) row.values.expenseRatio = row.expenseRatio;
  row.company.textContent = row.company.title = history?.meta.name || "";
  const quote = googleFinanceQuote(row.symbol, history?.meta);
  row.link.href = quote || googleFinanceSearch(row.symbol, history?.meta.name);
  row.link.title = quote ? `Open ${row.symbol} on Google Finance in a new tab` :
    `Search for ${row.symbol}’s Google Finance quote in a new tab`;
  const pending = row.phase !== "idle";
  row.message.textContent = row.error ? (history?.prices.length ? "Showing saved data. " : "") + row.error :
    pending ? (history ? "Updating…" : "Loading…") : !history?.prices.length ?
      (navigator.onLine ? "Awaiting a completed close." : "Waiting for a connection.") : "";
  row.status.hidden = !row.message.textContent;
  row.status.classList.toggle("row-error", Boolean(row.error));
  row.retry.hidden = !row.error || pending;
  row.retry.disabled = now < row.rateLimitUntil;
  for (const [key, cell] of Object.entries(cells)) {
    const value = row.values[key];
    cell.className = "";
    if (value == null) {
      cell.textContent = history ? "N/A" : "—";
      cell.className = "unavailable";
    } else if (key === "close") {
      cell.textContent = priceText(value, history.meta.priceHint);
      if (history.meta.currency) cell.append(element("span", "unit", " " + history.meta.currency));
    } else if (key === "date") {
      cell.textContent = dayFormat.format(utcStart(value));
    } else if (key === "yield" || key === "expenseRatio") {
      cell.textContent = value.toFixed(2) + "%";
    } else {
      const rounded = Number(value.toFixed(2));
      cell.textContent = (rounded > 0 ? "+" : "") + rounded.toFixed(2) + "%";
      cell.className = rounded > 0 ? "positive" : rounded < 0 ? "negative" : "";
    }
  }
}

function compareRows(left, right) {
  const tie = left.symbol.localeCompare(right.symbol);
  if (sort.key === "symbol") return tie * sort.direction;
  const a = left.values[sort.key], b = right.values[sort.key];
  if (a == null || b == null) return Number(a == null) - Number(b == null) || tie;
  return ((a < b ? -1 : a > b ? 1 : 0) * sort.direction) || tie;
}

function render() {
  const now = Date.now();
  const ordered = [...rows.values()];
  ordered.forEach(row => updateRow(row, now));
  ordered.sort(compareRows).forEach((row, i) => {
    const current = tableBody.children[i];
    if (current !== row.tr) tableBody.insertBefore(row.tr, current ?? null);
  });
  for (const col of columns) {
    if (col.key === sort.key) col.header.setAttribute("aria-sort", sort.direction > 0 ? "ascending" : "descending");
    else col.header.removeAttribute("aria-sort");
    const next = col.key === sort.key && sort.direction === 1 ? "descending" : "ascending";
    col.header.firstChild.ariaLabel = `Sort ${col.name || col.label} ${next}`;
  }
  document.querySelector("#empty-state").hidden = rows.size > 0;
  document.querySelector("#ticker-count").textContent = `${rows.size} ticker${rows.size === 1 ? "" : "s"}`;
}

function displayFile() {
  const file = workspace.file;
  document.querySelector("#performance").hidden = !file;
  document.querySelector("#add-form").hidden = !file;
  if (file?.key !== displayedKey) {
    for (const row of rows.values()) row.tr.remove();
    rows.clear();
    displayedKey = file?.key;
    showNotice("");
  }
  const entries = new Map((file?.document.tickers ?? []).filter(item => item.present).map(item => [item.symbol, item]));
  for (const [symbol, row] of rows) {
    if (!entries.has(symbol)) { row.tr.remove(); rows.delete(symbol); }
  }
  for (const [symbol, item] of entries) {
    let row = rows.get(symbol);
    if (!row) { row = makeRow(symbol); rows.set(symbol, row); }
    row.history = item.history;
    if (isFresh(row.history, Date.now())) { row.error = ""; row.retryAt = 0; }
  }
  render();
  checkDue();
}

function needsExchange(row) {
  return row.history && !row.history.meta.exchange && !row.triedExchangeLookup &&
    !googleFinanceQuote(row.symbol, row.history.meta);
}

function canHaveExpenseRatio(history) {
  // Older files can lack an instrument type. Yahoo's net field identifies ETFs on their quote pages.
  return history && (!history.meta.type || history.meta.type === "ETF");
}

function queueExpenseRatio(row) {
  if (row.expenseRatio !== undefined || !canHaveExpenseRatio(row.history)) return;
  row.expenseRatio = null;
  queue.push({ row, request: async () => { row.expenseRatio = await fetchExpenseRatio(row.symbol); } });
}

async function update(row) {
  row.phase = "loading";
  try {
    await withLock(`jinshil.watchlist.history.${row.key}.${row.symbol}`, async () => {
      if (rows.get(row.symbol) !== row) return;
      const file = await getFile(row.key);
      const entry = file.document.tickers.find(item => item.symbol === row.symbol);
      if (!entry?.present || rows.get(row.symbol) !== row) return;
      row.history = entry.history;
      let updated;
      if (isFresh(row.history, Date.now()) && needsExchange(row)) {
        // Older files have prices but no listing exchange. Only look up the symbol.
        row.triedExchangeLookup = true;
        const exchange = await fetchExchange(row.symbol);
        if (!exchange) return;
        updated = { ...entry.history, meta: { ...entry.history.meta, exchange } };
      } else {
        updated = await refreshHistory(row.symbol, row.history);
      }
      if (updated !== entry.history) {
        await workspace.savePrice(row.key, updated);
      }
    });
    row.retryAt = row.rateLimitUntil = 0;
  } catch (error) {
    row.error = error.message || "Price history is unavailable.";
    row.rateLimitUntil = error.retryAt || 0;
    row.retryAt = error.unknownSymbol ? Infinity : Math.max(Date.now() + 5 * 60_000, row.rateLimitUntil);
  } finally {
    row.phase = "idle";
    if (rows.get(row.symbol) === row && navigator.onLine) queueExpenseRatio(row);
  }
}

function pump() {
  while (active < 4 && queue.length) {
    const { row, request } = queue.shift();
    if (rows.get(row.symbol) !== row) continue;
    active++;
    request(row).finally(() => {
      active--;
      pump();
      render();
    });
  }
}

function enqueue(row) {
  if (row.phase !== "idle") return;
  row.phase = "queued";
  row.error = "";
  queue.push({ row, request: update });
  pump();
  render();
}

function checkDue() {
  if (document.hidden || !navigator.onLine) return;
  const now = Date.now();
  for (const row of rows.values()) {
    if (row.phase === "idle" && now >= row.retryAt && (!isFresh(row.history, now) || needsExchange(row))) enqueue(row);
    queueExpenseRatio(row);
  }
  pump();
  render();
}

document.querySelector("#add-form").addEventListener("submit", event => {
  event.preventDefault();
  const symbol = normalizeSymbol(input.value);
  if (symbol) changeList(symbol, true);
  else { showNotice("Enter a Yahoo ticker symbol, such as AAPL or BRK-B."); input.focus(); }
});
workspace.addEventListener("change", displayFile);
document.addEventListener("visibilitychange", checkDue);
window.addEventListener("online", checkDue);
makeHeaders();
workspace.start().catch(() => storageWarning("Browser storage couldn’t open. Allow this site to use IndexedDB, then reload."));
setInterval(checkDue, 60_000);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(new URL("../sw.js", import.meta.url), { updateViaCache: "none" })
    .catch(() => storageWarning("Offline reopening is unavailable in this browser."));
}
