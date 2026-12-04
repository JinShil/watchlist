const quoteBase = "https://www.google.com/finance/quote/";

const usExchanges = new Map(Object.entries({
  NMS: "NASDAQ", NGM: "NASDAQ", NCM: "NASDAQ", NYQ: "NYSE", ASE: "NYSEAMERICAN",
  PCX: "NYSEARCA", BTS: "BATS", PNK: "OTCMKTS", OQB: "OTCMKTS", OQX: "OTCMKTS", NAS: "MUTF"
}));

// Yahoo appends the market to international symbols. Google puts it after a colon.
const suffixExchanges = new Map(Object.entries({
  AS: "AMS", AX: "ASX", BA: "BCBA", BK: "BKK", BO: "BOM", BR: "EBR", CN: "CNSX",
  CO: "CPH", DE: "ETR", F: "FRA", HE: "HEL", HK: "HKG", IS: "IST", JK: "IDX",
  JO: "JSE", KQ: "KOSDAQ", KS: "KRX", L: "LON", LS: "ELI", MC: "BME",
  MI: "BIT", MX: "BMV", NS: "NSE", NZ: "NZE", PA: "EPA", SA: "BVMF", SI: "SGX",
  SR: "TADAWUL", SS: "SHA", ST: "STO", SW: "SWX", SZ: "SHE", T: "TYO", TA: "TLV",
  TO: "TSE", TW: "TPE", V: "CVE", VI: "VIE", WA: "WSE"
}));

const specialQuotes = new Map(Object.entries({
  "^GSPC": ".INX:INDEXSP", "^DJI": ".DJI:INDEXDJX", "^IXIC": ".IXIC:INDEXNASDAQ",
  "^NDX": "NDX:INDEXNASDAQ", "^RUT": "RUT:INDEXRUSSELL", "^VIX": "VIX:INDEXCBOE",
  "^KS11": "KOSPI:KRX", "^N225": "NI225:INDEXNIKKEI",
  "GC=F": "GCW00:COMEX", "SI=F": "SIW00:COMEX", "CL=F": "CLW00:NYMEX"
}));

export function googleFinanceQuote(symbol, meta = {}) {
  if (specialQuotes.has(symbol)) return quoteBase + specialQuotes.get(symbol);
  const currency = /^([A-Z]{3})?([A-Z]{3})=X$/.exec(symbol);
  if (currency) return quoteBase + (currency[1] || "USD") + "-" + currency[2];
  if (meta.type === "CRYPTOCURRENCY" && /^[A-Z0-9]+-[A-Z0-9]+$/.test(symbol)) return quoteBase + symbol;
  if (symbol.startsWith("^") || symbol.includes("=")) return null;

  const dot = symbol.lastIndexOf(".");
  const market = dot < 0 ? null : suffixExchanges.get(symbol.slice(dot + 1));
  const exchange = market || usExchanges.get(meta.exchange);
  if (!exchange) return null;
  let ticker = market ? symbol.slice(0, dot) : symbol;
  // Google uses the numeric security code for Bombay listings.
  if (exchange === "BOM" && !/^\d+$/.test(ticker)) return null;
  if (!market || market === "TSE" || market === "CVE" || market === "LON") {
    if (!market && /-P[A-Z]$/.test(ticker)) ticker = ticker.replace(/-P([A-Z])$/, "-$1");
    else ticker = ticker.replace(/-([AB])$/, ".$1");
  }
  return quoteBase + encodeURIComponent(ticker) + ":" + exchange;
}

export function googleFinanceSearch(symbol, name) {
  const terms = ["site:google.com/finance/quote/", symbol];
  if (name && name !== symbol) terms.push(name);
  return "https://www.google.com/search?" + new URLSearchParams({ q: terms.join(" ") });
}
