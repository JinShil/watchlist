import { normalizeSymbol } from "./yahoo.js";

export const tickerPrefix = "jinshil.watchlist.v1.ticker.";

export function readList() {
  const symbols = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(tickerPrefix)) continue;
    const symbol = normalizeSymbol(key.slice(tickerPrefix.length));
    if (symbol) symbols.push(symbol);
  }
  return symbols;
}

// A synchronous write per symbol also lets separate tabs edit different tickers concurrently.
export function setMembership(symbol, present) {
  if (present) localStorage.setItem(tickerPrefix + symbol, "1");
  else localStorage.removeItem(tickerPrefix + symbol);
}

let database;
function openHistory() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open("jinshil.watchlist.history", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("tickers", { keyPath: "symbol" });
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("History storage is blocked."));
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export async function readHistory(symbol) {
  const db = await openHistory();
  return new Promise((resolve, reject) => {
    const request = db.transaction("tickers").objectStore("tickers").get(symbol);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

export async function saveHistory(history) {
  const db = await openHistory();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("tickers", "readwrite");
    const store = transaction.objectStore("tickers");
    const read = store.get(history.symbol);
    let newest = history;
    read.onsuccess = () => {
      if (read.result && read.result.checkedAt > history.checkedAt) newest = read.result;
      else store.put(history);
    };
    transaction.oncomplete = () => resolve(newest);
    transaction.onabort = () => reject(transaction.error || new Error("Couldn’t save price history."));
  });
}
