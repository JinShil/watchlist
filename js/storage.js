import { normalizeSymbol } from "./yahoo.js";
import { importTickers } from "./watchlist-file.js";

let database;
function openDatabase(name, upgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Close other Watchlist tabs and try again."));
  });
}

async function db() {
  if (!database) {
    database = openDatabase("jinshil.watchlist.drive", d => {
      d.createObjectStore("files", { keyPath: "key" });
      d.createObjectStore("settings");
    }).then(d => {
      d.onversionchange = () => { d.close(); database = undefined; };
      return d;
    }).catch(err => { database = undefined; throw err; });
  }
  return database;
}

function read(store, key) {
  return new Promise((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getFile(key) {
  return read((await db()).transaction("files").objectStore("files"), key);
}

export async function setting(key) {
  return read((await db()).transaction("settings").objectStore("settings"), key);
}

export async function setSetting(key, value) {
  const tx = (await db()).transaction("settings", "readwrite");
  const store = tx.objectStore("settings");
  if (value == null) store.delete(key);
  else store.put(value, key);
  return finished(tx);
}

function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("The browser couldn’t save this change."));
  });
}

// The file, its pending changes, and the associated setting commit in one transaction.
export async function changeFile(key, change, settings = {}) {
  const tx = (await db()).transaction(["files", "settings"], "readwrite");
  const done = finished(tx);
  const files = tx.objectStore("files");
  let result;
  let failure;
  const req = files.get(key);
  req.onsuccess = () => {
    try {
      result = change(req.result);
      if (result && req.result !== result) {
        result = { ...result, key, serial: (req.result?.serial ?? 0) + 1 };
        files.put(result);
      }
      for (const [name, value] of Object.entries(settings)) tx.objectStore("settings").put(value, name);
    } catch (error) { failure = error; tx.abort(); }
  };
  try { await done; } catch (error) { throw failure || error; }
  return result;
}

export function legacySymbols() {
  const prefix = "jinshil.watchlist.v1.ticker.";
  const symbols = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const symbol = key?.startsWith(prefix) && normalizeSymbol(key.slice(prefix.length));
      if (symbol) symbols.push(symbol);
    }
  } catch { /* The Drive workspace also works without legacy local storage. */ }
  return symbols;
}

export async function importLegacy(key, symbols, writer) {
  const legacy = await openDatabase("jinshil.watchlist.history", d => d.createObjectStore("tickers", { keyPath: "symbol" }));
  let entries;
  try {
    const prices = legacy.transaction("tickers").objectStore("tickers");
    entries = await Promise.all(symbols.map(async symbol => ({ symbol, history: await read(prices, symbol) })));
  } finally { legacy.close(); }
  return changeFile(key, record => ({
    ...record, document: importTickers(record.document, entries, writer), dirty: true
  }), { legacyHandled: true });
}
