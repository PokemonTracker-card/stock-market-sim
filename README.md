# PaperTrade — stock market simulator

Multi-user paper-trading site. Every new account starts with **$2,500.00** in virtual cash and can buy/sell real US stocks and ETFs at live (near-real-time) market prices.

## Features
- Sign up / log in (scrypt-hashed passwords, HttpOnly session cookie stored server-side in Postgres)
- Ticker search with autocomplete, quote page with price chart (1D–5Y), day/52-week range
- Market buy/sell orders by **share count or dollar amount**; **fractional shares** down to 0.0001
- Validation: can't spend more cash than you have, can't sell more than you own; trades run in a DB transaction with row locks
- Portfolio: cash, holdings (shares, avg cost, price, day change, market value, unrealized P/L $/%), total value, all-time P/L vs. $2,500, realized P/L
- Full transaction history, public leaderboard, account reset, password change, account deletion

## Prices
Quotes come from the Yahoo Finance chart endpoint (keyless, server-side) with a Stooq fallback, cached for ~20 s (`QUOTE_TTL_MS`). Orders re-fetch a quote no older than 15 s before filling. Exchange data may itself be delayed (up to ~15 min for some venues); outside market hours trades fill at the last close.

## Run locally
```
npm install
DATABASE_URL=postgres://... SESSION_SECRET=change-me node server.js
```
Env vars: `DATABASE_URL` (required), `SESSION_SECRET` (required in production), `PORT` (default 10000), `QUOTE_TTL_MS` (default 20000).

Deployed on Render (free web service + free Postgres).
