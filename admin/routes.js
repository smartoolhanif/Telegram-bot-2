'use strict';

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { getDb, runImmediate } = require('../database/db');
const {
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  clearFailedLogins,
  requireAllowedIp,
  requireAdminAuth,
  changeAdminPassword,
  verifyAdminSecondFactor,
  beginTotpSetup,
  enableTotp,
  disableTotp,
  regenerateBackupCodes,
} = require('./auth');
const {
  getSafeSettingsForClient,
  validateAndNormalizeSettings,
  saveSettings,
  getAllTexts,
  getDefaults,
  saveTexts,
  resetTextToDefault,
  getNumericSetting,
  getSetting,
  parseRequiredChannelsInput,
  normalizeIp,
} = require('../services/settings');
const {
  verifyLedgerConsistency,
  adminAdjustBalance,
  getUserTransactions,
} = require('../services/ledger');
const {
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
  bulkApproveWithdrawals,
  bulkRejectWithdrawals,
  updateWithdrawalRef,
  getUserWithdrawals,
  formatPaymentAccount,
} = require('../services/withdrawals');
const {
  createBackup,
  listBackups,
  getBackupFilePath,
  restoreFromBuffer,
} = require('../services/backup');
const {
  listPromos,
  getActiveReferralPromo,
  createPromo,
  updatePromo,
  deletePromo,
} = require('../services/promos');
const {
  listAllTasksAdmin,
  createTask,
  updateTask,
  deleteTask,
} = require('../services/gamification');
const {
  countAudience,
  createBroadcast,
  cancelBroadcast,
  sendTestBroadcast,
  listBroadcasts,
} = require('../services/broadcast');
const { logAdminAction, getAdminLogs } = require('../services/audit');
const { unitsToPoisha, unitsToCoins, formatCoins, formatBdt } = require('../services/money');
const { notifyUser } = require('../bot/handlers');
const { ensureOfficialReferrerUser, getRecentReferralDiagnostics } = require('../bot/referral');
const {
  listCampaignsAdmin,
  adminUpdateCampaign,
  listCampaignJoinsAdmin,
  clawbackJoinAndFreeSlot,
  listStarsOrdersAdmin,
  refundStarsOrder,
  getStarsDashboardStats,
} = require('../services/stars');

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeCsvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function csvRow(cells) {
  return cells.map(escapeCsvCell).join(',') + '\r\n';
}

function sendCsvDownload(res, filename, headers, rowIterator) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.write('\uFEFF');
  res.write(csvRow(headers));
  for (const row of rowIterator()) {
    res.write(csvRow(row));
  }
  res.end();
}

function formatDhakaDayKey(ms) {
  const d = new Date(Number(ms) + DHAKA_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDhakaMonthKey(ms) {
  const d = new Date(Number(ms) + DHAKA_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function createAdminRouter(botManager) {
  const router = express.Router();

  // ── Auth Routes ────────────────────────────────────────────────────────────
  router.get('/auth/status', (req, res) => {
    const db = getDb();
    const authed = Boolean(req.session && req.session.adminId);
    const botStatus = botManager.getStatus();
    if (!authed) {
      return res.json({
        authenticated: false,
        pending2fa: Boolean(req.session && req.session.pending2faAdminId),
        botStatus,
      });
    }
    const admin = db
      .prepare(`SELECT must_change_password, totp_enabled FROM admins WHERE id = ?`)
      .get(req.session.adminId);
    const openPaymentsCount = db
      .prepare(`SELECT COUNT(*) AS cnt FROM withdrawals WHERE status IN ('pending', 'approved')`)
      .get().cnt;

    return res.json({
      authenticated: true,
      csrfToken: req.session.csrfToken,
      mustChangePassword: Boolean(admin?.must_change_password),
      totpEnabled: Boolean(admin?.totp_enabled),
      clientIp: normalizeIp(getClientIp(req)),
      botStatus,
      openPaymentsCount,
    });
  });

  router.post('/auth/login', requireAllowedIp, async (req, res) => {
    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (rl.locked) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${Math.ceil(rl.remainingSec / 60)} minute(s).`,
      });
    }

    const password = String(req.body?.password || '');
    const totpCode = String(req.body?.totp_code || '').trim();
    const db = getDb();
    const admin = db.prepare(`SELECT * FROM admins LIMIT 1`).get();

    const valid = admin && bcrypt.compareSync(password, admin.password_hash);
    if (!valid) {
      const delay = 150 + crypto.randomInt(0, 300);
      await sleep(delay);
      const outcome = recordFailedLogin(ip);
      logAdminAction({
        action: outcome.justLocked ? 'login_lockout' : 'login_failed',
        category: 'logins',
        target: 'admin',
        details: outcome.justLocked ? { lock_minutes: outcome.lockMinutes } : null,
        ip,
      });
      if (outcome.justLocked) {
        return res.status(429).json({
          error: `Too many failed attempts. IP locked for ${outcome.lockMinutes} minutes.`,
        });
      }
      return res.status(401).json({ error: 'Invalid password.' });
    }

    if (admin.totp_enabled && admin.totp_secret) {
      if (!totpCode) {
        return req.session.regenerate((err) => {
          if (err) return res.status(500).json({ error: 'Session creation failed.' });
          req.session.pending2faAdminId = admin.id;
          req.session.pending2faAt = Date.now();
          return res.json({ ok: true, requires2fa: true });
        });
      }
      const check2fa = verifyAdminSecondFactor(admin, totpCode);
      if (!check2fa.ok) {
        const outcome = recordFailedLogin(ip);
        logAdminAction({
          action: 'login_2fa_failed',
          category: 'logins',
          target: 'admin',
          ip,
        });
        if (outcome.justLocked) {
          return res.status(429).json({
            error: `Too many failed attempts. IP locked for ${outcome.lockMinutes} minutes.`,
          });
        }
        return res.status(401).json({ error: check2fa.error });
      }
    }

    clearFailedLogins(ip);

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: 'Session creation failed.' });
      }
      req.session.adminId = admin.id;
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
      db.prepare(`UPDATE admins SET last_login_at = ? WHERE id = ?`).run(Date.now(), admin.id);

      logAdminAction({
        action: 'login_success',
        category: 'logins',
        target: 'admin',
        ip,
      });

      return res.json({
        ok: true,
        csrfToken: req.session.csrfToken,
        mustChangePassword: Boolean(admin.must_change_password),
      });
    });
  });

  router.post('/auth/login-2fa', requireAllowedIp, async (req, res) => {
    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (rl.locked) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${Math.ceil(rl.remainingSec / 60)} minute(s).`,
      });
    }

    const pendingId = req.session?.pending2faAdminId;
    const pendingAt = Number(req.session?.pending2faAt || 0);
    if (!pendingId || Date.now() - pendingAt > 5 * 60 * 1000) {
      return res.status(401).json({ error: '2FA session expired. Please enter your password again.' });
    }

    const db = getDb();
    const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(pendingId);
    const code = String(req.body?.code || '').trim();
    const check2fa = verifyAdminSecondFactor(admin, code);

    if (!check2fa.ok) {
      const outcome = recordFailedLogin(ip);
      logAdminAction({
        action: 'login_2fa_failed',
        category: 'logins',
        target: 'admin',
        ip,
      });
      if (outcome.justLocked) {
        return res.status(429).json({
          error: `Too many failed attempts. IP locked for ${outcome.lockMinutes} minutes.`,
        });
      }
      return res.status(401).json({ error: check2fa.error });
    }

    clearFailedLogins(ip);

    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ error: 'Session creation failed.' });
      req.session.adminId = admin.id;
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
      db.prepare(`UPDATE admins SET last_login_at = ? WHERE id = ?`).run(Date.now(), admin.id);

      logAdminAction({
        action: 'login_success',
        category: 'logins',
        target: 'admin',
        details: check2fa.usedBackup
          ? { method: 'backup_code', remaining_backups: check2fa.remainingBackups }
          : { method: 'totp' },
        ip,
      });

      return res.json({
        ok: true,
        csrfToken: req.session.csrfToken,
        mustChangePassword: Boolean(admin.must_change_password),
        usedBackupCode: check2fa.usedBackup,
        remainingBackups: check2fa.remainingBackups,
      });
    });
  });

  // All routes below require authentication + CSRF + IP allowlist
  router.use(requireAdminAuth);

  router.post('/auth/logout', (req, res) => {
    const ip = getClientIp(req);
    logAdminAction({ action: 'logout', category: 'logins', target: 'admin', ip });
    req.session.destroy(() => {
      res.clearCookie('tgbot_admin_sid');
      res.json({ ok: true });
    });
  });

  router.post('/auth/change-password', (req, res) => {
    try {
      changeAdminPassword({
        adminId: req.session.adminId,
        currentPassword: req.body?.current_password,
        newPassword: req.body?.new_password,
        currentSid: req.sessionID,
        ip: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── 2FA Management ─────────────────────────────────────────────────────────
  router.get('/auth/2fa/status', (req, res) => {
    const admin = getDb()
      .prepare(`SELECT totp_enabled, backup_codes_hash FROM admins WHERE id = ?`)
      .get(req.session.adminId);
    let backupCount = 0;
    try {
      backupCount = admin?.backup_codes_hash ? JSON.parse(admin.backup_codes_hash).length : 0;
    } catch (_) {
      backupCount = 0;
    }
    res.json({
      enabled: Boolean(admin?.totp_enabled),
      backupCodesRemaining: backupCount,
    });
  });

  router.post('/auth/2fa/setup', (req, res) => {
    const botUsername = botManager.getStatus().bot_username || '';
    const { secretBase32, otpauthUri } = beginTotpSetup(botUsername);
    req.session.pendingTotpSecret = secretBase32;
    res.json({ ok: true, secret: secretBase32, otpauthUri });
  });

  router.post('/auth/2fa/enable', (req, res) => {
    try {
      const secretBase32 = req.session.pendingTotpSecret;
      const result = enableTotp({
        adminId: req.session.adminId,
        secretBase32,
        code: req.body?.code,
        currentSid: req.sessionID,
        ip: getClientIp(req),
      });
      delete req.session.pendingTotpSecret;
      res.json({ ok: true, backupCodes: result.backupCodes });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/auth/2fa/disable', (req, res) => {
    try {
      disableTotp({
        adminId: req.session.adminId,
        currentPassword: req.body?.current_password,
        ip: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/auth/2fa/backup-codes', (req, res) => {
    try {
      const result = regenerateBackupCodes({
        adminId: req.session.adminId,
        currentPassword: req.body?.current_password,
        ip: getClientIp(req),
      });
      res.json({ ok: true, backupCodes: result.backupCodes });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Dashboard ──────────────────────────────────────────────────────────────
  router.get('/dashboard', (req, res) => {
    const db = getDb();
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);

    const userStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN is_verified = 1 THEN 1 ELSE 0 END), 0) AS verified,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS new_today,
           COALESCE(SUM(CASE WHEN last_active_at >= ? THEN 1 ELSE 0 END), 0) AS active_7d,
           COALESCE(SUM(CASE WHEN is_blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked
         FROM users`
      )
      .get(todayMs, sevenDaysAgo);

    const refStats = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS successful,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
         FROM referrals`
      )
      .get();

    const coinStats = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'referral_reward' THEN amount_units ELSE 0 END), 0) AS rewards_units,
           COALESCE(SUM(CASE WHEN type = 'commission' THEN amount_units ELSE 0 END), 0) AS commission_units,
           COALESCE(SUM(CASE WHEN amount_units > 0 THEN amount_units ELSE 0 END), 0) AS total_distributed_units
         FROM transactions`
      )
      .get();

    const wStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total_requests,
           COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
           COALESCE(SUM(CASE WHEN status IN ('pending', 'approved') THEN amount_paise ELSE 0 END), 0) AS open_paise,
           COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_count,
           COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paise ELSE 0 END), 0) AS paid_paise
         FROM withdrawals`
      )
      .get();

    const walletTotals = db
      .prepare(`SELECT COALESCE(SUM(balance_units), 0) AS total_balance_units FROM wallets`)
      .get();

    const walletLiabilityPaise = unitsToPoisha(walletTotals.total_balance_units, coinsPerRupee);
    const totalLiabilityPaise = Number(wStats.open_paise || 0) + walletLiabilityPaise;

    // 14-day chart
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const start = d.getTime();
      const end = start + 24 * 60 * 60 * 1000;
      const newUsers = db
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE created_at >= ? AND created_at < ?`)
        .get(start, end).cnt;
      const newRefs = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM referrals WHERE status = 'completed' AND completed_at >= ? AND completed_at < ?`
        )
        .get(start, end).cnt;
      days.push({
        date: d.toISOString().slice(0, 10),
        label: d.toLocaleDateString('en-BD', { day: '2-digit', month: 'short' }),
        new_users: newUsers,
        referrals: newRefs,
      });
    }

    const awaitingPayments = db
      .prepare(
        `SELECT w.*, u.username, u.first_name
         FROM withdrawals w
         JOIN users u ON u.id = w.user_id
         WHERE w.status IN ('pending', 'approved')
         ORDER BY w.created_at ASC
         LIMIT 10`
      )
      .all();

    const newestUsers = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_verified, u.is_blocked, u.created_at,
                COALESCE(w.balance_units, 0) AS balance_units
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         ORDER BY u.created_at DESC
         LIMIT 10`
      )
      .all();

    const activePromo = getActiveReferralPromo(now);
    const botStatus = botManager.getStatus();
    const starsStats = getStarsDashboardStats(todayMs);
    const referralRejections24h = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM referral_logs WHERE event = 'referral_rejected' AND created_at >= ?`
      )
      .get(now - 24 * 60 * 60 * 1000).cnt;

    res.json({
      botStatus,
      channelWarnings: botStatus.channel_warnings || [],
      paidNeedsAttentionCount: Number(starsStats.paidNeedsAttentionCount || 0),
      starsToTakaEstimate: getNumericSetting('stars_to_taka_estimate', 1.8),
      starsStats,
      referralRejections24h: Number(referralRejections24h || 0),
      activePromo,
      stats: {
        totalUsers: Number(userStats.total || 0),
        verifiedUsers: Number(userStats.verified || 0),
        newToday: Number(userStats.new_today || 0),
        active7d: Number(userStats.active_7d || 0),
        blockedUsers: Number(userStats.blocked || 0),
        successfulReferrals: Number(refStats.successful || 0),
        pendingReferrals: Number(refStats.pending || 0),
        totalDistributedUnits: Number(coinStats.total_distributed_units || 0),
        rewardDistributedUnits: Number(coinStats.rewards_units || 0),
        commissionDistributedUnits: Number(coinStats.commission_units || 0),
        totalWithdrawals: Number(wStats.total_requests || 0),
        approvedWithdrawals: Number(wStats.approved_count || 0),
        pendingWithdrawals: Number(wStats.pending_count || 0),
        openWithdrawalsPaise: Number(wStats.open_paise || 0),
        paidWithdrawalsCount: Number(wStats.paid_count || 0),
        paidWithdrawalsPaise: Number(wStats.paid_paise || 0),
        liabilityPaise: totalLiabilityPaise,
      },
      chart: days,
      awaitingPayments,
      newestUsers,
    });
  });

  // ── Users ──────────────────────────────────────────────────────────────────
  router.get('/users', (req, res) => {
    const db = getDb();
    const search = String(req.query.search || '').trim();
    const filter = String(req.query.filter || 'all');
    const tag = String(req.query.tag || '').trim().toLowerCase();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const where = [];
    const params = [];

    if (search) {
      where.push(
        `(CAST(u.id AS TEXT) LIKE ? OR LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(u.first_name, '')) LIKE ? OR LOWER(u.ref_code) LIKE ? OR LOWER(COALESCE(u.tags, '')) LIKE ? OR LOWER(COALESCE(u.payment_number, '')) LIKE ?)`
      );
      const q = `%${search.toLowerCase()}%`;
      params.push(q, q, q, q, q, q);
    }

    if (tag) {
      where.push(`LOWER(',' || COALESCE(u.tags, '') || ',') LIKE ?`);
      params.push(`%,${tag},%`);
    }

    if (filter === 'active7d') {
      where.push(`u.last_active_at >= ?`);
      params.push(sevenDaysAgo);
    } else if (filter === 'verified') {
      where.push(`u.is_verified = 1`);
    } else if (filter === 'unverified') {
      where.push(`u.is_verified = 0`);
    } else if (filter === 'blocked') {
      where.push(`u.is_blocked = 1`);
    } else if (filter === 'flagged') {
      where.push(`u.is_flagged = 1`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db
      .prepare(`SELECT COUNT(*) AS cnt FROM users u ${whereSql}`)
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT u.*, COALESCE(w.balance_units, 0) AS balance_units,
                rb.username AS referrer_username, rb.first_name AS referrer_first_name,
                (SELECT COUNT(*) FROM referrals r WHERE r.referrer_id = u.id) AS referral_count
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         LEFT JOIN users rb ON rb.id = u.referred_by
         ${whereSql}
         ORDER BY u.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/users/:id', (req, res) => {
    const db = getDb();
    const userId = Number(req.params.id);
    const user = db
      .prepare(
        `SELECT u.*, rb.username AS referrer_username, rb.first_name AS referrer_first_name
         FROM users u
         LEFT JOIN users rb ON rb.id = u.referred_by
         WHERE u.id = ?`
      )
      .get(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
    const ledgerCheck = verifyLedgerConsistency(userId);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);

    const refStats = db
      .prepare(
        `SELECT
           COUNT(*) AS direct,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS successful,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units
         FROM referrals WHERE referrer_id = ?`
      )
      .get(userId);

    const txPage = Math.max(Number(req.query.txPage) || 1, 1);
    const txData = getUserTransactions(userId, { limit: 20, offset: (txPage - 1) * 20 });

    const referrals = db
      .prepare(
        `SELECT r.*, u.username AS referred_username, u.first_name AS referred_first_name
         FROM referrals r
         JOIN users u ON u.id = r.referred_id
         WHERE r.referrer_id = ?
         ORDER BY r.created_at DESC
         LIMIT 50`
      )
      .all(userId);

    const withdrawals = getUserWithdrawals(userId, 50);
    const botUsername = botManager.getStatus().bot_username || getSetting('bot_username', '');
    const miniappUrl = getSetting('miniapp_url', '');

    res.json({
      user,
      wallet,
      coinsPerRupee,
      ledgerCheck,
      refStats,
      transactions: txData,
      referrals,
      withdrawals,
      botUsername,
      miniappUrl,
    });
  });

  router.post('/users/:id/meta', (req, res) => {
    const db = getDb();
    const userId = Number(req.params.id);
    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const adminNote = String(req.body?.admin_note || '').trim().slice(0, 1000) || null;
    const rawTags = String(req.body?.tags || '');
    const tagsArr = Array.from(
      new Set(
        rawTags
          .split(',')
          .map((t) => t.trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''))
          .filter(Boolean)
      )
    ).slice(0, 15);
    const tagsStr = tagsArr.length > 0 ? tagsArr.join(',') : null;

    runImmediate(() => {
      db.prepare(`UPDATE users SET admin_note = ?, tags = ? WHERE id = ?`).run(
        adminNote,
        tagsStr,
        userId
      );
      logAdminAction({
        action: 'user_meta_updated',
        category: 'users',
        target: String(userId),
        details: { tags: tagsStr, has_note: Boolean(adminNote) },
        ip: getClientIp(req),
      });
    });

    res.json({ ok: true, admin_note: adminNote, tags: tagsStr });
  });

  router.post('/users/:id/coins', (req, res) => {
    const userId = Number(req.params.id);
    try {
      const result = adminAdjustBalance({
        userId,
        action: req.body?.action,
        coins: req.body?.coins,
        reason: req.body?.reason,
        ip: getClientIp(req),
      });
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/users/:id/block', (req, res) => {
    const db = getDb();
    const userId = Number(req.params.id);
    const blocked = req.body?.blocked ? 1 : 0;
    const reason = String(req.body?.reason || '').trim() || null;

    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    runImmediate(() => {
      db.prepare(`UPDATE users SET is_blocked = ?, block_reason = ? WHERE id = ?`).run(
        blocked,
        blocked ? reason : null,
        userId
      );
      logAdminAction({
        action: blocked ? 'user_blocked' : 'user_unblocked',
        category: 'users',
        target: String(userId),
        details: reason ? { reason } : null,
        ip: getClientIp(req),
      });
    });

    res.json({ ok: true });
  });

  // ── Referrals ──────────────────────────────────────────────────────────────
  function buildOfficialReferrerPayload(officialUser) {
    const botUsername = botManager.getStatus().bot_username || getSetting('bot_username', '');
    const miniappUrl = getSetting('miniapp_url', '');
    const payload = `r${officialUser.ref_code}`;
    return {
      user_id: officialUser.id,
      first_name: officialUser.first_name || 'Official Admin',
      username: officialUser.username || null,
      ref_code: officialUser.ref_code,
      payload,
      bot_link: botUsername ? `https://t.me/${botUsername}?start=${payload}` : '',
      miniapp_link: miniappUrl
        ? `${miniappUrl}${miniappUrl.includes('?') ? '&' : '?'}ref=${payload}`
        : '',
    };
  }

  router.get('/referrals/overview', (req, res) => {
    const db = getDb();
    const totals = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN commission_units ELSE 0 END), 0) AS commission_units
         FROM referrals`
      )
      .get();

    const topReferrers = db
      .prepare(
        `SELECT u.id, u.username, u.first_name,
                COUNT(r.id) AS total_refs,
                COALESCE(SUM(CASE WHEN r.status = 'completed' THEN 1 ELSE 0 END), 0) AS successful_refs,
                COALESCE(SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_refs,
                COALESCE(SUM(r.reward_units), 0) AS reward_units,
                COALESCE(w.total_commission_units, 0) AS commission_units
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         LEFT JOIN wallets w ON w.user_id = u.id
         GROUP BY u.id
         ORDER BY successful_refs DESC, total_refs DESC
         LIMIT 10`
      )
      .all();

    const officialUser = ensureOfficialReferrerUser();

    res.json({
      totals,
      topReferrers,
      officialReferrer: buildOfficialReferrerPayload(officialUser),
      rates: {
        referral_reward: getNumericSetting('referral_reward', 25),
        commission_percent: getNumericSetting('commission_percent', 10),
      },
    });
  });

  router.get('/referrals/official-link', (req, res) => {
    const officialUser = ensureOfficialReferrerUser();
    res.json({ officialReferrer: buildOfficialReferrerPayload(officialUser) });
  });

  router.post('/referrals/official-link', (req, res) => {
    try {
      const rawId = String(req.body?.user_id || '').trim();
      if (rawId && !/^\d{1,20}$/.test(rawId)) {
        return res.status(400).json({ error: 'Telegram user ID must be numeric.' });
      }
      const officialUser = ensureOfficialReferrerUser(rawId || null);
      logAdminAction({
        action: 'official_referrer_updated',
        category: 'users',
        target: String(officialUser.id),
        details: { ref_code: officialUser.ref_code },
        ip: getClientIp(req),
      });
      res.json({ ok: true, officialReferrer: buildOfficialReferrerPayload(officialUser) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/referrals/diagnostics', (req, res) => {
    const reason = String(req.query.reason || '').trim();
    const event = String(req.query.event || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const data = getRecentReferralDiagnostics({ reason, event, limit });
    res.json(data);
  });

  router.get('/referrals/relationships', (req, res) => {
    const db = getDb();
    const status = String(req.query.status || 'all');
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];
    if (status !== 'all') {
      where.push(`r.status = ?`);
      params.push(status);
    }
    if (search) {
      where.push(
        `(CAST(r.referrer_id AS TEXT) LIKE ? OR CAST(r.referred_id AS TEXT) LIKE ? OR LOWER(COALESCE(ref.username, '')) LIKE ? OR LOWER(COALESCE(red.username, '')) LIKE ?)`
      );
      const q = `%${search}%`;
      params.push(q, q, q, q);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM referrals r
         JOIN users ref ON ref.id = r.referrer_id
         JOIN users red ON red.id = r.referred_id
         ${whereSql}`
      )
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT r.*,
                ref.username AS referrer_username, ref.first_name AS referrer_first_name,
                red.username AS referred_username, red.first_name AS referred_first_name,
                up.username AS upline_username, up.first_name AS upline_first_name
         FROM referrals r
         JOIN users ref ON ref.id = r.referrer_id
         JOIN users red ON red.id = r.referred_id
         LEFT JOIN users up ON up.id = r.upline_id
         ${whereSql}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/referrals/tree/:userId', (req, res) => {
    const db = getDb();
    const rootId = Number(req.params.userId);
    const root = db
      .prepare(`SELECT id, username, first_name, referred_by, is_verified, is_blocked FROM users WHERE id = ?`)
      .get(rootId);
    if (!root) return res.status(404).json({ error: 'User not found.' });

    const upline = [];
    let currId = root.referred_by;
    const seen = new Set([rootId]);
    while (currId && !seen.has(currId) && upline.length < 10) {
      seen.add(currId);
      const u = db
        .prepare(`SELECT id, username, first_name, referred_by, is_verified, is_blocked FROM users WHERE id = ?`)
        .get(currId);
      if (!u) break;
      upline.unshift(u);
      currId = u.referred_by;
    }

    function getChildren(parentId, depth) {
      if (depth > 3) return [];
      const rows = db
        .prepare(
          `SELECT u.id, u.username, u.first_name, u.is_verified, u.is_blocked, r.status, r.reward_units
           FROM referrals r
           JOIN users u ON u.id = r.referred_id
           WHERE r.referrer_id = ?
           ORDER BY r.created_at DESC
           LIMIT 50`
        )
        .all(parentId);
      return rows.map((row) => ({
        ...row,
        children: depth < 3 ? getChildren(row.id, depth + 1) : [],
      }));
    }

    res.json({
      root,
      upline,
      downline: getChildren(rootId, 1),
    });
  });

  router.get('/referrals/ledger', (req, res) => {
    const db = getDb();
    const type = req.query.type === 'commission' ? 'commission' : 'referral_reward';
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const total = db
      .prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE type = ?`)
      .get(type).cnt;

    const rows = db
      .prepare(
        `SELECT t.*,
                u.username AS user_username, u.first_name AS user_first_name,
                su.username AS source_username, su.first_name AS source_first_name
         FROM transactions t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN users su ON su.id = t.source_user_id
         WHERE t.type = ?
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(type, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/referrals/suspicious', (req, res) => {
    const db = getDb();
    const thresholdHour = getNumericSetting('suspicious_burst_per_hour', 15);
    const threshold24h = thresholdHour * 4;
    const now = Date.now();
    const oneHourAgo = now - 60 * 60 * 1000;
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    const flagged = new Map();
    const addFlag = (user, reason) => {
      if (!flagged.has(user.id)) {
        flagged.set(user.id, {
          user_id: user.id,
          username: user.username,
          first_name: user.first_name,
          is_blocked: user.is_blocked,
          reasons: [],
        });
      }
      flagged.get(user.id).reasons.push(reason);
    };

    const bursts = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_blocked,
                COALESCE(SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END), 0) AS last_1h,
                COALESCE(SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END), 0) AS last_24h
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         WHERE r.created_at >= ?
         GROUP BY u.id`
      )
      .all(oneHourAgo, dayAgo, dayAgo);

    for (const row of bursts) {
      if (row.last_1h > thresholdHour) {
        addFlag(row, `${row.last_1h} referrals in last 1h (threshold ${thresholdHour})`);
      }
      if (row.last_24h > threshold24h) {
        addFlag(row, `${row.last_24h} referrals in last 24h (threshold ${threshold24h})`);
      }
    }

    const quality = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_blocked,
                COUNT(r.id) AS total_refs,
                COALESCE(SUM(CASE WHEN red.is_verified = 0 THEN 1 ELSE 0 END), 0) AS unverified_refs,
                COALESCE(SUM(CASE WHEN red.username IS NULL OR red.username = '' THEN 1 ELSE 0 END), 0) AS no_username_refs,
                COALESCE(SUM(CASE WHEN red.is_blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked_refs
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         JOIN users red ON red.id = r.referred_id
         GROUP BY u.id`
      )
      .all();

    for (const row of quality) {
      if (row.total_refs >= 10 && row.unverified_refs / row.total_refs >= 0.7) {
        const pct = Math.round((row.unverified_refs / row.total_refs) * 100);
        addFlag(row, `${pct}% of ${row.total_refs} referrals never joined channel`);
      }
      if (row.total_refs >= 10 && row.no_username_refs / row.total_refs >= 0.8) {
        const pct = Math.round((row.no_username_refs / row.total_refs) * 100);
        addFlag(row, `${pct}% of ${row.total_refs} referred accounts have no username`);
      }
      if (row.blocked_refs >= 3) {
        addFlag(row, `${row.blocked_refs} referred accounts are blocked`);
      }
    }

    const recentRefs = db
      .prepare(
        `SELECT r.referrer_id, r.created_at, u.username, u.first_name, u.is_blocked
         FROM referrals r
         JOIN users u ON u.id = r.referrer_id
         WHERE r.created_at >= ?
         ORDER BY r.referrer_id, r.created_at ASC`
      )
      .all(sevenDaysAgo);

    let prevRefId = null;
    let prevTime = 0;
    let rapidCount = 0;
    let rapidUser = null;
    const flushRapid = () => {
      if (rapidUser && rapidCount >= 5) {
        addFlag(rapidUser, `${rapidCount} sign-ups less than 10s apart (last 7 days)`);
      }
    };
    for (const row of recentRefs) {
      if (row.referrer_id !== prevRefId) {
        flushRapid();
        prevRefId = row.referrer_id;
        prevTime = row.created_at;
        rapidCount = 0;
        rapidUser = {
          id: row.referrer_id,
          username: row.username,
          first_name: row.first_name,
          is_blocked: row.is_blocked,
        };
      } else {
        if (row.created_at - prevTime < 10000) {
          rapidCount++;
        }
        prevTime = row.created_at;
      }
    }
    flushRapid();

    res.json({ rows: Array.from(flagged.values()) });
  });

  // ── Payments ───────────────────────────────────────────────────────────────
  function buildPaymentsFilter(query) {
    const tab = String(query.tab || 'open');
    const method = String(query.method || 'all').toLowerCase();
    const search = String(query.search || '').trim().toLowerCase();
    const where = [];
    const params = [];

    if (tab === 'open') {
      where.push(`w.status IN ('pending', 'approved')`);
    } else if (tab !== 'all') {
      where.push(`w.status = ?`);
      params.push(tab);
    }

    if (['bkash', 'nagad', 'rocket'].includes(method)) {
      where.push(`LOWER(COALESCE(w.payment_method, '')) = ?`);
      params.push(method);
    }

    if (search) {
      const cleanId = search.replace(/^#/, '');
      where.push(
        `(CAST(w.id AS TEXT) = ? OR CAST(w.user_id AS TEXT) LIKE ? OR LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(w.upi_id) LIKE ? OR LOWER(COALESCE(w.payment_method, '')) LIKE ? OR LOWER(COALESCE(w.payment_number, '')) LIKE ? OR LOWER(COALESCE(w.payment_ref, '')) LIKE ?)`
      );
      const q = `%${search}%`;
      params.push(cleanId, q, q, q, q, q, q);
    }

    return {
      tab,
      method,
      whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
      params,
    };
  }

  router.get('/payments', (req, res) => {
    const db = getDb();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const countsRows = db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM withdrawals GROUP BY status`)
      .all();
    const counts = {
      open: 0,
      pending: 0,
      approved: 0,
      paid: 0,
      rejected: 0,
      cancelled: 0,
      all: 0,
    };
    for (const r of countsRows) {
      counts[r.status] = r.cnt;
      counts.all += r.cnt;
      if (r.status === 'pending' || r.status === 'approved') {
        counts.open += r.cnt;
      }
    }

    const { whereSql, params } = buildPaymentsFilter(req.query);
    const total = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM withdrawals w JOIN users u ON u.id = w.user_id ${whereSql}`
      )
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT w.*, u.username, u.first_name
         FROM withdrawals w
         JOIN users u ON u.id = w.user_id
         ${whereSql}
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, counts, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.post('/payments/bulk-approve', async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const note = req.body?.note || '';
      const result = bulkApproveWithdrawals({ ids, note, ip: getClientIp(req) });

      for (const w of result.succeeded) {
        await notifyUser(
          botManager.bot?.telegram,
          w.user_id,
          `✅ <b>Withdrawal #${w.id} Approved</b>\n\nYour request for <b>${formatBdt(w.amount_paise)}</b> has been approved and is awaiting payment.`
        );
      }

      res.json({
        ok: true,
        succeededCount: result.succeeded.length,
        failedCount: result.failed.length,
        failed: result.failed,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/bulk-reject', async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const reason = req.body?.reason || '';
      const result = bulkRejectWithdrawals({ ids, reason, ip: getClientIp(req) });

      for (const w of result.succeeded) {
        await notifyUser(
          botManager.bot?.telegram,
          w.user_id,
          `❌ <b>Withdrawal #${w.id} Rejected</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> has been refunded to your wallet.\nReason: ${w.admin_note}`
        );
      }

      res.json({
        ok: true,
        succeededCount: result.succeeded.length,
        failedCount: result.failed.length,
        failed: result.failed,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/approve', async (req, res) => {
    try {
      const w = approveWithdrawal({
        withdrawalId: Number(req.params.id),
        note: req.body?.note || '',
        ip: getClientIp(req),
      });
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `✅ <b>Withdrawal #${w.id} Approved</b>\n\nYour request for <b>${formatBdt(w.amount_paise)}</b> has been approved and is awaiting payment.`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/paid', async (req, res) => {
    try {
      const w = markWithdrawalPaid({
        withdrawalId: Number(req.params.id),
        paymentRef: req.body?.payment_ref || '',
        note: req.body?.note || '',
        ip: getClientIp(req),
      });
      const acc = formatPaymentAccount(w.payment_method, w.payment_number || w.upi_id, { masked: true });
      const refLine = w.payment_ref ? `\nTrxID: <code>${w.payment_ref}</code>` : '';
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `💸 <b>Withdrawal #${w.id} Paid!</b>\n\n<b>${formatBdt(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙) has been sent to your <b>${acc}</b> account.${refLine}`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/reject', async (req, res) => {
    try {
      const w = rejectWithdrawal({
        withdrawalId: Number(req.params.id),
        reason: req.body?.reason || '',
        ip: getClientIp(req),
      });
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `❌ <b>Withdrawal #${w.id} Rejected</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> has been refunded to your wallet.\nReason: ${w.admin_note}`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/reference', (req, res) => {
    try {
      const w = updateWithdrawalRef({
        withdrawalId: Number(req.params.id),
        paymentRef: req.body?.payment_ref,
        note: req.body?.note,
        ip: getClientIp(req),
      });
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── CSV Exports (UTF-8 BOM + formula injection escape + audit log) ─────────
  router.get('/export/users', (req, res) => {
    const db = getDb();
    logAdminAction({
      action: 'csv_exported',
      category: 'users',
      target: 'users.csv',
      ip: getClientIp(req),
    });

    const stmt = db.prepare(
      `SELECT u.id, u.username, u.first_name, u.last_name, u.ref_code, u.referred_by,
              u.is_verified, u.is_blocked, u.payment_method, u.payment_number, u.tags, u.lang,
              u.current_streak, u.created_at, u.last_active_at,
              COALESCE(w.balance_units, 0) AS balance_units,
              COALESCE(w.total_earned_units, 0) AS total_earned_units,
              COALESCE(w.total_withdrawn_units, 0) AS total_withdrawn_units
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id
       ORDER BY u.created_at DESC`
    );

    sendCsvDownload(
      res,
      `users-${formatDhakaDayKey(Date.now())}.csv`,
      [
        'Telegram ID',
        'Username',
        'First Name',
        'Last Name',
        'Ref Code',
        'Referred By',
        'Verified',
        'Blocked',
        'Payment Method',
        'Payment Number',
        'Balance Coins',
        'Total Earned Coins',
        'Total Withdrawn Coins',
        'Tags',
        'Language',
        'Streak',
        'Registered At',
        'Last Active At',
      ],
      function* () {
        for (const u of stmt.iterate()) {
          yield [
            u.id,
            u.username ? `@${u.username}` : '',
            u.first_name || '',
            u.last_name || '',
            u.ref_code,
            u.referred_by || '',
            u.is_verified ? 'Yes' : 'No',
            u.is_blocked ? 'Yes' : 'No',
            u.payment_method || '',
            u.payment_number || '',
            unitsToCoins(u.balance_units),
            unitsToCoins(u.total_earned_units),
            unitsToCoins(u.total_withdrawn_units),
            u.tags || '',
            u.lang || 'en',
            u.current_streak || 0,
            new Date(u.created_at).toISOString(),
            new Date(u.last_active_at).toISOString(),
          ];
        }
      }
    );
  });

  router.get('/export/payments', (req, res) => {
    const db = getDb();
    const { tab, whereSql, params } = buildPaymentsFilter(req.query);
    logAdminAction({
      action: 'csv_exported',
      category: 'payments',
      target: `payments-${tab}.csv`,
      details: { tab, search: req.query.search || '' },
      ip: getClientIp(req),
    });

    const stmt = db.prepare(
      `SELECT w.*, u.username, u.first_name
       FROM withdrawals w
       JOIN users u ON u.id = w.user_id
       ${whereSql}
       ORDER BY w.created_at DESC, w.id DESC`
    );

    sendCsvDownload(
      res,
      `payments-${tab}-${formatDhakaDayKey(Date.now())}.csv`,
      [
        'ID',
        'Telegram ID',
        'Username',
        'First Name',
        'Method',
        'Account Number',
        'Amount BDT',
        'Coins',
        'Status',
        'TrxID',
        'Admin Note',
        'Requested At',
        'Processed At',
      ],
      function* () {
        for (const w of stmt.iterate(...params)) {
          yield [
            w.id,
            w.user_id,
            w.username ? `@${w.username}` : '',
            w.first_name || '',
            w.payment_method || '',
            w.payment_number || w.upi_id || '',
            Number(w.amount_paise || 0) / 100,
            unitsToCoins(w.coins_units),
            w.status,
            w.payment_ref || '',
            w.admin_note || '',
            new Date(w.created_at).toISOString(),
            w.processed_at ? new Date(w.processed_at).toISOString() : '',
          ];
        }
      }
    );
  });

  router.get('/export/transactions', (req, res) => {
    const db = getDb();
    logAdminAction({
      action: 'csv_exported',
      category: 'wallet',
      target: 'transactions.csv',
      ip: getClientIp(req),
    });

    const stmt = db.prepare(
      `SELECT t.*, u.username, u.first_name
       FROM transactions t
       JOIN users u ON u.id = t.user_id
       ORDER BY t.created_at DESC, t.id DESC`
    );

    sendCsvDownload(
      res,
      `transactions-${formatDhakaDayKey(Date.now())}.csv`,
      [
        'Tx ID',
        'Telegram ID',
        'Username',
        'Type',
        'Amount Coins',
        'Balance After Coins',
        'Ref Type',
        'Ref ID',
        'Source User ID',
        'Note',
        'Created At',
      ],
      function* () {
        for (const t of stmt.iterate()) {
          yield [
            t.id,
            t.user_id,
            t.username ? `@${t.username}` : '',
            t.type,
            unitsToCoins(t.amount_units),
            unitsToCoins(t.balance_after_units),
            t.ref_type || '',
            t.ref_id || '',
            t.source_user_id || '',
            t.note || '',
            new Date(t.created_at).toISOString(),
          ];
        }
      }
    );
  });

  router.get('/export/referrals', (req, res) => {
    const db = getDb();
    logAdminAction({
      action: 'csv_exported',
      category: 'users',
      target: 'referrals.csv',
      ip: getClientIp(req),
    });

    const stmt = db.prepare(
      `SELECT r.*,
              ref.username AS referrer_username,
              red.username AS referred_username
       FROM referrals r
       JOIN users ref ON ref.id = r.referrer_id
       JOIN users red ON red.id = r.referred_id
       ORDER BY r.created_at DESC`
    );

    sendCsvDownload(
      res,
      `referrals-${formatDhakaDayKey(Date.now())}.csv`,
      [
        'ID',
        'Referrer ID',
        'Referrer Username',
        'Referred ID',
        'Referred Username',
        'Status',
        'Reward Coins',
        'Commission Coins',
        'Upline ID',
        'Created At',
        'Completed At',
      ],
      function* () {
        for (const r of stmt.iterate()) {
          yield [
            r.id,
            r.referrer_id,
            r.referrer_username ? `@${r.referrer_username}` : '',
            r.referred_id,
            r.referred_username ? `@${r.referred_username}` : '',
            r.status,
            unitsToCoins(r.reward_units),
            unitsToCoins(r.commission_units),
            r.upline_id || '',
            new Date(r.created_at).toISOString(),
            r.completed_at ? new Date(r.completed_at).toISOString() : '',
          ];
        }
      }
    );
  });

  // ── Broadcasts ─────────────────────────────────────────────────────────────
  router.get('/broadcasts', (req, res) => {
    res.json({ rows: listBroadcasts(30) });
  });

  router.post('/broadcasts/preview-count', (req, res) => {
    try {
      const audience = String(req.body?.audience || 'all');
      const count = countAudience(audience, req.body?.filter || {});
      res.json({ count });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/broadcasts/test', async (req, res) => {
    try {
      const result = await sendTestBroadcast({
        messageHtml: req.body?.message_html,
        botManager,
      });
      res.json({ ok: true, sentTo: result.sentTo });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/broadcasts', (req, res) => {
    try {
      const job = createBroadcast({
        messageHtml: req.body?.message_html,
        audience: req.body?.audience,
        filter: req.body?.filter || {},
        botManager,
        ip: getClientIp(req),
      });
      res.json({ ok: true, broadcast: job });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/broadcasts/:id/cancel', (req, res) => {
    try {
      const job = cancelBroadcast(req.params.id, getClientIp(req));
      res.json({ ok: true, broadcast: job });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Promo Events ───────────────────────────────────────────────────────────
  router.get('/promos', (req, res) => {
    res.json({
      rows: listPromos(),
      activePromo: getActiveReferralPromo(Date.now()),
    });
  });

  router.post('/promos', (req, res) => {
    try {
      const promo = createPromo(req.body || {}, getClientIp(req));
      res.json({ ok: true, promo });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.patch('/promos/:id', (req, res) => {
    try {
      const promo = updatePromo(req.params.id, req.body || {}, getClientIp(req));
      res.json({ ok: true, promo });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/promos/:id', (req, res) => {
    try {
      deletePromo(req.params.id, getClientIp(req));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Tasks / Missions ───────────────────────────────────────────────────────
  router.get('/tasks', (req, res) => {
    res.json({ rows: listAllTasksAdmin() });
  });

  router.post('/tasks', (req, res) => {
    try {
      const task = createTask(req.body || {}, getClientIp(req));
      res.json({ ok: true, task });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.patch('/tasks/:id', (req, res) => {
    try {
      const task = updateTask(req.params.id, req.body || {}, getClientIp(req));
      res.json({ ok: true, task });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/tasks/:id', (req, res) => {
    try {
      deleteTask(req.params.id, getClientIp(req));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Reports ────────────────────────────────────────────────────────────────
  router.get('/reports', (req, res) => {
    const db = getDb();
    const range = String(req.query.range || '30');
    const group = req.query.group === 'month' ? 'month' : 'day';
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    let fromMs = now - 30 * dayMs;
    let toMs = now;

    if (range === '7') {
      fromMs = now - 7 * dayMs;
    } else if (range === '30') {
      fromMs = now - 30 * dayMs;
    } else if (range === '90') {
      fromMs = now - 90 * dayMs;
    } else if (range === 'custom' && req.query.from && req.query.to) {
      const f = Date.parse(`${req.query.from}T00:00:00+06:00`);
      const t = Date.parse(`${req.query.to}T23:59:59.999+06:00`);
      if (Number.isFinite(f) && Number.isFinite(t) && t >= f) {
        fromMs = f;
        toMs = t;
      }
    }

    const keyFn = group === 'month' ? formatDhakaMonthKey : formatDhakaDayKey;
    const buckets = new Map();
    const ensureBucket = (key) => {
      if (!buckets.has(key)) {
        buckets.set(key, {
          key,
          new_users: 0,
          verified_users: 0,
          referrals: 0,
          coins_issued: 0,
          paid_bdt: 0,
          stars_earned: 0,
          channel_task_coins: 0,
        });
      }
      return buckets.get(key);
    };

    // Pre-populate contiguous buckets for daily range <= 90 days
    if (group === 'day' && toMs - fromMs <= 92 * dayMs) {
      for (let t = fromMs; t <= toMs; t += dayMs) {
        ensureBucket(formatDhakaDayKey(t));
      }
    }

    const users = db
      .prepare(`SELECT created_at, is_verified FROM users WHERE created_at >= ? AND created_at <= ?`)
      .all(fromMs, toMs);
    for (const u of users) {
      const b = ensureBucket(keyFn(u.created_at));
      b.new_users++;
      if (u.is_verified) b.verified_users++;
    }

    const refs = db
      .prepare(
        `SELECT completed_at FROM referrals WHERE status = 'completed' AND completed_at >= ? AND completed_at <= ?`
      )
      .all(fromMs, toMs);
    for (const r of refs) {
      ensureBucket(keyFn(r.completed_at)).referrals++;
    }

    const txs = db
      .prepare(
        `SELECT created_at, type, amount_units FROM transactions WHERE amount_units > 0 AND type NOT IN ('withdrawal_refund') AND created_at >= ? AND created_at <= ?`
      )
      .all(fromMs, toMs);
    for (const tx of txs) {
      const b = ensureBucket(keyFn(tx.created_at));
      const c = unitsToCoins(tx.amount_units);
      b.coins_issued += c;
      if (tx.type === 'channel_task_reward') {
        b.channel_task_coins += c;
      }
    }

    const starOrders = db
      .prepare(
        `SELECT paid_at, stars_amount
         FROM stars_orders
         WHERE status IN ('paid', 'paid_needs_attention') AND paid_at IS NOT NULL AND paid_at >= ? AND paid_at <= ?`
      )
      .all(fromMs, toMs);
    for (const o of starOrders) {
      ensureBucket(keyFn(o.paid_at)).stars_earned += Number(o.stars_amount || 0);
    }

    const paids = db
      .prepare(
        `SELECT COALESCE(processed_at, updated_at) AS paid_at, amount_paise
         FROM withdrawals
         WHERE status = 'paid' AND COALESCE(processed_at, updated_at) >= ? AND COALESCE(processed_at, updated_at) <= ?`
      )
      .all(fromMs, toMs);
    for (const w of paids) {
      ensureBucket(keyFn(w.paid_at)).paid_bdt += Number(w.amount_paise || 0) / 100;
    }

    const series = Array.from(buckets.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((b) => ({
        ...b,
        coins_issued: Number(b.coins_issued.toFixed(2)),
        paid_bdt: Number(b.paid_bdt.toFixed(2)),
        channel_task_coins: Number(b.channel_task_coins.toFixed(2)),
      }));

    const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
    const walletBalanceUnits = db
      .prepare(`SELECT COALESCE(SUM(balance_units), 0) AS total FROM wallets`)
      .get().total;
    const openPaise = db
      .prepare(
        `SELECT COALESCE(SUM(amount_paise), 0) AS total FROM withdrawals WHERE status IN ('pending', 'approved')`
      )
      .get().total;
    const liabilityPaise = Number(openPaise || 0) + unitsToPoisha(walletBalanceUnits, coinsPerRupee);

    const summary = series.reduce(
      (acc, cur) => {
        acc.new_users += cur.new_users;
        acc.verified_users += cur.verified_users;
        acc.referrals += cur.referrals;
        acc.coins_issued += cur.coins_issued;
        acc.paid_bdt += cur.paid_bdt;
        acc.stars_earned += cur.stars_earned;
        acc.channel_task_coins += cur.channel_task_coins;
        return acc;
      },
      {
        new_users: 0,
        verified_users: 0,
        referrals: 0,
        coins_issued: 0,
        paid_bdt: 0,
        stars_earned: 0,
        channel_task_coins: 0,
      }
    );
    summary.coins_issued = Number(summary.coins_issued.toFixed(2));
    summary.paid_bdt = Number(summary.paid_bdt.toFixed(2));
    summary.channel_task_coins = Number(summary.channel_task_coins.toFixed(2));
    summary.liability_paise = liabilityPaise;

    res.json({
      range,
      group,
      from: formatDhakaDayKey(fromMs),
      to: formatDhakaDayKey(toMs),
      starsToTakaEstimate: getNumericSetting('stars_to_taka_estimate', 1.8),
      summary,
      series,
    });
  });

  // ── Settings ───────────────────────────────────────────────────────────────
  router.get('/settings', (req, res) => {
    res.json({
      settings: getSafeSettingsForClient(),
      botStatus: botManager.getStatus(),
      clientIp: normalizeIp(getClientIp(req)),
    });
  });

  router.post('/settings', async (req, res) => {
    try {
      const current = getSafeSettingsForClient();
      const updates = validateAndNormalizeSettings(req.body || {});

      // Safety guard against accidentally locking out current admin IP
      if (updates.admin_ip_allowlist && !req.body?.confirm_ip_allowlist) {
        const myIp = normalizeIp(getClientIp(req));
        const list = updates.admin_ip_allowlist
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        const wouldAllowMe =
          myIp === '127.0.0.1' ||
          myIp === '::1' ||
          list.some((e) => (e.endsWith('*') ? myIp.startsWith(e.slice(0, -1)) : myIp === e));
        if (!wouldAllowMe) {
          return res.status(400).json({
            error: `Your current IP (${myIp}) is not in the allowlist. Add ${myIp} or check confirmation to avoid locking yourself out.`,
          });
        }
      }

      const needsReconnect =
        req.body?.restart === true ||
        updates.bot_token !== undefined ||
        (updates.bot_mode !== undefined && updates.bot_mode !== current.bot_mode) ||
        (updates.webhook_url !== undefined && updates.webhook_url !== current.webhook_url);

      if (Object.keys(updates).length > 0) {
        saveSettings(updates);
        const loggedUpdates = { ...updates };
        if (loggedUpdates.bot_token) loggedUpdates.bot_token = '[REDACTED]';
        logAdminAction({
          action: 'settings_updated',
          category: 'settings',
          target: 'bot_settings',
          details: loggedUpdates,
          ip: getClientIp(req),
        });
      }

      const channelsChanged =
        updates.channel_username !== undefined || updates.required_channels_json !== undefined;

      let testResult = null;
      if (needsReconnect) {
        await botManager.restart();
        testResult = await botManager.testConnection();
        logAdminAction({
          action: 'bot_restarted',
          category: 'settings',
          target: 'bot',
          details: { status: botManager.getStatus().status },
          ip: getClientIp(req),
        });
      } else if (channelsChanged) {
        botManager.channelErrors.clear();
        testResult = await botManager.testConnection();
      }

      res.json({
        ok: true,
        settings: getSafeSettingsForClient(),
        botStatus: botManager.getStatus(),
        testResult,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/settings/test', async (req, res) => {
    try {
      const tokenOverride = String(req.body?.bot_token || '').trim();
      const channelsOverride = [];
      if (req.body?.channel_link || req.body?.channel_id) {
        const norm = validateAndNormalizeSettings({
          channel_link: req.body.channel_link,
          channel_id: req.body.channel_id,
        });
        if (norm.channel_username) {
          channelsOverride.push({ chat_id: norm.channel_username, label: norm.channel_username });
        }
      }
      if (req.body?.required_channels !== undefined) {
        const extra = parseRequiredChannelsInput(req.body.required_channels);
        for (const ch of extra) {
          if (!channelsOverride.some((x) => x.chat_id.toLowerCase() === ch.chat_id.toLowerCase())) {
            channelsOverride.push(ch);
          }
        }
      }
      const result = await botManager.testConnection({
        tokenOverride,
        channelsOverride: channelsOverride.length > 0 ? channelsOverride : null,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/settings/reconnect', async (req, res) => {
    await botManager.restart();
    logAdminAction({
      action: 'bot_restarted',
      category: 'settings',
      target: 'bot',
      details: { status: botManager.getStatus().status },
      ip: getClientIp(req),
    });
    res.json({ ok: true, botStatus: botManager.getStatus() });
  });

  // ── Help & Bot Content (EN / BN) ───────────────────────────────────────────
  router.get('/content', (req, res) => {
    const lang = req.query.lang === 'bn' ? 'bn' : 'en';
    const defs = getDefaults();
    res.json({
      lang,
      texts: getAllTexts(lang),
      defaults: lang === 'bn' ? defs.texts_bn || defs.texts : defs.texts,
    });
  });

  router.post('/content', (req, res) => {
    try {
      const lang = req.body?.lang === 'bn' ? 'bn' : 'en';
      const textsInput = req.body?.texts && typeof req.body.texts === 'object' ? req.body.texts : req.body;
      const texts = saveTexts(textsInput || {}, lang);
      logAdminAction({
        action: 'content_updated',
        category: 'content',
        target: `bot_texts_${lang}`,
        details: { lang, keys: Object.keys(textsInput || {}) },
        ip: getClientIp(req),
      });
      res.json({ ok: true, lang, texts });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/content/reset', (req, res) => {
    try {
      const lang = req.body?.lang === 'bn' ? 'bn' : 'en';
      const key = String(req.body?.key || '');
      const value = resetTextToDefault(key, lang);
      logAdminAction({
        action: 'content_reset',
        category: 'content',
        target: `${key}:${lang}`,
        ip: getClientIp(req),
      });
      res.json({ ok: true, key, lang, value });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Backup & Restore ───────────────────────────────────────────────────────
  router.get('/backups', (req, res) => {
    res.json({ backups: listBackups() });
  });

  router.post('/backups', async (req, res) => {
    try {
      const info = await createBackup({ prefix: 'manual', log: true, ip: getClientIp(req) });
      res.json({ ok: true, backup: info });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/backups/:filename', (req, res) => {
    try {
      const filePath = getBackupFilePath(req.params.filename);
      logAdminAction({
        action: 'backup_downloaded',
        category: 'backups',
        target: req.params.filename,
        ip: getClientIp(req),
      });
      res.download(filePath, req.params.filename);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.post(
    '/backups/restore',
    express.raw({ type: 'application/octet-stream', limit: '100mb' }),
    async (req, res) => {
      try {
        let buffer = null;
        if (Buffer.isBuffer(req.body)) {
          buffer = req.body;
        } else if (req.body && typeof req.body.data === 'string') {
          buffer = Buffer.from(req.body.data, 'base64');
        }
        if (!buffer || buffer.length === 0) {
          return res.status(400).json({ error: 'No backup file provided.' });
        }
        await restoreFromBuffer(buffer, { botManager, ip: getClientIp(req) });
        res.json({ ok: true, botStatus: botManager.getStatus() });
      } catch (err) {
        res.status(400).json({ error: err.message });
      }
    }
  );

  // ── Activity Logs ──────────────────────────────────────────────────────────
  router.get('/logs', (req, res) => {
    const category = String(req.query.category || 'all');
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 50;
    const data = getAdminLogs({ category, limit, offset: (page - 1) * limit });
    res.json({
      rows: data.rows,
      total: data.total,
      page,
      totalPages: Math.max(Math.ceil(data.total / limit), 1),
    });
  });

  // ── Stars Promotion Marketplace & Campaigns ────────────────────────────────
  router.get('/stars/settings', (req, res) => {
    res.json({ settings: getSafeSettingsForClient() });
  });

  router.post('/stars/settings', (req, res) => {
    try {
      const allowedKeys = [
        'stars_enabled',
        'stars_per_join',
        'reward_coins_per_join',
        'min_users',
        'max_users',
        'stars_packages',
        'require_campaign_approval',
        'retention_days',
        'daily_channel_task_cap',
        'stars_to_taka_estimate',
      ];
      const filtered = {};
      for (const k of allowedKeys) {
        if (req.body && req.body[k] !== undefined) {
          filtered[k] = req.body[k];
        }
      }
      const updates = validateAndNormalizeSettings(filtered);
      if (Object.keys(updates).length > 0) {
        saveSettings(updates);
        logAdminAction({
          action: 'stars_settings_updated',
          category: 'stars',
          target: 'stars_marketplace',
          details: updates,
          ip: getClientIp(req),
        });
      }
      res.json({ ok: true, settings: getSafeSettingsForClient() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/campaigns', (req, res) => {
    const status = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();
    const page = Math.max(Number(req.query.page) || 1, 1);
    res.json(listCampaignsAdmin({ status, search, page, limit: 25 }));
  });

  router.post('/campaigns/:id/action', (req, res) => {
    try {
      const campaign = adminUpdateCampaign({
        campaignId: Number(req.params.id),
        action: String(req.body?.action || '').trim(),
        reason: String(req.body?.reason || '').trim(),
        ip: getClientIp(req),
      });
      res.json({ ok: true, campaign });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/campaigns/:id/joins', (req, res) => {
    const db = getDb();
    const cid = Number(req.params.id);
    const campaign = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    const data = listCampaignJoinsAdmin(cid, { limit: 150, offset: 0 });
    res.json({ campaign, ...data });
  });

  router.post('/campaigns/joins/:joinId/reverse', (req, res) => {
    try {
      const result = clawbackJoinAndFreeSlot({
        joinId: Number(req.params.joinId),
        newStatus: 'reversed',
        reason: String(req.body?.reason || '').trim() || 'Reversed by administrator',
        ip: getClientIp(req),
      });
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/stars/orders', (req, res) => {
    const status = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();
    const page = Math.max(Number(req.query.page) || 1, 1);
    res.json(listStarsOrdersAdmin({ status, search, page, limit: 25 }));
  });

  router.post('/stars/orders/:orderId/refund', async (req, res) => {
    try {
      const order = await refundStarsOrder({
        orderId: req.params.orderId,
        telegram: botManager.bot?.telegram,
        reason: String(req.body?.reason || '').trim() || 'Admin refund',
        ip: getClientIp(req),
      });
      res.json({ ok: true, order });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/export/stars-orders', (req, res) => {
    const db = getDb();
    logAdminAction({
      action: 'csv_exported',
      category: 'stars',
      target: 'stars_orders.csv',
      ip: getClientIp(req),
    });

    const stmt = db.prepare(
      `SELECT o.*, u.username AS owner_username
       FROM stars_orders o
       LEFT JOIN users u ON u.id = o.owner_user_id
       ORDER BY o.created_at DESC`
    );

    sendCsvDownload(
      res,
      `stars-orders-${formatDhakaDayKey(Date.now())}.csv`,
      [
        'Order ID',
        'Owner Telegram ID',
        'Owner Username',
        'Channel ID',
        'Channel Username',
        'Target Joins',
        'Stars Paid',
        'Reward Coins/Join',
        'Status',
        'Telegram Payment Charge ID',
        'Campaign ID',
        'Error / Note',
        'Created At',
        'Paid At',
        'Refunded At',
      ],
      function* () {
        for (const o of stmt.iterate()) {
          yield [
            o.order_id,
            o.owner_user_id,
            o.owner_username ? `@${o.owner_username}` : '',
            o.channel_id,
            o.channel_username || '',
            o.target_joins,
            o.stars_amount,
            unitsToCoins(o.reward_units_per_join),
            o.status,
            o.telegram_payment_charge_id || '',
            o.campaign_id || '',
            o.error_note || '',
            new Date(o.created_at).toISOString(),
            o.paid_at ? new Date(o.paid_at).toISOString() : '',
            o.refunded_at ? new Date(o.refunded_at).toISOString() : '',
          ];
        }
      }
    );
  });

  return router;
}

module.exports = { createAdminRouter };
