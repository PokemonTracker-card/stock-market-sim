'use strict';
// Server-side market data: Yahoo Finance chart endpoint (keyless) with a Stooq CSV fallback.
// Quotes are cached in memory for QUOTE_TTL_MS (default 20s) so prices are near-real-time
// without hammering the upstream source.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const QUOTE_TTL_MS = Number(process.env.QUOTE_TTL_MS || 20000);
const cache = new Map();      // symbol -> { at, quote }
const inflight = new Map();   // symbol -> Promise
const chartCache = new Map(); // `${sym}|${range}` -> { at, data }

const SYM_RE = /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/;
function normSymbol(s) {
  const sym = String(s || '').trim().toUpperCase();
  return SYM_RE.test(sym) ? sym : null;
}

// ---------- secret synthetic stock: Final Bet (FBET) ----------
// $10.00 on Dec 20, 2026 (America/New_York), +$10.00 every day at midnight ET. Never hits Yahoo/Stooq.
const FBET = { symbol: 'FBET', name: 'Final Bet', start: Date.UTC(2026, 11, 20), base: 10, step: 10 };
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function nyDayIndex(t) {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day) - FBET.start) / 864e5);
}
function fbetPrice(t = Date.now()) { return FBET.base + FBET.step * Math.max(0, nyDayIndex(t)); }
function isFbetExact(s) { const v = String(s || '').trim().toLowerCase(); return v === 'fbet' || v === 'final bet'; }
function fbetQuote(now = Date.now()) {
  const price = fbetPrice(now);
  const day = nyDayIndex(now);
  const prevClose = day >= 1 ? FBET.base + FBET.step * (day - 1) : price;
  const change = price - prevClose;
  return {
    symbol: FBET.symbol, name: FBET.name, price, prevClose, change, changePct: prevClose ? (change / prevClose) * 100 : 0,
    currency: 'USD', exchange: 'Secret', type: 'EQUITY', dayHigh: price, dayLow: price,
    high52: price, low52: FBET.base, volume: null, marketTime: now, source: 'PaperTrade',
  };
}
function fbetChart(range, now = Date.now()) {
  const spans = { '1d': 864e5, '5d': 5 * 864e5, '1mo': 30 * 864e5, '6mo': 182 * 864e5, '1y': 365 * 864e5, '5y': 5 * 365 * 864e5 };
  const n = range === '1d' ? 78 : range === '5d' ? 120 : range === '1mo' ? 120 : 200;
  const from = now - spans[range];
  const pts = [];
  for (let i = 0; i <= n; i++) { const t = Math.round(from + (i / n) * (now - from)); pts.push([t, fbetPrice(t)]); }
  return { symbol: FBET.symbol, range, points: pts };
}

async function fetchJson(url, timeoutMs = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*' }, signal: ctl.signal });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: r.status, body, text };
  } finally { clearTimeout(t); }
}

async function yahooQuote(sym) {
  let lastErr;
  for (const host of ['query1', 'query2']) {
    try {
      const { status, body } = await fetchJson(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=5d`);
      const res = body && body.chart && body.chart.result && body.chart.result[0];
      if (status === 404 || (body && body.chart && body.chart.error && body.chart.error.code === 'Not Found')) return null; // unknown symbol
      if (!res || !res.meta || typeof res.meta.regularMarketPrice !== 'number') { lastErr = new Error(`yahoo ${host} status ${status}`); continue; }
      const m = res.meta;
      const prev = typeof m.chartPreviousClose === 'number' ? m.chartPreviousClose : null;
      // previous session close: second-last daily close if available
      let prevClose = prev;
      const closes = res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close;
      const ts = res.timestamp || [];
      if (closes && ts.length >= 2) {
        const lastDay = new Date((m.regularMarketTime || 0) * 1000).toISOString().slice(0, 10);
        for (let i = ts.length - 1; i >= 0; i--) {
          const d = new Date(ts[i] * 1000).toISOString().slice(0, 10);
          if (d < lastDay && typeof closes[i] === 'number') { prevClose = closes[i]; break; }
        }
      }
      const price = m.regularMarketPrice;
      return {
        symbol: m.symbol || sym,
        name: m.longName || m.shortName || sym,
        price,
        prevClose,
        change: prevClose ? price - prevClose : null,
        changePct: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
        currency: m.currency || 'USD',
        exchange: m.fullExchangeName || m.exchangeName || '',
        type: m.instrumentType || '',
        dayHigh: m.regularMarketDayHigh ?? null,
        dayLow: m.regularMarketDayLow ?? null,
        high52: m.fiftyTwoWeekHigh ?? null,
        low52: m.fiftyTwoWeekLow ?? null,
        volume: m.regularMarketVolume ?? null,
        marketTime: m.regularMarketTime ? m.regularMarketTime * 1000 : Date.now(),
        source: 'Yahoo Finance',
      };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('yahoo failed');
}

async function stooqQuote(sym) {
  const s = sym.includes('.') ? sym.toLowerCase() : `${sym.toLowerCase()}.us`;
  const { text } = await fetchJson(`https://stooq.com/q/l/?s=${encodeURIComponent(s)}&f=sd2t2ohlcvn&h&e=csv`);
  const lines = String(text || '').trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const cols = lines[1].split(',');
  const close = Number(cols[6]);
  if (!isFinite(close) || close <= 0) return null;
  return {
    symbol: sym, name: (cols[8] || sym).replace(/"/g, ''), price: close, prevClose: null, change: null, changePct: null,
    currency: 'USD', exchange: '', type: 'EQUITY', dayHigh: Number(cols[4]) || null, dayLow: Number(cols[5]) || null,
    high52: null, low52: null, volume: Number(cols[7]) || null, marketTime: Date.now(), source: 'Stooq',
  };
}

async function loadQuote(sym) {
  try {
    const q = await yahooQuote(sym);
    if (q) return q;
    // Yahoo says not found: double-check with Stooq before declaring unknown
    try { return await stooqQuote(sym); } catch { return null; }
  } catch (e) {
    console.warn(`[quotes] yahoo failed for ${sym}: ${e.message}; trying stooq`);
    return await stooqQuote(sym);
  }
}

// Returns quote object, or null if the symbol is unknown. Throws if all sources are unreachable.
async function getQuote(symbol, { maxAgeMs = QUOTE_TTL_MS } = {}) {
  const sym = isFbetExact(symbol) ? FBET.symbol : normSymbol(symbol);
  if (!sym) return null;
  if (sym === FBET.symbol) return fbetQuote();
  const hit = cache.get(sym);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.quote;
  if (inflight.has(sym)) return inflight.get(sym);
  const p = (async () => {
    try {
      const quote = await loadQuote(sym);
      cache.set(sym, { at: Date.now(), quote });
      return quote;
    } catch (e) {
      if (hit && hit.quote) return { ...hit.quote, stale: true }; // serve stale rather than fail
      throw e;
    } finally { inflight.delete(sym); }
  })();
  inflight.set(sym, p);
  return p;
}

async function getQuotes(symbols) {
  const out = {};
  const list = [...new Set(symbols.map(normSymbol).filter(Boolean))];
  let i = 0;
  const workers = Array.from({ length: Math.min(6, list.length) }, async () => {
    while (i < list.length) {
      const s = list[i++];
      try { out[s] = await getQuote(s); } catch { out[s] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

async function search(q) {
  q = String(q || '').trim();
  if (!q) return [];
  // FBET is secret: only an exact symbol or exact name reveals it, and it is never suggested otherwise.
  if (isFbetExact(q)) return [{ symbol: FBET.symbol, name: FBET.name, exchange: 'Secret', type: 'Stock' }];
  const { body } = await fetchJson(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0&listsCount=0`);
  const quotes = (body && body.quotes) || [];
  return quotes
    .filter((x) => x.symbol && ['EQUITY', 'ETF', 'MUTUALFUND', 'INDEX', 'CRYPTOCURRENCY'].includes(x.quoteType) && x.quoteType !== 'INDEX')
    .filter((x) => String(x.symbol).toUpperCase() !== FBET.symbol)
    .map((x) => ({ symbol: x.symbol, name: x.longname || x.shortname || x.symbol, exchange: x.exchDisp || x.exchange || '', type: x.typeDisp || x.quoteType }))
    .slice(0, 8);
}

async function getChart(symbol, range = '1mo') {
  const sym = normSymbol(symbol);
  const allowed = { '1d': '5m', '5d': '30m', '1mo': '1d', '6mo': '1d', '1y': '1d', '5y': '1wk' };
  if (!sym || !allowed[range]) return null;
  if (sym === FBET.symbol) return fbetChart(range);
  const key = `${sym}|${range}`;
  const hit = chartCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  const { body } = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${allowed[range]}&range=${range}`);
  const res = body && body.chart && body.chart.result && body.chart.result[0];
  if (!res || !res.timestamp) return null;
  const closes = res.indicators.quote[0].close;
  const pts = [];
  res.timestamp.forEach((t, i) => { if (typeof closes[i] === 'number') pts.push([t * 1000, closes[i]]); });
  const data = { symbol: sym, range, points: pts };
  chartCache.set(key, { at: Date.now(), data });
  return data;
}

module.exports = { getQuote, getQuotes, search, getChart, normSymbol, QUOTE_TTL_MS, fbetPrice, fbetQuote, fbetChart, isFbetExact };
