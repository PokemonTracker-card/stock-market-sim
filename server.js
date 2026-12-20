'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { pool, migrate, tx, STARTING_CASH } = require('./db');
const quotes = require('./quotes');

const PORT = Number(process.env.PORT || 10000);
const PROD = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET || (PROD ? null : 'dev-secret');
if (!SESSION_SECRET) { console.error('SESSION_SECRET is not set'); process.exit(1); }
const SESSION_DAYS = 30;
const TRADE_QUOTE_MAX_AGE = 15000; // trades execute against a quote no older than 15s

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use(express.json({ limit: '20kb' }));
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => (n == null || !isFinite(n) ? '—' : (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const sgnUsd = (n) => (n == null || !isFinite(n) ? '—' : (n > 0 ? '+' : n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const pct = (n) => (n == null || !isFinite(n) ? '—' : (n > 0 ? '+' : '') + n.toFixed(2) + '%');
const shr = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
const cls = (n) => (n > 0.004 ? 'up' : n < -0.004 ? 'down' : 'flat');
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const round4 = (n) => Math.round((n + Number.EPSILON) * 10000) / 10000;
const fmtShort = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtTime = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';

function hashToken(t) { return crypto.createHmac('sha256', SESSION_SECRET).update(t).digest('hex'); }
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const h = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hashHex, 'hex');
  return want.length === h.length && crypto.timingSafeEqual(h, want);
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '${SESSION_DAYS} days')`, [hashToken(token), userId]);
  res.cookie('sid', token, { httpOnly: true, secure: PROD, sameSite: 'lax', maxAge: SESSION_DAYS * 864e5, path: '/' });
}

// Session loader
app.use(async (req, res, next) => {
  req.user = null;
  const token = parseCookies(req).sid;
  if (token) {
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.username, u.cash, u.starting_cash, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashToken(token)]);
      req.user = rows[0] || null;
    } catch (e) { return next(e); }
  }
  next();
});
// Basic CSRF defence on top of SameSite=Lax: same-origin check for state-changing requests.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.headers.origin || req.headers.referer;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return res.status(403).send('Cross-site request blocked'); } catch { return res.status(403).send('Bad origin'); }
  }
  next();
});
const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login?next=' + encodeURIComponent(req.originalUrl)));

// simple in-memory rate limit for auth endpoints
const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// ---------- layout ----------
function layout(req, { title, body, active = '', flash }) {
  const u = req.user;
  const ok = flash?.ok ?? req.query.ok; const err = flash?.err ?? req.query.err;
  const nav = u ? `
      <a href="/portfolio" class="${active === 'portfolio' ? 'on' : ''}">Portfolio</a>
      <a href="/trade" class="${active === 'trade' ? 'on' : ''}">Trade</a>
      <a href="/history" class="${active === 'history' ? 'on' : ''}">History</a>
      <a href="/leaderboard" class="${active === 'leaderboard' ? 'on' : ''}">Leaderboard</a>
      <a href="/account" class="${active === 'account' ? 'on' : ''}" title="Account">${esc(u.username)}</a>`
    : `<a href="/leaderboard" class="${active === 'leaderboard' ? 'on' : ''}">Leaderboard</a><a href="/login" class="${active === 'login' ? 'on' : ''}">Log in</a><a href="/signup" class="btn small">Sign up</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · PaperTrade</title><link rel="stylesheet" href="/static/style.css"><link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#0b1220"></head><body>
<header class="top"><div class="wrap bar"><a class="brand" href="/"><span class="logo">▲</span> PaperTrade</a><nav>${nav}</nav></div></header>
<main class="wrap">
${ok ? `<div class="flash ok">${esc(ok)}</div>` : ''}${err ? `<div class="flash err">${esc(err)}</div>` : ''}
${body}
</main>
<footer class="wrap foot">Virtual money only — not investment advice. Prices from Yahoo Finance (Stooq fallback), refreshed every ~${Math.round(quotes.QUOTE_TTL_MS / 1000)}s; may be delayed up to 15 min by the exchange feed. Trades fill at the last price; outside market hours that is the last close.</footer>
<script src="/static/app.js" defer></script></body></html>`;
}
// Usernames: 3-20 chars of letters, numbers, _ . - and single inner spaces (no leading/trailing/double spaces).
const USERNAME_RE = /^(?=.{3,20}$)[A-Za-z0-9_.\-]+(?: [A-Za-z0-9_.\-]+)*$/;
const USERNAME_PATTERN = '[A-Za-z0-9_.\\-]+(?: [A-Za-z0-9_.\\-]+)*';
const USERNAME_HELP = 'Username must be 3–20 characters: letters, numbers, spaces, _ . - (no leading, trailing or double spaces)';
const normUsername = (v) => String(v || '').trim();
const qs = (o) => '?' + new URLSearchParams(o).toString();

// ---------- portfolio valuation ----------
async function valuation(userId, cash, startingCash) {
  const { rows: holdings } = await pool.query('SELECT symbol, name, shares, cost_basis FROM holdings WHERE user_id=$1 ORDER BY symbol', [userId]);
  const q = await quotes.getQuotes(holdings.map((h) => h.symbol));
  let mv = 0, cost = 0, dayChange = 0, missing = 0;
  const rows = holdings.map((h) => {
    const quote = q[h.symbol];
    const price = quote ? quote.price : null;
    const value = price != null ? h.shares * price : h.cost_basis; // fall back to cost if quote unavailable
    if (price == null) missing++;
    const pl = value - h.cost_basis;
    mv += value; cost += h.cost_basis;
    if (quote && quote.change != null) dayChange += quote.change * h.shares;
    return { ...h, quote, price, avgCost: h.cost_basis / h.shares, value, pl, plPct: h.cost_basis ? (pl / h.cost_basis) * 100 : 0 };
  });
  const total = cash + mv;
  return { rows, cash, marketValue: mv, cost, unrealized: mv - cost, total, totalPl: total - startingCash, totalPlPct: ((total - startingCash) / startingCash) * 100, dayChange, missing };
}

// ---------- pages ----------
app.get('/healthz', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); } catch (e) { res.status(500).json({ ok: false }); }
});

app.get('/', (req, res) => {
  if (req.user) return res.redirect('/portfolio');
  res.send(layout(req, { title: 'Stock market simulator', body: `
<section class="hero">
  <h1>Trade the real market<br><span class="grad">with play money.</span></h1>
  <p class="lead">Sign up and get <b>${usd(STARTING_CASH)}</b> in virtual cash. Buy and sell real stocks and ETFs at live market prices, track your profit &amp; loss, and climb the leaderboard — no risk.</p>
  <div class="cta"><a class="btn" href="/signup">Start trading — it's free</a><a class="btn ghost" href="/login">Log in</a></div>
  <ul class="feat">
    <li><b>Real prices</b><span>Quotes for US stocks &amp; ETFs, refreshed every few seconds.</span></li>
    <li><b>Fractional shares</b><span>Buy by share count or by dollar amount (down to 0.0001 share).</span></li>
    <li><b>Full P/L tracking</b><span>Average cost, unrealized &amp; realized gains, full history.</span></li>
    <li><b>Leaderboard</b><span>See how you stack up against other traders.</span></li>
  </ul>
</section>` }));
});

function authPage(req, mode, { err, username = '' } = {}) {
  const signup = mode === 'signup';
  const next = typeof req.query.next === 'string' && req.query.next.startsWith('/') && !req.query.next.startsWith('//') ? req.query.next : '';
  return layout(req, { title: signup ? 'Sign up' : 'Log in', active: mode, flash: { err }, body: `
<div class="card auth">
  <h1>${signup ? 'Create your account' : 'Welcome back'}</h1>
  <p class="muted">${signup ? `You'll start with ${usd(STARTING_CASH)} in virtual cash.` : 'Log in to your trading account.'}</p>
  <form method="post" action="/${mode}${next ? qs({ next }) : ''}" class="stack">
    <label>Username<input name="username" value="${esc(username)}" autocomplete="username" required minlength="3" maxlength="20" pattern="${USERNAME_PATTERN}" title="${USERNAME_HELP}" autocapitalize="none" spellcheck="false"></label>
    <label>Password<input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" required minlength="${signup ? 8 : 1}" maxlength="200"></label>
    ${signup ? '<label>Confirm password<input name="password2" type="password" autocomplete="new-password" required minlength="8" maxlength="200"></label>' : ''}
    <button class="btn" type="submit">${signup ? 'Sign up' : 'Log in'}</button>
  </form>
  <p class="muted small">${signup ? 'Already have an account? <a href="/login">Log in</a>' : 'New here? <a href="/signup">Create an account</a>'}</p>
</div>` });
}
app.get('/signup', (req, res) => (req.user ? res.redirect('/portfolio') : res.send(authPage(req, 'signup'))));
app.get('/login', (req, res) => (req.user ? res.redirect('/portfolio') : res.send(authPage(req, 'login'))));

app.post('/signup', async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (rateLimit('signup:' + req.ip, 10, 3600e3)) return res.status(429).send(authPage(req, 'signup', { err: 'Too many sign-ups from this network. Try again later.', username }));
    if (!USERNAME_RE.test(username)) return res.status(400).send(authPage(req, 'signup', { err: USERNAME_HELP + '.', username }));
    if (password.length < 8 || password.length > 200) return res.status(400).send(authPage(req, 'signup', { err: 'Password must be at least 8 characters.', username }));
    if (password !== String(req.body.password2 || '')) return res.status(400).send(authPage(req, 'signup', { err: 'Passwords do not match.', username }));
    let user;
    try {
      const { rows } = await pool.query('INSERT INTO users (username, pass_hash) VALUES ($1,$2) RETURNING id', [username, hashPassword(password)]);
      user = rows[0];
    } catch (e) {
      if (e.code === '23505') return res.status(409).send(authPage(req, 'signup', { err: 'That username is taken.', username }));
      throw e;
    }
    await createSession(res, user.id);
    res.redirect('/portfolio' + qs({ ok: `Welcome, ${username}! You have ${usd(STARTING_CASH)} to invest.` }));
  } catch (e) { next(e); }
});

app.post('/login', async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (rateLimit('login:' + req.ip, 20, 900e3)) return res.status(429).send(authPage(req, 'login', { err: 'Too many attempts. Wait a few minutes and try again.', username }));
    const { rows } = await pool.query('SELECT id, pass_hash FROM users WHERE lower(username)=lower($1)', [username]);
    if (!rows[0] || !verifyPassword(password, rows[0].pass_hash)) return res.status(401).send(authPage(req, 'login', { err: 'Wrong username or password.', username }));
    await createSession(res, rows[0].id);
    const nxt = typeof req.query.next === 'string' && req.query.next.startsWith('/') && !req.query.next.startsWith('//') ? req.query.next : '/portfolio';
    res.redirect(nxt);
  } catch (e) { next(e); }
});

app.post('/logout', async (req, res, next) => {
  try {
    const token = parseCookies(req).sid;
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(token)]);
    res.clearCookie('sid', { path: '/' });
    res.redirect('/');
  } catch (e) { next(e); }
});

app.get('/portfolio', requireUser, async (req, res, next) => {
  try {
    const u = req.user;
    const v = await valuation(u.id, u.cash, u.starting_cash);
    const { rows: recent } = await pool.query('SELECT * FROM transactions WHERE user_id=$1 ORDER BY created_at DESC, id DESC LIMIT 8', [u.id]);
    const { rows: [{ realized }] } = await pool.query("SELECT COALESCE(SUM(realized_pl),0) AS realized FROM transactions WHERE user_id=$1 AND side='SELL'", [u.id]);
    const alloc = v.total > 0 ? (v.marketValue / v.total) * 100 : 0;
    const holdingsHtml = v.rows.length ? `
<div class="table-wrap"><table class="tbl">
<thead><tr><th>Symbol</th><th class="r">Shares</th><th class="r hide-xs">Avg cost</th><th class="r hide-xs">Price</th><th class="r hide-sm">Day</th><th class="r">Market value</th><th class="r">Unrealized P/L</th><th class="hide-xs"></th></tr></thead>
<tbody>${v.rows.map((h) => `
<tr>
  <td><a class="sym" href="/trade?symbol=${encodeURIComponent(h.symbol)}">${esc(h.symbol)}</a><div class="muted small ellip">${esc(h.name || '')}</div></td>
  <td class="r">${shr(h.shares)}</td>
  <td class="r hide-xs">${usd(h.avgCost)}</td>
  <td class="r hide-xs">${h.price != null ? usd(h.price) : '<span class="muted">n/a</span>'}</td>
  <td class="r hide-sm ${cls(h.quote?.changePct)}">${pct(h.quote?.changePct)}</td>
  <td class="r">${usd(h.value)}</td>
  <td class="r ${cls(h.pl)}">${sgnUsd(h.pl)}<div class="small">${pct(h.plPct)}</div></td>
  <td class="r hide-xs"><a class="btn tiny ghost" href="/trade?symbol=${encodeURIComponent(h.symbol)}">Trade</a></td>
</tr>`).join('')}</tbody>
<tfoot><tr><td>Total</td><td></td><td class="r hide-xs">${usd(v.cost)}</td><td class="hide-xs"></td><td class="hide-sm"></td><td class="r">${usd(v.marketValue)}</td><td class="r ${cls(v.unrealized)}">${sgnUsd(v.unrealized)}<div class="small">${pct(v.cost ? (v.unrealized / v.cost) * 100 : 0)}</div></td><td class="hide-xs"></td></tr></tfoot>
</table></div>` : `<div class="empty">You don't own any stocks yet. <a href="/trade">Find a stock to buy →</a></div>`;
    res.send(layout(req, { title: 'Portfolio', active: 'portfolio', body: `
<div class="head-row"><h1>Portfolio</h1><a class="btn" href="/trade">Buy / Sell</a></div>
<div class="stats">
  <div class="stat big"><span>Total account value</span><b>${usd(v.total)}</b><em class="${cls(v.totalPl)}">${sgnUsd(v.totalPl)} (${pct(v.totalPlPct)}) all time</em></div>
  <div class="stat"><span>Cash</span><b>${usd(v.cash)}</b><em class="muted">${(100 - alloc).toFixed(1)}% of account</em></div>
  <div class="stat"><span>Invested (market value)</span><b>${usd(v.marketValue)}</b><em class="muted">${alloc.toFixed(1)}% of account</em></div>
  <div class="stat"><span>Unrealized P/L</span><b class="${cls(v.unrealized)}">${sgnUsd(v.unrealized)}</b><em class="muted">Today: <span class="${cls(v.dayChange)}">${sgnUsd(v.dayChange)}</span></em></div>
  <div class="stat"><span>Realized P/L</span><b class="${cls(realized)}">${sgnUsd(realized)}</b><em class="muted">from closed sales</em></div>
</div>
${v.missing ? `<div class="flash warn">Live prices for ${v.missing} holding(s) are temporarily unavailable; valued at cost.</div>` : ''}
<section class="card"><h2>Holdings</h2>${holdingsHtml}</section>
<section class="card"><div class="head-row"><h2>Recent activity</h2><a href="/history">Full history →</a></div>${txTable(recent)}</section>
<p class="muted small">Starting balance ${usd(u.starting_cash)} · prices as of ${fmtTime(Date.now())} (cached ≤${Math.round(quotes.QUOTE_TTL_MS / 1000)}s)</p>` }));
  } catch (e) { next(e); }
});

function txTable(rows) {
  if (!rows.length) return '<div class="empty">No transactions yet.</div>';
  return `<div class="table-wrap"><table class="tbl">
<thead><tr><th>Date</th><th>Type</th><th>Symbol</th><th class="r">Shares</th><th class="r hide-xs">Price</th><th class="r">Total</th><th class="r hide-sm">Realized P/L</th></tr></thead>
<tbody>${rows.map((t) => t.side === 'RESET'
    ? `<tr><td class="small nowrap" title="${fmtTime(t.created_at)}">${fmtShort(t.created_at)}</td><td><span class="tag">RESET</span></td><td colspan="3" class="muted">Account reset to ${usd(t.cash_after)}</td><td class="hide-xs"></td><td class="hide-sm"></td></tr>`
    : `<tr><td class="small nowrap" title="${fmtTime(t.created_at)}">${fmtShort(t.created_at)}</td><td><span class="tag ${t.side === 'BUY' ? 'buy' : 'sell'}">${t.side}</span></td>
<td><a class="sym" href="/trade?symbol=${encodeURIComponent(t.symbol)}">${esc(t.symbol)}</a></td><td class="r">${shr(t.shares)}</td><td class="r hide-xs">${usd(t.price)}</td>
<td class="r">${t.side === 'BUY' ? '-' : '+'}${usd(t.total)}</td><td class="r hide-sm ${t.realized_pl != null ? cls(t.realized_pl) : ''}">${t.realized_pl != null ? sgnUsd(t.realized_pl) : ''}</td></tr>`).join('')}</tbody></table></div>`;
}

app.get('/history', requireUser, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const per = 50;
    const { rows } = await pool.query('SELECT * FROM transactions WHERE user_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3', [req.user.id, per + 1, (page - 1) * per]);
    const more = rows.length > per;
    res.send(layout(req, { title: 'History', active: 'history', body: `
<h1>Transaction history</h1>
<section class="card">${txTable(rows.slice(0, per))}
<div class="pager">${page > 1 ? `<a href="/history?page=${page - 1}">← Newer</a>` : '<span></span>'}${more ? `<a href="/history?page=${page + 1}">Older →</a>` : ''}</div></section>` }));
  } catch (e) { next(e); }
});

// Direct quote links: /quote/FBET, /quote/final%20bet, /quote/AAPL -> the trade/quote page
app.get('/quote/:sym', async (req, res, next) => {
  try {
    const raw = String(req.params.sym || '');
    const sym = quotes.isFbetExact(raw) ? 'FBET' : quotes.normSymbol(raw);
    if (!sym) return res.status(404).send(layout(req, { title: 'Not found', body: '<div class="card"><h1>No quote found</h1><p><a href="/trade">Search for a stock</a></p></div>' }));
    if (raw !== sym) return res.redirect(301, '/quote/' + encodeURIComponent(sym));
    let q = null, qErr = null;
    try { q = await quotes.getQuote(sym); if (!q) qErr = 'No quote found for "' + sym + '". Check the ticker symbol.'; }
    catch (e) { qErr = 'Market data is temporarily unavailable. Please try again in a moment.'; }
    if (!q) return res.status(404).send(layout(req, { title: 'Not found', body: '<div class="card"><h1>' + esc(qErr) + '</h1><p><a href="/trade">Search for a stock</a></p></div>' }));
    const u = req.user;
    let owned = null;
    if (u) {
      const { rows } = await pool.query('SELECT shares, cost_basis FROM holdings WHERE user_id=$1 AND symbol=$2', [u.id, q.symbol]);
      owned = rows[0] || null;
    }
    const action = u
      ? '<p><a class="btn" href="/trade?symbol=' + encodeURIComponent(q.symbol) + '">Buy / Sell ' + esc(q.symbol) + '</a>' + (owned ? ' <span class="muted">You own ' + shr(owned.shares) + ' sh</span>' : '') + '</p>'
      : '<p class="muted"><a href="/login?next=' + encodeURIComponent('/quote/' + q.symbol) + '">Log in</a> or <a href="/signup">sign up</a> to trade ' + esc(q.symbol) + '.</p>';
    res.send(layout(req, { title: q.symbol + ' · ' + q.name, active: 'trade', body:
      '<section class="card quote" data-symbol="' + esc(q.symbol) + '">' +
      '<div class="qhead"><div><h2>' + esc(q.symbol) + ' <span class="muted small">' + esc(q.exchange) + '</span></h2><div class="muted">' + esc(q.name) + '</div></div>' +
      '<div class="qprice"><b id="qp">' + usd(q.price) + '</b><span class="' + cls(q.change) + '">' + sgnUsd(q.change) + ' (' + pct(q.changePct) + ')</span><span class="muted small">as of ' + fmtTime(q.marketTime) + (q.stale ? ' · stale' : '') + ' · ' + esc(q.source) + '</span></div></div>' +
      '<div class="chart-box"><div class="ranges">' + ['1d', '5d', '1mo', '6mo', '1y', '5y'].map((r) => '<button type="button" data-range="' + r + '" class="' + (r === '1mo' ? 'on' : '') + '">' + r.toUpperCase() + '</button>').join('') + '<span id="chartInfo" class="small"></span></div><div id="chart" class="chart"><div class="muted small">Loading chart…</div></div></div>' +
      '<dl class="facts"><div><dt>Day range</dt><dd>' + usd(q.dayLow) + ' – ' + usd(q.dayHigh) + '</dd></div><div><dt>52-wk range</dt><dd>' + usd(q.low52) + ' – ' + usd(q.high52) + '</dd></div><div><dt>Prev close</dt><dd>' + usd(q.prevClose) + '</dd></div><div><dt>Volume</dt><dd>' + (q.volume != null ? Number(q.volume).toLocaleString('en-US') : '—') + '</dd></div></dl>' +
      action + '</section>' }));
  } catch (e) { next(e); }
});

app.get('/trade', requireUser, async (req, res, next) => {
  try {
    const sym = quotes.isFbetExact(req.query.symbol) ? 'FBET' : quotes.normSymbol(req.query.symbol);
    const u = req.user;
    let q = null, qErr = null;
    if (req.query.symbol && !sym) qErr = 'That doesn\'t look like a valid ticker symbol.';
    if (sym) {
      try { q = await quotes.getQuote(sym); if (!q) qErr = `No quote found for "${sym}". Check the ticker symbol.`; }
      catch (e) { qErr = 'Market data is temporarily unavailable. Please try again in a moment.'; }
    }
    let owned = null;
    if (q) {
      const { rows } = await pool.query('SELECT shares, cost_basis FROM holdings WHERE user_id=$1 AND symbol=$2', [u.id, q.symbol]);
      owned = rows[0] || null;
    }
    const popular = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'SPY', 'QQQ', 'AMD', 'NFLX', 'KO'];
    const quoteHtml = q ? `
<section class="card quote" data-symbol="${esc(q.symbol)}">
  <div class="qhead">
    <div><h2>${esc(q.symbol)} <span class="muted small">${esc(q.exchange)}</span></h2><div class="muted">${esc(q.name)}</div></div>
    <div class="qprice"><b id="qp">${usd(q.price)}</b><span class="${cls(q.change)}">${sgnUsd(q.change)} (${pct(q.changePct)})</span><span class="muted small">as of ${fmtTime(q.marketTime)}${q.stale ? ' · stale' : ''} · ${esc(q.source)}</span></div>
  </div>
  ${q.currency && q.currency !== 'USD' ? `<div class="flash warn">Note: this security is quoted in ${esc(q.currency)}. The simulator treats prices as dollars without currency conversion.</div>` : ''}
  <div class="chart-box"><div class="ranges">${['1d', '5d', '1mo', '6mo', '1y', '5y'].map((r) => `<button type="button" data-range="${r}" class="${r === '1mo' ? 'on' : ''}">${r.toUpperCase()}</button>`).join('')}<span id="chartInfo" class="small"></span></div><div id="chart" class="chart"><div class="muted small">Loading chart…</div></div></div>
  <dl class="facts">
    <div><dt>Day range</dt><dd>${usd(q.dayLow)} – ${usd(q.dayHigh)}</dd></div>
    <div><dt>52-wk range</dt><dd>${usd(q.low52)} – ${usd(q.high52)}</dd></div>
    <div><dt>Prev close</dt><dd>${usd(q.prevClose)}</dd></div>
    <div><dt>Volume</dt><dd>${q.volume != null ? Number(q.volume).toLocaleString('en-US') : '—'}</dd></div>
  </dl>
</section>
<section class="card trade">
  <h2>Place an order</h2>
  <div class="mini-stats"><div><span>Cash available</span><b>${usd(u.cash)}</b></div><div><span>You own</span><b>${owned ? shr(owned.shares) + ' sh' : '0 sh'}</b></div>${owned ? `<div><span>Avg cost</span><b>${usd(owned.cost_basis / owned.shares)}</b></div><div><span>Position value</span><b>${usd(owned.shares * q.price)}</b></div>` : ''}</div>
  <form method="post" action="/trade" class="order" id="order" data-price="${q.price}" data-cash="${u.cash}" data-owned="${owned ? owned.shares : 0}">
    <input type="hidden" name="symbol" value="${esc(q.symbol)}">
    <div class="seg"><label><input type="radio" name="side" value="BUY" checked><span>Buy</span></label><label><input type="radio" name="side" value="SELL" ${owned ? '' : 'disabled'}><span>Sell</span></label></div>
    <div class="seg"><label><input type="radio" name="mode" value="shares" checked><span>Shares</span></label><label><input type="radio" name="mode" value="dollars"><span>Dollars</span></label></div>
    <label class="amt"><span id="amtLabel">Number of shares</span><input name="amount" id="amount" type="number" inputmode="decimal" step="any" min="0" required placeholder="e.g. 1 or 0.5"></label>
    <div class="quick"><button type="button" data-max="1">Max</button><button type="button" data-frac="0.5">½</button><button type="button" data-frac="0.25">¼</button></div>
    <div id="estimate" class="estimate muted">Enter an amount to see the estimated total.</div>
    <button class="btn wide" type="submit" id="submitBtn">Review &amp; place order</button>
    <p class="muted small">Market order — fills at the latest price (re-checked when you submit). Fractional shares are allowed down to 0.0001.</p>
  </form>
</section>` : '';
    res.send(layout(req, { title: q ? `${q.symbol} · Trade` : 'Trade', active: 'trade', flash: { err: qErr || req.query.err }, body: `
<h1>Trade</h1>
<form class="search" method="get" action="/trade" autocomplete="off">
  <input id="symInput" name="symbol" placeholder="Search a company or ticker (e.g. Apple, TSLA, SPY)" value="${esc(sym || '')}" autocapitalize="characters" spellcheck="false">
  <button class="btn" type="submit">Get quote</button>
  <div id="suggest" class="suggest" hidden></div>
</form>
${q ? '' : `<div class="chips">${popular.map((s) => `<a class="chip" href="/trade?symbol=${s}">${s}</a>`).join('')}</div>`}
${quoteHtml}` }));
  } catch (e) { next(e); }
});

class UserError extends Error {}
app.post('/trade', requireUser, async (req, res, next) => {
  const sym = quotes.isFbetExact(req.body.symbol) ? 'FBET' : quotes.normSymbol(req.body.symbol);
  const back = (params) => res.redirect('/trade' + qs({ symbol: sym || '', ...params }));
  try {
    const side = req.body.side === 'SELL' ? 'SELL' : req.body.side === 'BUY' ? 'BUY' : null;
    const mode = req.body.mode === 'dollars' ? 'dollars' : 'shares';
    const amount = Number(req.body.amount);
    if (!sym || !side) return back({ err: 'Invalid order.' });
    if (!isFinite(amount) || amount <= 0) return back({ err: 'Enter an amount greater than zero.' });
    if (rateLimit('trade:' + req.user.id, 60, 60e3)) return back({ err: 'Too many orders — slow down a little.' });
    let q;
    try { q = await quotes.getQuote(sym, { maxAgeMs: TRADE_QUOTE_MAX_AGE }); } catch { return back({ err: 'Market data unavailable right now; order not placed.' }); }
    if (!q || !(q.price > 0)) return back({ err: `No price available for ${sym}; order not placed.` });
    if (q.stale) return back({ err: 'Could not get a fresh price; order not placed. Try again shortly.' });
    const price = q.price;
    let shares = mode === 'dollars' ? Math.floor((amount / price) * 10000) / 10000 : round4(amount);
    if (shares < 0.0001) return back({ err: 'Order too small — minimum is 0.0001 share.' });

    const result = await tx(async (c) => {
      const { rows: [user] } = await c.query('SELECT cash FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
      const { rows: [h] } = await c.query('SELECT shares, cost_basis FROM holdings WHERE user_id=$1 AND symbol=$2 FOR UPDATE', [req.user.id, q.symbol]);
      if (side === 'BUY') {
        let total = round2(shares * price);
        if (total < 0.01) throw new UserError('Order too small — minimum total is $0.01.');
        if (total > user.cash + 1e-9) {
          throw new UserError(`Not enough cash: ${shr(shares)} × ${usd(price)} = ${usd(total)}, but you have ${usd(user.cash)}.`);
        }
        const cashAfter = round2(user.cash - total);
        await c.query('UPDATE users SET cash=$1 WHERE id=$2', [cashAfter, req.user.id]);
        await c.query(`INSERT INTO holdings (user_id, symbol, name, shares, cost_basis) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (user_id, symbol) DO UPDATE SET shares = holdings.shares + EXCLUDED.shares, cost_basis = holdings.cost_basis + EXCLUDED.cost_basis, name = EXCLUDED.name`,
        [req.user.id, q.symbol, q.name, shares, total]);
        await c.query('INSERT INTO transactions (user_id, symbol, side, shares, price, total, cash_after) VALUES ($1,$2,$3,$4,$5,$6,$7)', [req.user.id, q.symbol, side, shares, price, total, cashAfter]);
        return { shares, total, cashAfter };
      }
      // SELL
      if (!h) throw new UserError(`You don't own any ${q.symbol}.`);
      // Selling (almost) the whole position by dollar amount: close it out instead of leaving dust.
      if (mode === 'dollars' && Math.abs(amount - h.shares * price) <= 0.01 + price * 0.0001) shares = h.shares;
      if (shares > h.shares + 1e-9) throw new UserError(`You only own ${shr(h.shares)} share(s) of ${q.symbol}.`);
      const all = Math.abs(shares - h.shares) < 1e-9;
      const total = round2(shares * price);
      const costPart = all ? h.cost_basis : round2(h.cost_basis * (shares / h.shares));
      const realized = round2(total - costPart);
      const cashAfter = round2(user.cash + total);
      await c.query('UPDATE users SET cash=$1 WHERE id=$2', [cashAfter, req.user.id]);
      if (all) await c.query('DELETE FROM holdings WHERE user_id=$1 AND symbol=$2', [req.user.id, q.symbol]);
      else await c.query('UPDATE holdings SET shares = shares - $1, cost_basis = cost_basis - $2 WHERE user_id=$3 AND symbol=$4', [shares, costPart, req.user.id, q.symbol]);
      await c.query('INSERT INTO transactions (user_id, symbol, side, shares, price, total, realized_pl, cash_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [req.user.id, q.symbol, side, shares, price, total, realized, cashAfter]);
      return { shares, total, cashAfter, realized };
    });
    const msg = side === 'BUY'
      ? `Bought ${shr(result.shares)} ${q.symbol} @ ${usd(price)} for ${usd(result.total)}. Cash left: ${usd(result.cashAfter)}.`
      : `Sold ${shr(result.shares)} ${q.symbol} @ ${usd(price)} for ${usd(result.total)} (realized ${sgnUsd(result.realized)}). Cash: ${usd(result.cashAfter)}.`;
    back({ ok: msg });
  } catch (e) {
    if (e instanceof UserError) return back({ err: e.message });
    next(e);
  }
});

app.get('/leaderboard', async (req, res, next) => {
  try {
    const { rows: users } = await pool.query('SELECT id, username, cash, starting_cash, created_at FROM users ORDER BY id');
    const { rows: holds } = await pool.query('SELECT user_id, symbol, shares, cost_basis FROM holdings');
    const q = await quotes.getQuotes(holds.map((h) => h.symbol));
    const byUser = new Map(users.map((u) => [u.id, { ...u, mv: 0, positions: 0 }]));
    for (const h of holds) {
      const u = byUser.get(h.user_id); if (!u) continue;
      const p = q[h.symbol] ? q[h.symbol].price : null;
      u.mv += p != null ? h.shares * p : h.cost_basis; u.positions++;
    }
    const board = [...byUser.values()].map((u) => ({ ...u, total: u.cash + u.mv, ret: ((u.cash + u.mv - u.starting_cash) / u.starting_cash) * 100 }))
      .sort((a, b) => b.total - a.total).slice(0, 100);
    res.send(layout(req, { title: 'Leaderboard', active: 'leaderboard', body: `
<h1>Leaderboard</h1>
<section class="card">${board.length ? `<div class="table-wrap"><table class="tbl lb">
<thead><tr><th>#</th><th>Trader</th><th class="r">Account value</th><th class="r">Return</th><th class="r hide-sm">Positions</th></tr></thead>
<tbody>${board.map((u, i) => `<tr class="${req.user && req.user.id === u.id ? 'me' : ''}"><td>${i < 3 ? ['🥇', '🥈', '🥉'][i] : i + 1}</td><td>${esc(u.username)}${req.user && req.user.id === u.id ? ' <span class="tag">you</span>' : ''}</td>
<td class="r">${usd(u.total)}</td><td class="r ${cls(u.ret)}">${pct(u.ret)}</td><td class="r hide-sm">${u.positions}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">No traders yet — <a href="/signup">be the first</a>.</div>'}
</section><p class="muted small">Ranked by total account value (cash + holdings at current prices). Everyone starts with ${usd(STARTING_CASH)}.</p>` }));
  } catch (e) { next(e); }
});

app.get('/account', requireUser, (req, res) => {
  const u = req.user;
  res.send(layout(req, { title: 'Account', active: 'account', body: `
<h1>Account</h1>
<section class="card"><h2>${esc(u.username)}</h2><p class="muted">Member since ${fmtTime(u.created_at)}</p>
<form method="post" action="/logout"><button class="btn ghost" type="submit">Log out</button></form></section>
<section class="card"><h2>Reset account</h2><p class="muted">Sell nothing, keep nothing: clears all holdings and transaction history and sets your cash back to ${usd(STARTING_CASH)}.</p>
<form method="post" action="/account/reset" class="stack narrow" data-confirm="Reset your account? All holdings and history will be erased.">
<label>Confirm with your password<input type="password" name="password" required autocomplete="current-password"></label>
<button class="btn warn" type="submit">Reset to ${usd(STARTING_CASH)}</button></form></section>
<section class="card"><h2>Change username</h2>
<form method="post" action="/account/username" class="stack narrow">
<label>New username<input name="username" value="${esc(u.username)}" required minlength="3" maxlength="20" pattern="${USERNAME_PATTERN}" title="${USERNAME_HELP}" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
<label>Current password<input type="password" name="password" required autocomplete="current-password"></label>
<button class="btn ghost" type="submit">Update username</button></form></section>
<section class="card"><h2>Change password</h2>
<form method="post" action="/account/password" class="stack narrow">
<label>Current password<input type="password" name="password" required autocomplete="current-password"></label>
<label>New password<input type="password" name="newpassword" required minlength="8" autocomplete="new-password"></label>
<button class="btn ghost" type="submit">Update password</button></form></section>
<section class="card danger"><h2>Delete account</h2><p class="muted">Permanently deletes your account and removes you from the leaderboard.</p>
<form method="post" action="/account/delete" class="stack narrow" data-confirm="Permanently delete your account? This cannot be undone.">
<label>Confirm with your password<input type="password" name="password" required autocomplete="current-password"></label>
<button class="btn danger" type="submit">Delete my account</button></form></section>` }));
});

async function checkPw(req) {
  const { rows } = await pool.query('SELECT pass_hash FROM users WHERE id=$1', [req.user.id]);
  return rows[0] && verifyPassword(String(req.body.password || ''), rows[0].pass_hash);
}
app.post('/account/reset', requireUser, async (req, res, next) => {
  try {
    if (!(await checkPw(req))) return res.redirect('/account' + qs({ err: 'Wrong password — account not reset.' }));
    await tx(async (c) => {
      await c.query('DELETE FROM holdings WHERE user_id=$1', [req.user.id]);
      await c.query('DELETE FROM transactions WHERE user_id=$1', [req.user.id]);
      await c.query('UPDATE users SET cash=$1, starting_cash=$1, resets = resets + 1 WHERE id=$2', [STARTING_CASH, req.user.id]);
      await c.query("INSERT INTO transactions (user_id, symbol, side, cash_after) VALUES ($1,'',$2,$3)", [req.user.id, 'RESET', STARTING_CASH]);
    });
    res.redirect('/portfolio' + qs({ ok: `Account reset. You have ${usd(STARTING_CASH)} to invest.` }));
  } catch (e) { next(e); }
});
app.post('/account/username', requireUser, async (req, res, next) => {
  try {
    const nu = normUsername(req.body.username);
    if (rateLimit('rename:' + req.user.id, 10, 3600e3)) return res.redirect('/account' + qs({ err: 'Too many username changes. Try again later.' }));
    if (!(await checkPw(req))) return res.redirect('/account' + qs({ err: 'Current password is wrong — username not changed.' }));
    if (!USERNAME_RE.test(nu)) return res.redirect('/account' + qs({ err: USERNAME_HELP + '.' }));
    if (nu === req.user.username) return res.redirect('/account' + qs({ err: 'That is already your username.' }));
    const { rows } = await pool.query('SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2', [nu, req.user.id]);
    if (rows[0]) return res.redirect('/account' + qs({ err: 'That username is taken.' }));
    try { await pool.query('UPDATE users SET username=$1 WHERE id=$2', [nu, req.user.id]); }
    catch (e) { if (e.code === '23505') return res.redirect('/account' + qs({ err: 'That username is taken.' })); throw e; }
    res.redirect('/account' + qs({ ok: 'Username changed to ' + nu + '.' }));
  } catch (e) { next(e); }
});

app.post('/account/password', requireUser, async (req, res, next) => {
  try {
    const np = String(req.body.newpassword || '');
    if (!(await checkPw(req))) return res.redirect('/account' + qs({ err: 'Current password is wrong.' }));
    if (np.length < 8 || np.length > 200) return res.redirect('/account' + qs({ err: 'New password must be at least 8 characters.' }));
    await pool.query('UPDATE users SET pass_hash=$1 WHERE id=$2', [hashPassword(np), req.user.id]);
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [req.user.id]);
    await createSession(res, req.user.id);
    res.redirect('/account' + qs({ ok: 'Password updated. Other sessions were signed out.' }));
  } catch (e) { next(e); }
});
app.post('/account/delete', requireUser, async (req, res, next) => {
  try {
    if (!(await checkPw(req))) return res.redirect('/account' + qs({ err: 'Wrong password — account not deleted.' }));
    await pool.query('DELETE FROM users WHERE id=$1', [req.user.id]);
    res.clearCookie('sid', { path: '/' });
    res.redirect('/' + qs({ ok: 'Your account was deleted.' }));
  } catch (e) { next(e); }
});

// ---------- JSON API (used by the frontend) ----------
app.get('/api/search', async (req, res) => {
  try { res.json(await quotes.search(String(req.query.q || '').slice(0, 40))); } catch { res.json([]); }
});
app.get('/api/quote/:sym', async (req, res) => {
  try { const q = await quotes.getQuote(req.params.sym); if (!q) return res.status(404).json({ error: 'not found' }); res.json(q); }
  catch { res.status(503).json({ error: 'unavailable' }); }
});
app.get('/api/chart/:sym', async (req, res) => {
  try { const c = await quotes.getChart(req.params.sym, String(req.query.range || '1mo')); if (!c) return res.status(404).json({ error: 'not found' }); res.set('Cache-Control', 'public, max-age=120'); res.json(c); }
  catch { res.status(503).json({ error: 'unavailable' }); }
});

app.use((req, res) => res.status(404).send(layout(req, { title: 'Not found', body: '<div class="card"><h1>Page not found</h1><p><a href="/">Go home</a></p></div>' })));
app.use((err, req, res, next) => {
  console.error('[error]', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  res.status(500).send(layout(req, { title: 'Error', body: '<div class="card"><h1>Something went wrong</h1><p class="muted">Please try again.</p></div>' }));
});

// periodic session cleanup
setInterval(() => pool.query('DELETE FROM sessions WHERE expires_at < now()').catch(() => {}), 3600e3).unref();

(async () => {
  for (let i = 1; ; i++) {
    try { await migrate(); break; } catch (e) {
      console.error(`[db] migrate attempt ${i} failed: ${e.message}`);
      if (i >= 10) process.exit(1);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`PaperTrade listening on :${PORT}`));
})();
