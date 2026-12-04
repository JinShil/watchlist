import { clockSeconds, marketDay, marketInstant, shiftDays, shiftMonths, weekday } from "./dates.js";
import { fetchChart } from "./yahoo.js";

const MINUTE = 60_000;
const PUBLICATION_DELAY = 15 * MINUTE;
const historyStart = day => shiftDays(shiftMonths(day, -24), -14);

export const periods = [
  { key: "2y", label: "2Y", name: "2 years", months: 24 },
  { key: "1y", label: "1Y", name: "1 year", months: 12 },
  { key: "6m", label: "6M", name: "6 months", months: 6 },
  { key: "3m", label: "3M", name: "3 months", months: 3 },
  { key: "1m", label: "1M", name: "1 month", months: 1 },
  { key: "1w", label: "1W", name: "1 week" },
  { key: "1d", label: "1D", name: "1 day" }
];

function lastOnOrBefore(prices, day) {
  let low = 0;
  let high = prices.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (prices[mid].day <= day) low = mid + 1;
    else high = mid;
  }
  return prices[low - 1];
}

function currencyUnit(code) {
  if (code === "GBp" || code === "GBX") return ["GBP", 0.01];
  if (code === "ZAc" || code === "ZAC") return ["ZAR", 0.01];
  if (code === "ILA" || code === "ILa") return ["ILS", 0.01];
  return [code?.toUpperCase(), 1];
}

function dividendYield(history, latest) {
  const cutoff = shiftMonths(latest.day, -12);
  if (history.from > cutoff || (history.meta.firstDay ?? history.prices[0].day) > cutoff) return null;
  const [quoteCurrency, quoteScale] = currencyUnit(history.meta.currency);
  let total = 0;
  for (const payment of history.dividends) {
    if (payment.day <= cutoff || payment.day > latest.day) continue;
    const [currency, scale] = currencyUnit(payment.currency);
    if (!currency || currency !== quoteCurrency || !Number.isFinite(payment.amount)) return null;
    total += payment.amount * scale / quoteScale;
  }
  return total > 0 ? 100 * total / latest.close : null;
}

export function measure(history, today) {
  const latest = history.prices.at(-1);
  if (!latest) return {};
  const values = { close: latest.close, date: latest.day, yield: dividendYield(history, latest) };
  for (const period of periods) {
    const baseline = period.key === "1d" ? history.prices.at(-2) :
      lastOnOrBefore(history.prices, period.months ? shiftMonths(today, -period.months) : shiftDays(today, -7));
    values[period.key] = baseline ? 100 * (latest.close / baseline.close - 1) : null;
  }
  return values;
}

function marketWeek(meta, prices) {
  if (meta.type === "CRYPTOCURRENCY") return new Set([0, 1, 2, 3, 4, 5, 6]);
  const days = new Set(prices.slice(-45).map(price => weekday(price.day)));
  if (days.size < 5) [1, 2, 3, 4, 5].forEach(day => days.add(day));
  return days;
}

// Yahoo includes a moving daily bar while an exchange is open.
function coverage(meta, prices, now) {
  const today = marketDay(now, meta.zone);
  const yesterday = shiftDays(today, -1);
  const end = meta.sessionEnd;
  const sessionDay = end && marketDay(end - 1000, meta.zone);
  const publishedAt = end + PUBLICATION_DELAY;
  if (end && publishedAt > now && sessionDay >= today) {
    return { through: sessionDay === today ? yesterday : today, nextCheck: publishedAt };
  }
  const hasToday = prices.some(price => price.day === today);
  const tradedToday = meta.marketTime && marketDay(meta.marketTime, meta.zone) === today;
  const missingClose = sessionDay === today && !hasToday;
  if (missingClose && now < publishedAt + 2 * 60 * MINUTE) {
    return { through: yesterday, nextCheck: now + (tradedToday ? 15 : 30) * MINUTE };
  }
  const week = marketWeek(meta, prices);
  const closeTime = end ? (clockSeconds(end, meta.zone) || 86400) : 86400;
  for (let offset = 0; offset <= 7; offset++) {
    const day = shiftDays(today, offset);
    if (!week.has(weekday(day))) continue;
    const nextCheck = marketInstant(day, closeTime, meta.zone) + PUBLICATION_DELAY;
    if (nextCheck > now) {
      // An advertised session for a different day cannot confirm today's partial bar.
      const provisional = offset === 0 || !end || missingClose || (hasToday && sessionDay < today);
      return { through: provisional ? yesterday : today, nextCheck };
    }
  }
  throw new Error("Couldn’t determine the next market close.");
}

function mergeRecords(previous, incoming, through, key = "day") {
  const entries = new Map();
  for (const entry of [...previous, ...incoming]) {
    if (entry.day <= through) entries.set(entry[key], entry);
  }
  return [...entries.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export function isFresh(history, now) {
  return Boolean(history && now < history.nextCheck && now >= history.checkedAt);
}

export async function refreshHistory(symbol, cached, now = Date.now(), request = fetchChart) {
  if (isFresh(cached, now)) return cached;
  const zone = cached?.meta.zone;
  const estimate = marketDay(now, zone || "UTC");
  const to = zone ? estimate : shiftDays(estimate, 1);
  let previous = cached && cached.checkedAt <= now && cached.through >= historyStart(estimate) ? cached : null;
  let from = previous ? shiftDays(previous.through, 1) : historyStart(estimate);
  let batch = await request(symbol, from, to, zone, now);
  const today = marketDay(now, batch.meta.zone);
  const timing = coverage(batch.meta, [...(previous?.prices ?? []), ...batch.prices], now);
  const changedBasis = previous && (previous.meta.currency !== batch.meta.currency ||
    previous.meta.zone !== batch.meta.zone || batch.splits.some(split =>
      split.day <= timing.through && previous.prices.some(price => price.day < split.day) &&
      !previous.splits.some(old => old.day === split.day && old.ratio === split.ratio)));
  if (changedBasis) {
    // Yahoo restates both earlier closes and cash payments after a split.
    previous = null;
    from = historyStart(today);
    batch = await request(symbol, from, today, batch.meta.zone, now);
  }
  let prices = mergeRecords(previous?.prices ?? [], batch.prices, timing.through);
  let dividends = mergeRecords(previous?.dividends ?? [], batch.dividends, timing.through, "id");
  let splits = mergeRecords(previous?.splits ?? [], batch.splits, timing.through);
  const cutoff = shiftMonths(today, -24);
  if (!previous && batch.meta.firstDay && batch.meta.firstDay < from && !lastOnOrBefore(prices, cutoff)) {
    // Infrequently traded stocks can have a price gap longer than the initial buffer.
    const older = await request(symbol, batch.meta.firstDay, shiftDays(from, -1), batch.meta.zone, now);
    prices = mergeRecords(older.prices, prices, timing.through);
    dividends = mergeRecords(older.dividends, dividends, timing.through, "id");
    splits = mergeRecords(older.splits, splits, timing.through);
    from = batch.meta.firstDay;
  }
  const retainedFrom = [historyStart(today), previous?.from ?? from].sort().at(-1);
  const predecessor = lastOnOrBefore(prices, shiftDays(retainedFrom, -1));
  prices = prices.filter(price => price.day >= retainedFrom);
  if (predecessor) prices.unshift(predecessor);
  return {
    symbol, meta: batch.meta, from: retainedFrom, ...timing, checkedAt: now, prices,
    dividends: dividends.filter(event => event.day >= retainedFrom),
    splits: splits.filter(event => event.day >= retainedFrom)
  };
}
