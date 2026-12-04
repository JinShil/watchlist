const DAY = 86_400_000;
const formatters = new Map();

function exchangeClock(timestamp, zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }));
  }
  const parts = Object.fromEntries(formatters.get(zone).formatToParts(timestamp)
    .map(part => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`,
    seconds: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second) };
}

export const marketDay = (timestamp, zone) => exchangeClock(timestamp, zone).day;
export const clockSeconds = (timestamp, zone) => exchangeClock(timestamp, zone).seconds;
export const utcStart = day => Date.parse(day + "T00:00:00Z");
export const shiftDays = (day, delta) => new Date(utcStart(day) + delta * DAY).toISOString().slice(0, 10);
export const weekday = day => new Date(utcStart(day)).getUTCDay();

export function shiftMonths(day, delta) {
  const [year, month, date] = day.split("-").map(Number);
  const end = new Date(Date.UTC(year, month + delta, 0));
  end.setUTCDate(Math.min(date, end.getUTCDate()));
  return end.toISOString().slice(0, 10);
}

// Convert a wall-clock time at the exchange to an instant, including DST changes.
export function marketInstant(day, seconds, zone) {
  const wallTime = utcStart(day) + seconds * 1000;
  let guess = wallTime;
  for (let i = 0; i < 4; i++) {
    const local = exchangeClock(guess, zone);
    const difference = wallTime - (utcStart(local.day) + local.seconds * 1000);
    if (!difference) break;
    guess += difference;
  }
  return guess;
}
