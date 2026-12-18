'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'bot.sqlite');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

let dbInstance = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const htaccessPath = path.join(DATA_DIR, '.htaccess');
  if (!fs.existsSync(htaccessPath)) {
    fs.writeFileSync(htaccessPath, 'Order deny,allow\nDeny from all\n', 'utf8');
  }
  const backupsDir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }
}

function addColumnIfMissing(db, table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function migrateTransactionsCheckConstraint(db) {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transactions'`)
    .get();
  if (!row || !row.sql) return;
  if (
    row.sql.includes("'daily_bonus'") &&
    row.sql.includes("'task_reward'") &&
    row.sql.includes("'rank_bonus'") &&
    row.sql.includes("'channel_task_reward'") &&
    row.sql.includes("'channel_task_clawback'")
  ) {
    return;
  }

  db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TRIGGER IF EXISTS trg_transactions_no_update;
      DROP TRIGGER IF EXISTS trg_transactions_no_delete;
      CREATE TABLE transactions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        type TEXT NOT NULL CHECK (type IN (
          'referral_reward',
          'commission',
          'withdrawal_reserve',
          'withdrawal_refund',
          'admin_credit',
          'admin_debit',
          'daily_bonus',
          'task_reward',
          'rank_bonus',
          'channel_task_reward',
          'channel_task_clawback'
        )),
        amount_units INTEGER NOT NULL,
        balance_after_units INTEGER NOT NULL,
        ref_type TEXT,
        ref_id TEXT,
        source_user_id INTEGER REFERENCES users(id),
        note TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO transactions_new (
        id, user_id, type, amount_units, balance_after_units, ref_type, ref_id, source_user_id, note, created_at
      )
      SELECT
        id, user_id, type, amount_units, balance_after_units, ref_type, ref_id, source_user_id, note, created_at
      FROM transactions;
      DROP TABLE transactions;
      ALTER TABLE transactions_new RENAME TO transactions;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_idempotent
        ON transactions(user_id, type, ref_type, ref_id)
        WHERE ref_type IS NOT NULL AND ref_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tx_type ON transactions(type, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tx_created ON transactions(created_at DESC);
      CREATE TRIGGER IF NOT EXISTS trg_transactions_no_update
      BEFORE UPDATE ON transactions
      BEGIN
        SELECT RAISE(ABORT, 'Transactions ledger is immutable: UPDATE is forbidden');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_transactions_no_delete
      BEFORE DELETE ON transactions
      BEGIN
        SELECT RAISE(ABORT, 'Transactions ledger is immutable: DELETE is forbidden');
      END;
      COMMIT;
    `);
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {
      // ignore
    }
    throw err;
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function runMigrations(db) {
  // Users columns
  addColumnIfMissing(db, 'users', 'payment_method', 'payment_method TEXT');
  addColumnIfMissing(db, 'users', 'payment_number', 'payment_number TEXT');
  addColumnIfMissing(db, 'users', 'admin_note', 'admin_note TEXT');
  addColumnIfMissing(db, 'users', 'tags', 'tags TEXT');
  addColumnIfMissing(db, 'users', 'lang', "lang TEXT NOT NULL DEFAULT 'en'");
  addColumnIfMissing(db, 'users', 'bot_blocked', 'bot_blocked INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'current_streak', 'current_streak INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'longest_streak', 'longest_streak INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'last_checkin_date', 'last_checkin_date TEXT');
  addColumnIfMissing(db, 'users', 'highest_rank_key', 'highest_rank_key TEXT');
  addColumnIfMissing(db, 'users', 'is_flagged', 'is_flagged INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'flag_reason', 'flag_reason TEXT');

  // Referrals columns
  addColumnIfMissing(db, 'referrals', 'rejection_reason', 'rejection_reason TEXT');

  // Wallets columns
  addColumnIfMissing(db, 'wallets', 'debt_units', 'debt_units INTEGER NOT NULL DEFAULT 0');

  // Withdrawals columns
  addColumnIfMissing(db, 'withdrawals', 'payment_method', 'payment_method TEXT');
  addColumnIfMissing(db, 'withdrawals', 'payment_number', 'payment_number TEXT');

  // Admins columns (2FA)
  addColumnIfMissing(db, 'admins', 'totp_secret', 'totp_secret TEXT');
  addColumnIfMissing(db, 'admins', 'totp_enabled', 'totp_enabled INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'admins', 'backup_codes_hash', 'backup_codes_hash TEXT');

  // Expand transactions type CHECK constraint cleanly on existing databases
  migrateTransactionsCheckConstraint(db);
}

function initDb(customPath) {
  if (dbInstance) {
    return dbInstance;
  }
  ensureDataDir();
  const targetPath = customPath || DB_PATH;
  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);
  runMigrations(db);

  dbInstance = db;
  return dbInstance;
}

function getDb() {
  if (!dbInstance) {
    return initDb();
  }
  return dbInstance;
}

function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.pragma('wal_checkpoint(TRUNCATE)');
    } catch (_) {
      // ignore checkpoint errors on close
    }
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * Run a synchronous function inside a SQLite BEGIN IMMEDIATE transaction.
 * Supports nested calls cleanly using SAVEPOINT if already in a transaction.
 */
function runImmediate(fn) {
  const db = getDb();
  if (db.inTransaction) {
    return fn(db);
  }
  const txn = db.transaction(fn);
  return txn.immediate(db);
}

module.exports = {
  DATA_DIR,
  DB_PATH,
  ensureDataDir,
  initDb,
  getDb,
  closeDb,
  runImmediate,
};
