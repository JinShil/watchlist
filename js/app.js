import { marketDay, utcStart } from "./dates.js";
import { isFresh, measure, periods, refreshHistory } from "./market.js";
import { readHistory, readList, saveHistory, setMembership, tickerPrefix } from "./storage.js";
import { normalizeSymbol } from "./yahoo.js";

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
  { key: "yield", label: "Dividend yield (TTM)", title: "Trailing 12 months of cash dividends divided by the latest close" }
];
let active = 0;
let listInMemory = false;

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

function currentList() {
  if (listInMemory) return [...rows.keys()];
  try { return readList(); }
  catch {
    listInMemory = true;
    storageWarning("The saved ticker list couldn’t be read. You can still use this watchlist.");
    return [...rows.keys()];
  }
}

function showNotice(message) {
  formNotice.textContent = message;
  formNotice.hidden = !message;
}

function withLock(name, action) {
  return navigator.locks ? navigator.locks.request(name, action) : action();
}

function changeList(symbol, add) {
  const list = currentList();
  if (add && list.includes(symbol)) {
    showNotice(`${symbol} is already on your watchlist.`);
    return;
  }
  try { setMembership(symbol, add); }
  catch {
    listInMemory = true;
    storageWarning("Browser storage is unavailable. Changes will last for this visit.");
  }
  applyList(add ? [...list, symbol] : list.filter(item => item !== symbol));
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
  const company = element("span", "company");
  const status = element("div", "row-status");
  const message = element("span");
  const retry = element("button", "retry", "Retry");
  retry.type = "button";
  retry.ariaLabel = `Retry ${symbol}`;
  status.append(message, retry);
  ticker.append(element("span", "symbol", symbol), company, status);
  const cells = {};
  for (const col of columns.slice(1)) cells[col.key] = tr.insertCell();
  const row = { symbol, tr, company, status, message, retry, cells, phase: "reading", history: null,
    error: "", retryAt: 0, rateLimitUntil: 0, values: {} };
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
  row.company.textContent = row.company.title = history?.meta.name || "";
  const pending = row.phase !== "idle";
  row.message.textContent = row.error ? (history?.prices.length ? "Showing saved data. " : "") + row.error :
    pending ? (history ? "Updating…" : "Loading…") : !history?.prices.length ? "Awaiting a completed close." : "";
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
    } else if (key === "yield") {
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

async function getSaved(symbol) {
  try { return await readHistory(symbol); }
  catch {
    storageWarning("Price history storage is unavailable. Prices can still load for this visit.");
    return null;
  }
}

async function restore(row) {
  row.history = await getSaved(row.symbol);
  if (rows.get(row.symbol) !== row) return;
  row.phase = "idle";
  if (!isFresh(row.history, Date.now())) enqueue(row);
  else render();
}

function applyList(symbols) {
  for (const [symbol, row] of rows) {
    if (!symbols.includes(symbol)) { row.tr.remove(); rows.delete(symbol); }
  }
  for (const symbol of symbols) {
    if (rows.has(symbol)) continue;
    const row = makeRow(symbol);
    rows.set(symbol, row);
    restore(row);
  }
  render();
}

async function update(row) {
  try {
    await withLock(`jinshil.watchlist.history.${row.symbol}`, async () => {
      if (rows.get(row.symbol) !== row) return;
      const stored = await getSaved(row.symbol);
      if (stored && (!row.history || stored.checkedAt >= row.history.checkedAt)) row.history = stored;
      const updated = await refreshHistory(row.symbol, row.history);
      if (updated !== row.history) {
        row.history = updated;
        try { row.history = await saveHistory(updated); }
        catch { storageWarning("Price history couldn’t be saved. These prices are available for this visit."); }
      }
    });
    row.retryAt = row.rateLimitUntil = 0;
  } catch (error) {
    row.error = error.message || "Price history is unavailable.";
    row.rateLimitUntil = error.retryAt || 0;
    row.retryAt = error.unknownSymbol ? Infinity : Math.max(Date.now() + 5 * 60_000, row.rateLimitUntil);
  } finally {
    row.phase = "idle";
    active--;
    pump();
    render();
  }
}

function pump() {
  while (active < 4 && queue.length) {
    const row = queue.shift();
    if (rows.get(row.symbol) !== row) continue;
    active++;
    row.phase = "loading";
    update(row);
  }
}

function enqueue(row) {
  if (row.phase !== "idle") return;
  row.phase = "queued";
  row.error = "";
  queue.push(row);
  pump();
  render();
}

function checkDue() {
  if (document.hidden) return;
  const now = Date.now();
  for (const row of rows.values()) {
    if (row.phase === "idle" && now >= row.retryAt && !isFresh(row.history, now)) enqueue(row);
  }
  render();
}

document.querySelector("#add-form").addEventListener("submit", event => {
  event.preventDefault();
  const symbol = normalizeSymbol(input.value);
  if (symbol) changeList(symbol, true);
  else { showNotice("Enter a Yahoo ticker symbol, such as AAPL or BRK-B."); input.focus(); }
});
window.addEventListener("storage", event => {
  if (event.key === null || event.key.startsWith(tickerPrefix)) applyList(currentList());
});
document.addEventListener("visibilitychange", checkDue);
window.addEventListener("online", checkDue);
makeHeaders();
applyList(currentList());
setInterval(checkDue, 60_000);
