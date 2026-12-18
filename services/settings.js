'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDb, runImmediate } = require('../database/db');
const { encryptSecret, decryptSecret, maskToken } = require('./secrets');
const { coinsToUnits, formatCoins, unitsToPoisha, formatBdt, calculateCommissionUnits } = require('./money');

const DEFAULTS_PATH = path.join(__dirname, '..', 'config', 'defaults.json');
const SECRET_KEYS = new Set(['bot_token', 'webhook_secret']);

let defaultsCache = null;
let settingsCache = null;

function getDefaults() {
  if (!defaultsCache) {
    defaultsCache = JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8'));
  }
  return defaultsCache;
}

function seedDefaults() {
  const db = getDb();
  const defaults = getDefaults();
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, ?, ?)`
  );

  const updateStmt = db.prepare(
    `UPDATE bot_settings SET value = ?, updated_at = ? WHERE key = ?`
  );

  runImmediate(() => {
    for (const [k, v] of Object.entries(defaults.settings)) {
      const isSecret = SECRET_KEYS.has(k) ? 1 : 0;
      let val = String(v);
      if (k === 'webhook_secret' && !val) {
        val = encryptSecret(crypto.randomBytes(24).toString('hex'));
      } else if (isSecret && val) {
        val = encryptSecret(val);
      }
      insert.run(k, val, isSecret, now);
    }
    for (const [k, v] of Object.entries(defaults.texts)) {
      insert.run(k, String(v), 0, now);
      // Migrate unedited legacy INR/UPI default texts to BDT/bKash/Nagad/Rocket
      const existing = db.prepare(`SELECT value FROM bot_settings WHERE key = ?`).get(k);
      if (
        existing &&
        (existing.value.includes('UPI ID') ||
          existing.value.includes('₹') ||
          existing.value.includes('rupee') ||
          existing.value.includes('reward_inr'))
      ) {
        updateStmt.run(String(v), now, k);
      }
    }
    if (defaults.texts_bn) {
      for (const [k, v] of Object.entries(defaults.texts_bn)) {
        insert.run(`${k}_bn`, String(v), 0, now);
      }
    }
  });
  invalidateSettingsCache();
}

function loadCache() {
  const db = getDb();
  const rows = db.prepare(`SELECT key, value, is_secret FROM bot_settings`).all();
  const map = {};
  for (const row of rows) {
    if (row.is_secret) {
      map[row.key] = decryptSecret(row.value);
    } else {
      map[row.key] = row.value;
    }
  }
  if (!map.webhook_secret) {
    const secret = crypto.randomBytes(24).toString('hex');
    db.prepare(
      `INSERT OR REPLACE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, 1, ?)`
    ).run('webhook_secret', encryptSecret(secret), Date.now());
    map.webhook_secret = secret;
  }
  settingsCache = map;
  return settingsCache;
}

function invalidateSettingsCache() {
  settingsCache = null;
}

function getAllRawSettings() {
  if (!settingsCache) {
    return loadCache();
  }
  return settingsCache;
}

function getSetting(key, fallback = '') {
  const all = getAllRawSettings();
  return all[key] !== undefined ? all[key] : fallback;
}

function getNumericSetting(key, fallback = 0) {
  const val = Number(getSetting(key, fallback));
  return Number.isFinite(val) ? val : fallback;
}

function getBoolSetting(key, fallback = false) {
  const val = getSetting(key, fallback ? 'true' : 'false');
  return val === 'true' || val === '1';
}

function parseChannelLink(rawLink, manualChannelId = '') {
  const input = String(rawLink || '').trim();
  const manualId = String(manualChannelId || '').trim();

  if (!input && !manualId) {
    return { channel_username: '', channel_invite_url: '' };
  }

  const privateMatch = input.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(\+[A-Za-z0-9_-]+|joinchat\/[A-Za-z0-9_-]+)\/?$/i);
  if (privateMatch) {
    const inviteUrl = `https://t.me/${privateMatch[1]}`;
    if (manualId && !/^-100\d{5,}$/.test(manualId)) {
      throw new Error('Private channel ID must start with -100 followed by digits.');
    }
    return {
      channel_username: manualId || '',
      channel_invite_url: inviteUrl,
    };
  }

  const publicMatch = input.match(/^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i);
  if (publicMatch) {
    const uname = publicMatch[1];
    return {
      channel_username: `@${uname}`,
      channel_invite_url: `https://t.me/${uname}`,
    };
  }

  if (/^-100\d{5,}$/.test(input)) {
    return {
      channel_username: input,
      channel_invite_url: '',
    };
  }

  throw new Error('Invalid channel link. Use @channel, https://t.me/channel, or a private invite link https://t.me/+...');
}

function normalizeRequiredChannelEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('Each required channel must be an object.');
  }
  const rawLink = String(entry.link || entry.invite_url || entry.channel_link || entry.chat_id || '').trim();
  const rawId = String(entry.chat_id || entry.channel_id || '').trim();
  const label = String(entry.label || '').trim().slice(0, 60);

  if (!rawLink && !rawId) return null;

  let parsed = { channel_username: '', channel_invite_url: '' };
  if (rawLink) {
    parsed = parseChannelLink(rawLink, rawId);
  } else if (/^-100\d{5,}$/.test(rawId) || /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(rawId)) {
    parsed = parseChannelLink(rawId, rawId);
  } else {
    throw new Error(`Invalid required channel ID: ${rawId}`);
  }

  const chatId = (parsed.channel_username || rawId).trim();
  const inviteUrl = (parsed.channel_invite_url || (entry.invite_url ? String(entry.invite_url).trim() : '')).trim();
  if (!chatId) {
    throw new Error('Private invite links require a numeric Channel ID (-100...).');
  }
  return {
    chat_id: chatId,
    invite_url: inviteUrl,
    label: label || (!chatId.startsWith('-100') ? chatId : 'Required Channel'),
  };
}

function parseRequiredChannelsInput(input) {
  let list = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        list = JSON.parse(trimmed);
      } catch (_) {
        throw new Error('Invalid required channels JSON.');
      }
    } else {
      // Allow newline-separated entries: link or link|chat_id|label
      list = trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const parts = line.split('|').map((s) => s.trim());
          return {
            link: parts[0] || '',
            chat_id: parts[1] || '',
            label: parts[2] || '',
          };
        });
    }
  }
  if (!Array.isArray(list)) {
    throw new Error('Required channels must be a list.');
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const norm = normalizeRequiredChannelEntry(item);
    if (!norm) continue;
    const key = norm.chat_id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  if (out.length > 10) {
    throw new Error('Maximum 10 required channels are supported.');
  }
  return out;
}

function getRequiredChannels() {
  const raw = getAllRawSettings();
  const primaryId = String(raw.channel_username || '').trim();
  const primaryUrl = String(raw.channel_invite_url || '').trim();
  const out = [];
  const seen = new Set();

  if (primaryId) {
    seen.add(primaryId.toLowerCase());
    out.push({
      chat_id: primaryId,
      invite_url: primaryUrl || (!primaryId.startsWith('-100') ? `https://t.me/${primaryId.replace(/^@/, '')}` : ''),
      label: !primaryId.startsWith('-100') ? primaryId : 'Main Channel',
    });
  }

  try {
    const extra = JSON.parse(raw.required_channels_json || '[]');
    if (Array.isArray(extra)) {
      for (const item of extra) {
        if (!item || !item.chat_id) continue;
        const cid = String(item.chat_id).trim();
        if (!cid) continue;
        const key = cid.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          chat_id: cid,
          invite_url: String(item.invite_url || '').trim() || (!cid.startsWith('-100') ? `https://t.me/${cid.replace(/^@/, '')}` : ''),
          label: String(item.label || '').trim() || (!cid.startsWith('-100') ? cid : 'Required Channel'),
        });
      }
    }
  } catch (_) {
    // ignore malformed json
  }
  return out;
}

function getStarsPackages() {
  const raw = getSetting('stars_packages', '[]');
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed
        .map((p) => ({
          joins: Math.max(1, Math.floor(Number(p.joins))),
          discount_pct: Math.min(90, Math.max(0, Number(p.discount_pct || 0))),
        }))
        .filter((p) => Number.isFinite(p.joins) && p.joins > 0)
        .sort((a, b) => a.joins - b.joins);
    }
  } catch (_) {
    // fallback
  }
  return [
    { joins: 100, discount_pct: 0 },
    { joins: 500, discount_pct: 5 },
    { joins: 1000, discount_pct: 10 },
    { joins: 5000, discount_pct: 15 },
  ];
}

function normalizeSupportContact(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (/^(?:t\.me|telegram\.me)\//i.test(val)) return `https://${val}`;
  const cleaned = val.startsWith('@') ? val : `@${val}`;
  if (!/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(cleaned)) {
    throw new Error('Support contact must be a @username or https:// URL.');
  }
  return cleaned;
}

function getSupportUrl(supportContact) {
  const val = String(supportContact || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (val.startsWith('@')) return `https://t.me/${val.slice(1)}`;
  return `https://t.me/${val}`;
}

function normalizeIp(ip) {
  const s = String(ip || '').trim();
  if (s.startsWith('::ffff:')) return s.slice(7);
  return s;
}

function parseAllowlist(raw) {
  return String(raw || '')
    .split(',')
    .map((x) => normalizeIp(x))
    .filter(Boolean);
}

function isIpAllowed(clientIp) {
  const list = parseAllowlist(getSetting('admin_ip_allowlist', ''));
  if (list.length === 0) return true;
  const norm = normalizeIp(clientIp);
  if (norm === '127.0.0.1' || norm === '::1') return true;
  return list.some((entry) => {
    if (entry.endsWith('*')) {
      return norm.startsWith(entry.slice(0, -1));
    }
    return norm === entry;
  });
}

function validateCoinNumber(raw, label, { allowZero = true } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1000000 || (!allowZero && n <= 0)) {
    throw new Error(`${label} must be a valid non-negative number.`);
  }
  if (Math.round(n * 10000) !== Number((n * 10000).toFixed(6))) {
    throw new Error(`${label} supports up to 4 decimal places.`);
  }
  return String(Number(n.toFixed(4)));
}

function validateAndNormalizeSettings(payload) {
  const current = getAllRawSettings();
  const updates = {};

  if (payload.bot_token !== undefined) {
    const tok = String(payload.bot_token).trim();
    if (tok !== '') {
      if (!/^\d{6,15}:[A-Za-z0-9_-]{35,}$/.test(tok)) {
        throw new Error('Invalid bot token format. Expected digits:35+ characters.');
      }
      updates.bot_token = tok;
    }
  }

  if (payload.bot_username !== undefined) {
    const uname = String(payload.bot_username).trim().replace(/^@/, '');
    if (uname && !/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(uname)) {
      throw new Error('Invalid bot username.');
    }
    updates.bot_username = uname;
  }

  if (payload.bot_enabled !== undefined) {
    updates.bot_enabled = payload.bot_enabled === true || payload.bot_enabled === 'true' ? 'true' : 'false';
  }

  if (payload.bot_mode !== undefined) {
    const mode = String(payload.bot_mode).trim().toLowerCase();
    if (mode !== 'polling' && mode !== 'webhook') {
      throw new Error('Connection mode must be polling or webhook.');
    }
    updates.bot_mode = mode;
  }

  if (payload.webhook_url !== undefined) {
    const url = String(payload.webhook_url).trim().replace(/\/+$/, '');
    if (url && !/^https:\/\/.+/i.test(url)) {
      throw new Error('Webhook public URL must start with https://');
    }
    updates.webhook_url = url;
  }

  if (payload.miniapp_url !== undefined) {
    const url = String(payload.miniapp_url).trim().replace(/\/+$/, '');
    if (url && !/^https:\/\/.+/i.test(url)) {
      throw new Error('Mini App URL must start with https://');
    }
    updates.miniapp_url = url;
  }

  const effectiveMode = updates.bot_mode ?? current.bot_mode;
  const effectiveWebhookUrl = updates.webhook_url ?? current.webhook_url;
  if (effectiveMode === 'webhook' && !effectiveWebhookUrl) {
    throw new Error('Webhook public URL is required when using webhook mode.');
  }

  if (payload.channel_link !== undefined || payload.channel_id !== undefined) {
    const link = payload.channel_link !== undefined ? payload.channel_link : (current.channel_invite_url || current.channel_username);
    const cid = payload.channel_id !== undefined ? payload.channel_id : (current.channel_username && current.channel_username.startsWith('-100') ? current.channel_username : '');
    const parsed = parseChannelLink(link, cid);
    updates.channel_username = parsed.channel_username;
    updates.channel_invite_url = parsed.channel_invite_url;
  }

  if (payload.required_channels !== undefined || payload.required_channels_json !== undefined) {
    const rawChannels = payload.required_channels !== undefined ? payload.required_channels : payload.required_channels_json;
    const normalized = parseRequiredChannelsInput(rawChannels);
    updates.required_channels_json = JSON.stringify(normalized);
  }

  if (payload.support_username !== undefined) {
    updates.support_username = normalizeSupportContact(payload.support_username);
  }

  if (payload.referral_reward !== undefined) {
    updates.referral_reward = validateCoinNumber(payload.referral_reward, 'Referral reward');
  }

  if (payload.commission_percent !== undefined) {
    const n = Number(payload.commission_percent);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error('Lifetime commission % must be between 0 and 100.');
    }
    updates.commission_percent = String(Number(n.toFixed(2)));
  }

  const rawCoinsPerTaka = payload.coins_per_taka !== undefined ? payload.coins_per_taka : payload.coins_per_rupee;
  if (rawCoinsPerTaka !== undefined) {
    updates.coins_per_rupee = validateCoinNumber(rawCoinsPerTaka, 'Coins per Taka', { allowZero: false });
  }

  const nextMin =
    payload.min_withdrawal !== undefined
      ? Number(payload.min_withdrawal)
      : Number(current.min_withdrawal || 25);
  const nextMax =
    payload.max_withdrawal !== undefined
      ? Number(payload.max_withdrawal)
      : Number(current.max_withdrawal || 1000);

  if (payload.min_withdrawal !== undefined) {
    if (!Number.isInteger(nextMin) || nextMin < 1) {
      throw new Error('Minimum withdrawal (৳) must be a whole number >= 1.');
    }
    updates.min_withdrawal = String(nextMin);
  }

  if (payload.max_withdrawal !== undefined || payload.min_withdrawal !== undefined) {
    if (!Number.isInteger(nextMax) || nextMax < nextMin) {
      throw new Error('Maximum withdrawal (৳) must be a whole number >= minimum withdrawal.');
    }
    if (payload.max_withdrawal !== undefined) {
      updates.max_withdrawal = String(nextMax);
    }
  }

  if (payload.daily_withdrawal_limit_per_user !== undefined) {
    const n = Number(payload.daily_withdrawal_limit_per_user);
    if (!Number.isInteger(n) || n < 0 || n > 10000000) {
      throw new Error('Daily withdrawal limit (৳) must be a whole number >= 0 (0 = off).');
    }
    updates.daily_withdrawal_limit_per_user = String(n);
  }

  if (payload.max_pending_withdrawals_per_user !== undefined) {
    const n = Number(payload.max_pending_withdrawals_per_user);
    if (!Number.isInteger(n) || n < 0 || n > 1000) {
      throw new Error('Max pending withdrawals must be a whole number >= 0 (0 = unlimited).');
    }
    updates.max_pending_withdrawals_per_user = String(n);
  }

  if (payload.membership_recheck_minutes !== undefined) {
    const n = Number(payload.membership_recheck_minutes);
    if (!Number.isInteger(n) || n < 0 || n > 1440) {
      throw new Error('Membership recheck interval must be between 0 and 1440 minutes.');
    }
    updates.membership_recheck_minutes = String(n);
  }

  if (payload.suspicious_burst_per_hour !== undefined) {
    const n = Number(payload.suspicious_burst_per_hour);
    if (!Number.isInteger(n) || n < 1 || n > 100000) {
      throw new Error('Suspicious referrals per hour threshold must be between 1 and 100,000.');
    }
    updates.suspicious_burst_per_hour = String(n);
  }

  if (payload.admin_telegram_id !== undefined) {
    const tid = String(payload.admin_telegram_id || '').trim();
    if (tid && !/^\d{5,20}$/.test(tid)) {
      throw new Error('Admin Telegram ID must be a numeric user ID.');
    }
    updates.admin_telegram_id = tid;
  }

  if (payload.admin_ip_allowlist !== undefined) {
    const cleaned = parseAllowlist(payload.admin_ip_allowlist);
    for (const item of cleaned) {
      if (!/^[0-9a-fA-F.:*]+$/.test(item)) {
        throw new Error(`Invalid IP allowlist entry: ${item}`);
      }
    }
    updates.admin_ip_allowlist = cleaned.join(', ');
  }

  if (payload.daily_bonus_coins !== undefined) {
    updates.daily_bonus_coins = validateCoinNumber(payload.daily_bonus_coins, 'Daily bonus coins');
  }
  if (payload.daily_streak_bonus_coins !== undefined) {
    updates.daily_streak_bonus_coins = validateCoinNumber(
      payload.daily_streak_bonus_coins,
      'Daily streak bonus coins'
    );
  }

  const nextBronze =
    payload.rank_bronze_min !== undefined
      ? Number(payload.rank_bronze_min)
      : Number(current.rank_bronze_min || 10);
  const nextSilver =
    payload.rank_silver_min !== undefined
      ? Number(payload.rank_silver_min)
      : Number(current.rank_silver_min || 50);
  const nextGold =
    payload.rank_gold_min !== undefined
      ? Number(payload.rank_gold_min)
      : Number(current.rank_gold_min || 100);

  if (
    payload.rank_bronze_min !== undefined ||
    payload.rank_silver_min !== undefined ||
    payload.rank_gold_min !== undefined
  ) {
    if (
      !Number.isInteger(nextBronze) ||
      nextBronze < 1 ||
      !Number.isInteger(nextSilver) ||
      nextSilver < nextBronze ||
      !Number.isInteger(nextGold) ||
      nextGold < nextSilver
    ) {
      throw new Error('Rank thresholds must be whole numbers with Bronze <= Silver <= Gold.');
    }
    if (payload.rank_bronze_min !== undefined) updates.rank_bronze_min = String(nextBronze);
    if (payload.rank_silver_min !== undefined) updates.rank_silver_min = String(nextSilver);
    if (payload.rank_gold_min !== undefined) updates.rank_gold_min = String(nextGold);
  }

  if (payload.rank_bronze_bonus !== undefined) {
    updates.rank_bronze_bonus = validateCoinNumber(payload.rank_bronze_bonus, 'Bronze rank bonus');
  }
  if (payload.rank_silver_bonus !== undefined) {
    updates.rank_silver_bonus = validateCoinNumber(payload.rank_silver_bonus, 'Silver rank bonus');
  }
  if (payload.rank_gold_bonus !== undefined) {
    updates.rank_gold_bonus = validateCoinNumber(payload.rank_gold_bonus, 'Gold rank bonus');
  }

  if (payload.default_referrer_user_id !== undefined) {
    const refUid = String(payload.default_referrer_user_id || '').trim();
    if (refUid && !/^\d{1,20}$/.test(refUid)) {
      throw new Error('Official referrer User ID must be a numeric ID.');
    }
    updates.default_referrer_user_id = refUid;
  }

  if (payload.require_verified_referrer !== undefined) {
    updates.require_verified_referrer =
      payload.require_verified_referrer === true || payload.require_verified_referrer === 'true' ? 'true' : 'false';
  }

  if (payload.stars_enabled !== undefined) {
    updates.stars_enabled =
      payload.stars_enabled === true || payload.stars_enabled === 'true' ? 'true' : 'false';
  }

  if (payload.stars_per_join !== undefined) {
    const n = Number(payload.stars_per_join);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new Error('Stars per join must be a whole number between 1 and 1000.');
    }
    updates.stars_per_join = String(n);
  }

  if (payload.reward_coins_per_join !== undefined) {
    updates.reward_coins_per_join = validateCoinNumber(
      payload.reward_coins_per_join,
      'User reward coins per join',
      { allowZero: false }
    );
  }

  const nextStarsMin =
    payload.min_users !== undefined ? Number(payload.min_users) : Number(current.min_users || 20);
  const nextStarsMax =
    payload.max_users !== undefined ? Number(payload.max_users) : Number(current.max_users || 10000);

  if (payload.min_users !== undefined) {
    if (!Number.isInteger(nextStarsMin) || nextStarsMin < 1 || nextStarsMin > 100000) {
      throw new Error('Minimum promoted joins must be a whole number >= 1.');
    }
    updates.min_users = String(nextStarsMin);
  }
  if (payload.max_users !== undefined || payload.min_users !== undefined) {
    if (!Number.isInteger(nextStarsMax) || nextStarsMax < nextStarsMin || nextStarsMax > 1000000) {
      throw new Error('Maximum promoted joins must be a whole number >= minimum joins.');
    }
    if (payload.max_users !== undefined) {
      updates.max_users = String(nextStarsMax);
    }
  }

  if (payload.stars_packages !== undefined) {
    let list = payload.stars_packages;
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list);
      } catch (_) {
        throw new Error('Stars packages must be valid JSON.');
      }
    }
    if (!Array.isArray(list) || list.length === 0 || list.length > 10) {
      throw new Error('Provide between 1 and 10 Stars packages.');
    }
    const cleanPkgs = list.map((p) => {
      const joins = Number(p?.joins);
      const disc = Number(p?.discount_pct ?? 0);
      if (!Number.isInteger(joins) || joins < 1 || joins > 1000000) {
        throw new Error('Each package joins count must be a positive whole number.');
      }
      if (!Number.isFinite(disc) || disc < 0 || disc > 90) {
        throw new Error('Each package discount % must be between 0 and 90.');
      }
      return { joins, discount_pct: Number(disc.toFixed(2)) };
    });
    cleanPkgs.sort((a, b) => a.joins - b.joins);
    updates.stars_packages = JSON.stringify(cleanPkgs);
  }

  if (payload.require_campaign_approval !== undefined) {
    updates.require_campaign_approval =
      payload.require_campaign_approval === true || payload.require_campaign_approval === 'true'
        ? 'true'
        : 'false';
  }

  if (payload.retention_days !== undefined) {
    const n = Number(payload.retention_days);
    if (!Number.isInteger(n) || n < 0 || n > 90) {
      throw new Error('Retention check days must be between 0 and 90.');
    }
    updates.retention_days = String(n);
  }

  if (payload.daily_channel_task_cap !== undefined) {
    const n = Number(payload.daily_channel_task_cap);
    if (!Number.isInteger(n) || n < 0 || n > 500) {
      throw new Error('Daily channel task cap must be between 0 and 500 (0 = unlimited).');
    }
    updates.daily_channel_task_cap = String(n);
  }

  if (payload.stars_to_taka_estimate !== undefined) {
    const n = Number(payload.stars_to_taka_estimate);
    if (!Number.isFinite(n) || n <= 0 || n > 1000) {
      throw new Error('Estimated BDT per Star must be greater than 0.');
    }
    updates.stars_to_taka_estimate = String(Number(n.toFixed(4)));
  }

  return updates;
}

function saveSettings(updates) {
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, ?, ?)`
  );

  runImmediate(() => {
    for (const [k, v] of Object.entries(updates)) {
      const isSecret = SECRET_KEYS.has(k) ? 1 : 0;
      const stored = isSecret ? encryptSecret(v) : String(v);
      stmt.run(k, stored, isSecret, now);
    }
  });

  invalidateSettingsCache();
}

function getSafeSettingsForClient() {
  const raw = getAllRawSettings();
  const token = raw.bot_token || '';
  return {
    has_bot_token: Boolean(token),
    bot_token_hint: token ? maskToken(token) : '',
    bot_username: raw.bot_username || '',
    bot_enabled: raw.bot_enabled === 'true',
    bot_mode: raw.bot_mode || 'polling',
    webhook_url: raw.webhook_url || '',
    miniapp_url: raw.miniapp_url || '',
    channel_username: raw.channel_username || '',
    channel_invite_url: raw.channel_invite_url || '',
    channel_link: raw.channel_invite_url || raw.channel_username || '',
    channel_id: raw.channel_username && raw.channel_username.startsWith('-100') ? raw.channel_username : '',
    support_username: raw.support_username || '',
    referral_reward: Number(raw.referral_reward ?? 25),
    commission_percent: Number(raw.commission_percent ?? 10),
    coins_per_taka: Number(raw.coins_per_rupee ?? 100),
    coins_per_rupee: Number(raw.coins_per_rupee ?? 100),
    min_withdrawal: Number(raw.min_withdrawal ?? 25),
    max_withdrawal: Number(raw.max_withdrawal ?? 1000),
    daily_withdrawal_limit_per_user: Number(raw.daily_withdrawal_limit_per_user ?? 0),
    max_pending_withdrawals_per_user: Number(raw.max_pending_withdrawals_per_user ?? 0),
    membership_recheck_minutes: Number(raw.membership_recheck_minutes ?? 10),
    suspicious_burst_per_hour: Number(raw.suspicious_burst_per_hour ?? 15),
    admin_telegram_id: raw.admin_telegram_id || '',
    admin_ip_allowlist: raw.admin_ip_allowlist || '',
    daily_bonus_coins: Number(raw.daily_bonus_coins ?? 5),
    daily_streak_bonus_coins: Number(raw.daily_streak_bonus_coins ?? 2),
    rank_bronze_min: Number(raw.rank_bronze_min ?? 10),
    rank_bronze_bonus: Number(raw.rank_bronze_bonus ?? 50),
    rank_silver_min: Number(raw.rank_silver_min ?? 50),
    rank_silver_bonus: Number(raw.rank_silver_bonus ?? 250),
    rank_gold_min: Number(raw.rank_gold_min ?? 100),
    rank_gold_bonus: Number(raw.rank_gold_bonus ?? 500),
    default_referrer_user_id: raw.default_referrer_user_id || '',
    require_verified_referrer: raw.require_verified_referrer === 'true',
    required_channels: getRequiredChannels(),
    extra_required_channels: (() => {
      try {
        const parsed = JSON.parse(raw.required_channels_json || '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    })(),
    stars_enabled: raw.stars_enabled !== 'false',
    stars_per_join: Number(raw.stars_per_join ?? 2),
    reward_coins_per_join: Number(raw.reward_coins_per_join ?? 20),
    min_users: Number(raw.min_users ?? 20),
    max_users: Number(raw.max_users ?? 10000),
    stars_packages: getStarsPackages(),
    require_campaign_approval: raw.require_campaign_approval === 'true',
    retention_days: Number(raw.retention_days ?? 3),
    daily_channel_task_cap: Number(raw.daily_channel_task_cap ?? 20),
    stars_to_taka_estimate: Number(raw.stars_to_taka_estimate ?? 1.8),
  };
}

function getAllTexts(lang = 'en') {
  const defaults = getDefaults();
  const baseDefaults = defaults.texts;
  const bnDefaults = defaults.texts_bn || {};
  const raw = getAllRawSettings();
  const result = {};

  for (const key of Object.keys(baseDefaults)) {
    if (lang === 'bn') {
      const bnKey = `${key}_bn`;
      result[key] = raw[bnKey] !== undefined ? raw[bnKey] : (bnDefaults[key] ?? baseDefaults[key]);
    } else {
      result[key] = raw[key] !== undefined ? raw[key] : baseDefaults[key];
    }
  }
  return result;
}

function saveTexts(payload, lang = 'en') {
  const defaults = getDefaults().texts;
  const suffix = lang === 'bn' ? '_bn' : '';
  const updates = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, k)) {
      continue;
    }
    const text = String(v ?? '').trim();
    if (!text) {
      throw new Error(`Text field "${k}" cannot be empty.`);
    }
    if (text.length > 3500) {
      throw new Error(`Text field "${k}" exceeds 3,500 characters.`);
    }
    updates[`${k}${suffix}`] = text;
  }
  if (Object.keys(updates).length > 0) {
    saveSettings(updates);
  }
  return getAllTexts(lang);
}

function resetTextToDefault(key, lang = 'en') {
  const allDefs = getDefaults();
  if (!Object.prototype.hasOwnProperty.call(allDefs.texts, key)) {
    throw new Error('Unknown text key');
  }
  const suffix = lang === 'bn' ? '_bn' : '';
  const defaultVal = lang === 'bn' ? (allDefs.texts_bn?.[key] || allDefs.texts[key]) : allDefs.texts[key];
  saveSettings({ [`${key}${suffix}`]: defaultVal });
  return defaultVal;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderTemplate(key, extraVars = {}, lang = 'en') {
  const normLang = lang === 'bn' ? 'bn' : 'en';
  const texts = getAllTexts(normLang);
  const enTexts = normLang === 'bn' ? getAllTexts('en') : texts;
  const raw = getAllRawSettings();
  let template = texts[key] || enTexts[key] || '';

  const reward = Number(raw.referral_reward ?? 25);
  const commission = Number(raw.commission_percent ?? 10);
  const coinsPerTaka = Number(raw.coins_per_rupee ?? 100);
  const minWithdrawal = Number(raw.min_withdrawal ?? 25);
  const maxWithdrawal = Number(raw.max_withdrawal ?? 1000);

  const rewardUnits = coinsToUnits(reward);
  const rewardBdt = formatBdt(unitsToPoisha(rewardUnits, coinsPerTaka));
  const exampleCommUnits = calculateCommissionUnits(rewardUnits, commission);
  const minWithdrawalCoins = formatCoins(coinsToUnits(minWithdrawal * coinsPerTaka));

  const channelDisplay =
    raw.channel_username && !raw.channel_username.startsWith('-100')
      ? raw.channel_username
      : raw.channel_invite_url || 'our channel';

  const vars = {
    first_name: 'Friend',
    reward: formatCoins(rewardUnits),
    reward_bdt: rewardBdt,
    reward_inr: rewardBdt,
    commission: String(commission),
    example_commission: formatCoins(exampleCommUnits),
    min_withdrawal: String(minWithdrawal),
    min_withdrawal_coins: minWithdrawalCoins,
    max_withdrawal: String(maxWithdrawal),
    coins_per_taka: String(coinsPerTaka),
    coins_per_rupee: String(coinsPerTaka),
    support: raw.support_username || 'Support',
    bot_username: raw.bot_username ? `@${raw.bot_username}` : 'this bot',
    channel: channelDisplay,
    retention_days: String(Number(raw.retention_days ?? 3)),
    ...extraVars,
  };

  for (const [k, v] of Object.entries(vars)) {
    const safeVal = k === 'first_name' ? escapeHtml(v) : String(v);
    template = template.split(`{${k}}`).join(safeVal);
  }
  return template;
}

module.exports = {
  getDefaults,
  seedDefaults,
  invalidateSettingsCache,
  getAllRawSettings,
  getSetting,
  getNumericSetting,
  getBoolSetting,
  parseChannelLink,
  parseRequiredChannelsInput,
  getRequiredChannels,
  getStarsPackages,
  getSupportUrl,
  isIpAllowed,
  normalizeIp,
  validateAndNormalizeSettings,
  saveSettings,
  getSafeSettingsForClient,
  getAllTexts,
  saveTexts,
  resetTextToDefault,
  renderTemplate,
  escapeHtml,
};
