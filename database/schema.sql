PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  ref_code TEXT NOT NULL UNIQUE,
  referred_by INTEGER REFERENCES users(id),
  is_verified INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  block_reason TEXT,
  upi_id TEXT,
  payment_method TEXT,
  payment_number TEXT,
  admin_note TEXT,
  tags TEXT,
  lang TEXT NOT NULL DEFAULT 'en',
  bot_blocked INTEGER NOT NULL DEFAULT 0,
  current_streak INTEGER NOT NULL DEFAULT 0,
  longest_streak INTEGER NOT NULL DEFAULT 0,
  last_checkin_date TEXT,
  highest_rank_key TEXT,
  state TEXT,
  state_data TEXT,
  last_membership_check INTEGER NOT NULL DEFAULT 0,
  is_flagged INTEGER NOT NULL DEFAULT 0,
  flag_reason TEXT,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  CHECK (referred_by IS NULL OR referred_by <> id)
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at);
CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active_at);

CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL REFERENCES users(id),
  referred_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'rejected')),
  reward_units INTEGER NOT NULL DEFAULT 0,
  commission_units INTEGER NOT NULL DEFAULT 0,
  upline_id INTEGER REFERENCES users(id),
  rejection_reason TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  CHECK (referrer_id <> referred_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);
CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(status);
CREATE INDEX IF NOT EXISTS idx_referrals_created ON referrals(created_at);

CREATE TABLE IF NOT EXISTS wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_units INTEGER NOT NULL DEFAULT 0 CHECK (balance_units >= 0),
  reserved_units INTEGER NOT NULL DEFAULT 0 CHECK (reserved_units >= 0),
  total_earned_units INTEGER NOT NULL DEFAULT 0,
  total_commission_units INTEGER NOT NULL DEFAULT 0,
  total_withdrawn_units INTEGER NOT NULL DEFAULT 0,
  debt_units INTEGER NOT NULL DEFAULT 0 CHECK (debt_units >= 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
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

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  coins_units INTEGER NOT NULL CHECK (coins_units > 0),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  coins_per_rupee REAL NOT NULL,
  upi_id TEXT NOT NULL DEFAULT '',
  payment_method TEXT,
  payment_number TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'rejected', 'cancelled')),
  payment_ref TEXT,
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_created ON withdrawals(created_at DESC);

CREATE TABLE IF NOT EXISTS bot_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  backup_codes_hash TEXT,
  last_login_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  category TEXT NOT NULL,
  target TEXT,
  details TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_logs_created ON admin_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_logs_category ON admin_logs(category, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expired INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);

CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_html TEXT NOT NULL,
  audience TEXT NOT NULL,
  filter_json TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'completed', 'failed', 'cancelled')),
  total_targets INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_broadcasts_created ON broadcasts(created_at DESC);

CREATE TABLE IF NOT EXISTS promo_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'referral_multiplier' CHECK (type IN ('referral_multiplier')),
  multiplier REAL NOT NULL DEFAULT 1.0 CHECK (multiplier >= 1.0 AND multiplier <= 20.0),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_promo_events_window ON promo_events(active, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  title_bn TEXT,
  description TEXT NOT NULL,
  description_bn TEXT,
  task_type TEXT NOT NULL CHECK (task_type IN ('channel', 'link')),
  target_url TEXT NOT NULL,
  channel_id TEXT,
  reward_units INTEGER NOT NULL CHECK (reward_units > 0),
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_active ON tasks(active, sort_order, id);

CREATE TABLE IF NOT EXISTS task_completions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reward_units INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  UNIQUE(task_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_task_completions_user ON task_completions(user_id, completed_at DESC);

CREATE TABLE IF NOT EXISTS daily_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_date TEXT NOT NULL,
  streak INTEGER NOT NULL DEFAULT 1,
  reward_units INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, claim_date)
);

CREATE INDEX IF NOT EXISTS idx_daily_claims_user ON daily_claims(user_id, claim_date DESC);

CREATE TABLE IF NOT EXISTS referral_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL,
  reason TEXT,
  user_id INTEGER,
  referrer_id INTEGER,
  ref_code TEXT,
  payload TEXT,
  source TEXT,
  details TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_referral_logs_created ON referral_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_referral_logs_reason ON referral_logs(reason, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_referral_logs_user ON referral_logs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS stars_orders (
  order_id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  channel_id TEXT NOT NULL,
  channel_username TEXT,
  channel_title TEXT,
  channel_invite_url TEXT,
  target_joins INTEGER NOT NULL CHECK (target_joins > 0),
  stars_amount INTEGER NOT NULL CHECK (stars_amount > 0),
  reward_units_per_join INTEGER NOT NULL CHECK (reward_units_per_join >= 0),
  package_label TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending',
    'paid',
    'paid_needs_attention',
    'refunded',
    'failed',
    'cancelled'
  )),
  telegram_payment_charge_id TEXT UNIQUE,
  provider_payment_charge_id TEXT,
  campaign_id INTEGER,
  error_note TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  refunded_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_stars_orders_owner ON stars_orders(owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stars_orders_status ON stars_orders(status, created_at DESC);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT UNIQUE REFERENCES stars_orders(order_id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  channel_id TEXT NOT NULL,
  channel_username TEXT,
  channel_title TEXT,
  channel_invite_url TEXT,
  target_joins INTEGER NOT NULL CHECK (target_joins > 0),
  delivered_joins INTEGER NOT NULL DEFAULT 0 CHECK (delivered_joins >= 0),
  replacement_slots INTEGER NOT NULL DEFAULT 0 CHECK (replacement_slots >= 0),
  stars_paid INTEGER NOT NULL DEFAULT 0,
  reward_units_per_join INTEGER NOT NULL CHECK (reward_units_per_join >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (
    'pending_review',
    'active',
    'paused',
    'completed',
    'cancelled',
    'rejected',
    'flagged'
  )),
  flagged_reason TEXT,
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_active_channel
  ON campaigns(channel_id)
  WHERE status IN ('pending_review', 'active', 'paused');
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_campaigns_owner ON campaigns(owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS campaign_joins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  reward_units INTEGER NOT NULL DEFAULT 0,
  debt_units INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'left', 'reversed')),
  verified_at INTEGER NOT NULL,
  retention_checked_at INTEGER,
  left_at INTEGER,
  note TEXT,
  UNIQUE(user_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_campaign_joins_campaign ON campaign_joins(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_campaign_joins_retention ON campaign_joins(status, retention_checked_at, verified_at);

