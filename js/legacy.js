import { changeFile, openDatabase, result, setting } from "./storage.js";
import { normalizeSymbol } from "./yahoo.js";
import { importTickers, mergeWatchlists, parseWatchlist, sameWatchlist } from "./watchlist-file.js";

function browserSymbols() {
  const prefix = "jinshil.watchlist.v1.ticker.";
  const symbols = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const symbol = key?.startsWith(prefix) && normalizeSymbol(key.slice(prefix.length));
      if (symbol) symbols.push(symbol);
    }
  } catch { /* A previously opened Drive file can still be imported. */ }
  return symbols;
}

export const handledKey = id => "imported:" + id;

export async function previousLists() {
  const lists = [];
  const old = await openDatabase("jinshil.watchlist.drive");
  let handled = false;
  try {
    if (old) {
      const tx = old.transaction(["files", "settings"]);
      const [records, imported] = await Promise.all([
        result(tx.objectStore("files").getAll()), result(tx.objectStore("settings").get("legacyHandled"))
      ]);
      handled = imported;
      for (const file of records) {
        lists.push({ id: file.key, label: [file.name, file.email, file.dirty && "pending edits"].filter(Boolean).join(" · ") });
      }
    }
  } finally { old?.close(); }
  if (!handled && browserSymbols().length) lists.push({ id: "browser", label: "Original browser watchlist" });
  const remaining = [];
  for (const list of lists) if (!await setting(handledKey(list.id))) remaining.push(list);
  return remaining;
}

async function oldEntries() {
  const history = await openDatabase("jinshil.watchlist.history");
  try {
    const prices = history?.transaction("tickers").objectStore("tickers");
    return await Promise.all(browserSymbols().map(async symbol => ({
      symbol, history: prices && await result(prices.get(symbol))
    })));
  } finally { history?.close(); }
}

export async function importPrevious(key, id, writer) {
  let merge;
  if (id === "browser") {
    const entries = await oldEntries();
    merge = doc => importTickers(doc, entries, writer);
  } else {
    const old = await openDatabase("jinshil.watchlist.drive");
    try {
      const file = old && await result(old.transaction("files").objectStore("files").get(id));
      if (!file) throw new Error("That previous watchlist is unavailable in this browser.");
      const source = parseWatchlist(JSON.stringify(file.document));
      merge = doc => mergeWatchlists(doc, source);
    } finally { old?.close(); }
  }
  return changeFile(key, record => {
    const document = merge(record.document);
    return sameWatchlist(record.document, document) ? record : { ...record, document, dirty: true };
  }, { settings: { [handledKey(id)]: true } });
}
