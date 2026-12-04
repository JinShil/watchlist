import { normalizeSymbol } from "./yahoo.js";

export function emptyWatchlist() {
  return { format: "jinshil.watchlist", version: 1, tickers: [] };
}

const day = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const number = Number.isFinite;
const instant = value => number(value) && Math.abs(value) <= 8.64e15;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function validHistory(h, symbol) {
  if (!object(h) || h.symbol !== symbol || !object(h.meta) || !day(h.from) || !day(h.through) ||
      !instant(h.checkedAt) || !instant(h.nextCheck) || typeof h.meta.name !== "string" ||
      typeof h.meta.currency !== "string" || typeof h.meta.zone !== "string" ||
      (h.meta.exchange !== undefined && typeof h.meta.exchange !== "string") ||
      (h.meta.firstDay != null && !day(h.meta.firstDay)) ||
      [h.meta.sessionStart, h.meta.sessionEnd, h.meta.marketTime].some(t => t != null && !instant(t))) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: h.meta.zone }); }
  catch { return false; }
  return Array.isArray(h.prices) && h.prices.every((p, i) => object(p) && day(p.day) &&
    number(p.close) && p.close > 0 && p.day <= h.through && (!i || h.prices[i - 1].day < p.day)) &&
    Array.isArray(h.dividends) && h.dividends.every(d => object(d) && day(d.day) &&
      typeof d.id === "string" && (d.amount == null || number(d.amount)) && typeof d.currency === "string") &&
    Array.isArray(h.splits) && h.splits.every(s => object(s) && day(s.day) && typeof s.ratio === "string");
}

export function parseWatchlist(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error("This file contains invalid JSON."); }
  if (doc?.format !== "jinshil.watchlist" || doc.version !== 1 || !Array.isArray(doc.tickers)) {
    throw new Error("Choose a supported Watchlist JSON file or create a new watchlist.");
  }
  const symbols = new Set();
  for (const item of doc.tickers) {
    if (!object(item) || !item.symbol || normalizeSymbol(item.symbol) !== item.symbol ||
        symbols.has(item.symbol) || typeof item.present !== "boolean" ||
        !Number.isSafeInteger(item.revision) || item.revision < 1 ||
        typeof item.writer !== "string" || !item.writer ||
        (item.history != null && (!item.present || !validHistory(item.history, item.symbol)))) {
      throw new Error("The watchlist contains an invalid ticker or market record.");
    }
    symbols.add(item.symbol);
  }
  doc.tickers.sort((a, b) => compare(a.symbol, b.symbol));
  return doc;
}

function preferHistory(a, b) {
  if (!a || !b || a === b) return a || b;
  // Each history is a complete snapshot on one split and currency basis.
  const order = compare(a.through, b.through) || compare(a.checkedAt, b.checkedAt) ||
    compare(a.prices.length, b.prices.length) || compare(Boolean(a.meta.exchange), Boolean(b.meta.exchange)) ||
    compare(JSON.stringify(a), JSON.stringify(b));
  return order >= 0 ? a : b;
}

export function mergeWatchlists(left, right) {
  const entries = new Map(left.tickers.map(item => [item.symbol, item]));
  for (const item of right.tickers) {
    const old = entries.get(item.symbol);
    if (!old) { entries.set(item.symbol, item); continue; }
    const order = compare(old.revision, item.revision) || compare(item.present, old.present) ||
      compare(old.writer, item.writer);
    const winner = order >= 0 ? old : item;
    const history = winner.present && preferHistory(old.history, item.history);
    entries.set(item.symbol, history ? { ...winner, history } : winner);
  }
  return { ...emptyWatchlist(), tickers: [...entries.values()].sort((a, b) => compare(a.symbol, b.symbol)) };
}

export function editTicker(doc, symbol, present, writer) {
  const old = doc.tickers.find(entry => entry.symbol === symbol);
  if ((old?.present ?? false) === present) return doc;
  const change = { symbol, present, revision: (old?.revision ?? 0) + 1, writer };
  return mergeWatchlists(doc, { tickers: [change] });
}

export function updateHistory(doc, history) {
  const old = doc.tickers.find(item => item.symbol === history.symbol);
  if (!old?.present || preferHistory(old.history, history) === old.history) return doc;
  return { ...doc, tickers: doc.tickers.map(item => item === old ? { ...old, history } : item) };
}

export function importTickers(doc, entries, writer) {
  for (const { symbol, history } of entries) {
    doc = editTicker(doc, symbol, true, writer);
    if (history && validHistory(history, symbol)) doc = updateHistory(doc, history);
  }
  return doc;
}

export const sameWatchlist = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
