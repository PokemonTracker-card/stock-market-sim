'use strict';
const { Pool, types } = require('pg');
// Return NUMERIC as JS numbers (amounts are small; storage stays exact NUMERIC in Postgres).
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const url = process.env.DATABASE_URL;
const needsSsl = /sslmode=require/.test(url) || /\.render\.com|neon\.tech/.test(url);
const pool = new Pool({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : undefined, max: 5 });
pool.on('error', (e) => console.error('[pg] idle client error', e.message));

const STARTING_CASH = 2500;

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      pass_hash TEXT NOT NULL,
      cash NUMERIC(16,2) NOT NULL DEFAULT ${STARTING_CASH},
      starting_cash NUMERIC(16,2) NOT NULL DEFAULT ${STARTING_CASH},
      resets INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username));
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS holdings (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      name TEXT,
      shares NUMERIC(18,4) NOT NULL,
      cost_basis NUMERIC(16,2) NOT NULL,
      PRIMARY KEY (user_id, symbol)
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('BUY','SELL','RESET')),
      shares NUMERIC(18,4) NOT NULL DEFAULT 0,
      price NUMERIC(16,4) NOT NULL DEFAULT 0,
      total NUMERIC(16,2) NOT NULL DEFAULT 0,
      realized_pl NUMERIC(16,2),
      cash_after NUMERIC(16,2),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS tx_user_time ON transactions(user_id, created_at DESC);
  `);
}

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    throw e;
  } finally { c.release(); }
}

module.exports = { pool, migrate, tx, STARTING_CASH };
