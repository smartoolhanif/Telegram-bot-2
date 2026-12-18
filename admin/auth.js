'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { DATA_DIR, getDb, ensureDataDir } = require('../database/db');
const { getSessionSecret, encryptSecret, decryptSecret } = require('../services/secrets');
const { isIpAllowed } = require('../services/settings');
const { logAdminAction } = require('../services/audit');
const {
  generateSecretBase32,
  verifyTotp,
  buildOtpAuthUri,
  generateBackupCodes,
  consumeBackupCode,
} = require('../services/totp');

const INITIAL_PASSWORD_FILE = path.join(DATA_DIR, 'INITIAL_ADMIN_PASSWORD.txt');
const BCRYPT_COST = 12;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

class SQLiteSessionStore extends session.Store {
  get(sid, cb) {
    try {
      const db = getDb();
      const row = db
        .prepare(`SELECT sess, expired FROM sessions WHERE sid = ?`)
        .get(sid);
      if (!row) return cb(null, null);
      if (row.expired <= Date.now()) {
        db.prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
        return cb(null, null);
      }
      return cb(null, JSON.parse(row.sess));
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      const db = getDb();
      const maxAge = sess?.cookie?.maxAge || SESSION_TTL_MS;
      const expired = Date.now() + maxAge;
      db.prepare(
        `INSERT OR REPLACE INTO sessions (sid, sess, expired) VALUES (?, ?, ?)`
      ).run(sid, JSON.stringify(sess), expired);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      const db = getDb();
      db.prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  touch(sid, sess, cb) {
    return this.set(sid, sess, cb);
  }
}

function cleanupExpiredSessions() {
  try {
    const db = getDb();
    db.prepare(`DELETE FROM sessions WHERE expired <= ?`).run(Date.now());
  } catch (_) {
    // ignore
  }
}

function ensureAdminExists() {
  const db = getDb();
  const count = db.prepare(`SELECT COUNT(*) AS cnt FROM admins`).get().cnt;
  if (count > 0) return;

  ensureDataDir();
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(14);
  let initialPass = '';
  for (let i = 0; i < 14; i++) {
    initialPass += chars[bytes[i] % chars.length];
  }

  const hash = bcrypt.hashSync(initialPass, BCRYPT_COST);
  db.prepare(
    `INSERT INTO admins (password_hash, must_change_password, created_at) VALUES (?, 1, ?)`
  ).run(hash, Date.now());

  fs.writeFileSync(
    INITIAL_PASSWORD_FILE,
    `Initial Admin Password: ${initialPass}\nChange this password immediately in Bot Settings after logging in.\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  console.log('====================================================');
  console.log(`INITIAL ADMIN PASSWORD: ${initialPass}`);
  console.log(`Saved to: ${INITIAL_PASSWORD_FILE}`);
  console.log('====================================================');
}

function validatePasswordPolicy(password) {
  const p = String(password || '');
  if (p.length < 10) {
    return 'Password must be at least 10 characters long.';
  }
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) {
    return 'Password must contain both letters and numbers.';
  }
  return null;
}

const loginAttempts = new Map();

function getClientIp(req) {
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return { locked: false };
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) {
    const remainingSec = Math.ceil((entry.lockedUntil - Date.now()) / 1000);
    return { locked: true, remainingSec };
  }
  return { locked: false };
}

function recordFailedLogin(ip) {
  const entry = loginAttempts.get(ip) || { failures: 0, lockouts: 0, lockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= 5) {
    entry.failures = 0;
    entry.lockouts += 1;
    const lockMinutes = Math.min(15 * Math.pow(2, entry.lockouts - 1), 24 * 60);
    entry.lockedUntil = Date.now() + lockMinutes * 60 * 1000;
    loginAttempts.set(ip, entry);
    return { justLocked: true, lockMinutes };
  }
  loginAttempts.set(ip, entry);
  return { justLocked: false };
}

function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

function createSessionMiddleware() {
  const secret = getSessionSecret();
  const httpsSession = session({
    name: 'tgbot_admin_sid',
    store: new SQLiteSessionStore(),
    secret,
    proxy: true,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'none',
      secure: true,
      maxAge: SESSION_TTL_MS,
    },
  });
  const httpSession = session({
    name: 'tgbot_admin_sid',
    store: new SQLiteSessionStore(),
    secret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      maxAge: SESSION_TTL_MS,
    },
  });
  return (req, res, next) =>
    req.secure ? httpsSession(req, res, next) : httpSession(req, res, next);
}

function requireAllowedIp(req, res, next) {
  const ip = getClientIp(req);
  if (!isIpAllowed(ip)) {
    logAdminAction({
      action: 'admin_ip_blocked',
      category: 'logins',
      target: req.path,
      ip,
    });
    return res.status(403).json({ error: 'Access denied from this IP address.' });
  }
  return next();
}

function requireAdminAuth(req, res, next) {
  const ip = getClientIp(req);
  if (!isIpAllowed(ip)) {
    logAdminAction({
      action: 'admin_ip_blocked',
      category: 'logins',
      target: req.path,
      ip,
    });
    return res.status(403).json({ error: 'Access denied from this IP address.' });
  }

  if (!req.session || !req.session.adminId) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const method = req.method.toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const origin = req.get('origin');
    const host = req.get('host');
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          return res.status(403).json({ error: 'Cross-origin request rejected.' });
        }
      } catch (_) {
        return res.status(403).json({ error: 'Invalid origin header.' });
      }
    }
    const csrfHeader = req.get('x-csrf-token') || '';
    if (!req.session.csrfToken || csrfHeader !== req.session.csrfToken) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
    }
  }
  return next();
}

function removeInitialPasswordFile() {
  try {
    if (fs.existsSync(INITIAL_PASSWORD_FILE)) {
      fs.unlinkSync(INITIAL_PASSWORD_FILE);
    }
  } catch (_) {
    // ignore
  }
}

function changeAdminPassword({ adminId, currentPassword, newPassword, currentSid, ip }) {
  const db = getDb();
  const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(adminId);
  if (!admin) throw new Error('Admin account not found.');

  if (!bcrypt.compareSync(String(currentPassword || ''), admin.password_hash)) {
    throw new Error('Current password is incorrect.');
  }

  const policyError = validatePasswordPolicy(newPassword);
  if (policyError) {
    throw new Error(policyError);
  }

  const hash = bcrypt.hashSync(String(newPassword), BCRYPT_COST);
  db.prepare(`UPDATE admins SET password_hash = ?, must_change_password = 0 WHERE id = ?`).run(
    hash,
    adminId
  );

  if (currentSid) {
    db.prepare(`DELETE FROM sessions WHERE sid <> ?`).run(currentSid);
  }

  removeInitialPasswordFile();

  logAdminAction({
    action: 'password_changed',
    category: 'logins',
    target: 'admin',
    details: { signed_out_other_sessions: true },
    ip,
  });
}

function resetPasswordCli(newPassword) {
  const policyError = validatePasswordPolicy(newPassword);
  if (policyError) {
    throw new Error(policyError);
  }
  const db = getDb();
  const hash = bcrypt.hashSync(String(newPassword), BCRYPT_COST);
  const admin = db.prepare(`SELECT id FROM admins LIMIT 1`).get();
  if (admin) {
    db.prepare(`UPDATE admins SET password_hash = ?, must_change_password = 0 WHERE id = ?`).run(
      hash,
      admin.id
    );
  } else {
    db.prepare(
      `INSERT INTO admins (password_hash, must_change_password, created_at) VALUES (?, 0, ?)`
    ).run(hash, Date.now());
  }
  db.prepare(`DELETE FROM sessions`).run();
  removeInitialPasswordFile();
}

function verifyAdminSecondFactor(admin, codeInput) {
  const db = getDb();
  if (!admin || !admin.totp_enabled || !admin.totp_secret) {
    return { ok: true, usedBackup: false };
  }
  const secretBase32 = decryptSecret(admin.totp_secret);
  const code = String(codeInput || '').trim();
  if (!code) {
    return { ok: false, error: '2FA code is required.' };
  }
  if (verifyTotp(secretBase32, code)) {
    return { ok: true, usedBackup: false };
  }
  const backupRes = consumeBackupCode(admin.backup_codes_hash, code);
  if (backupRes.matched) {
    db.prepare(`UPDATE admins SET backup_codes_hash = ? WHERE id = ?`).run(
      backupRes.updatedJson,
      admin.id
    );
    return { ok: true, usedBackup: true, remainingBackups: backupRes.remainingCount };
  }
  return { ok: false, error: 'Invalid 2FA or backup code.' };
}

function beginTotpSetup(botUsername = '') {
  const secretBase32 = generateSecretBase32();
  const issuer = botUsername ? `ReferEarn (${botUsername})` : 'ReferEarn Admin';
  const otpauthUri = buildOtpAuthUri({
    secretBase32,
    accountName: 'admin',
    issuer,
  });
  return { secretBase32, otpauthUri };
}

function enableTotp({ adminId, secretBase32, code, currentSid, ip }) {
  const db = getDb();
  const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(adminId);
  if (!admin) throw new Error('Admin account not found.');
  if (!secretBase32) throw new Error('Start 2FA setup first.');
  if (!verifyTotp(secretBase32, code)) {
    throw new Error('Invalid 6-digit verification code. Check your authenticator clock.');
  }

  const { codes, hashed } = generateBackupCodes(8);
  const encSecret = encryptSecret(secretBase32);

  db.prepare(
    `UPDATE admins SET totp_secret = ?, totp_enabled = 1, backup_codes_hash = ? WHERE id = ?`
  ).run(encSecret, JSON.stringify(hashed), adminId);

  if (currentSid) {
    db.prepare(`DELETE FROM sessions WHERE sid <> ?`).run(currentSid);
  }

  logAdminAction({
    action: '2fa_enabled',
    category: 'logins',
    target: 'admin',
    ip,
  });

  return { backupCodes: codes };
}

function disableTotp({ adminId, currentPassword, ip }) {
  const db = getDb();
  const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(adminId);
  if (!admin) throw new Error('Admin account not found.');
  if (!bcrypt.compareSync(String(currentPassword || ''), admin.password_hash)) {
    throw new Error('Current password is incorrect.');
  }
  db.prepare(
    `UPDATE admins SET totp_secret = NULL, totp_enabled = 0, backup_codes_hash = NULL WHERE id = ?`
  ).run(adminId);

  logAdminAction({
    action: '2fa_disabled',
    category: 'logins',
    target: 'admin',
    ip,
  });
}

function regenerateBackupCodes({ adminId, currentPassword, ip }) {
  const db = getDb();
  const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(adminId);
  if (!admin) throw new Error('Admin account not found.');
  if (!admin.totp_enabled) throw new Error('2FA is not enabled.');
  if (!bcrypt.compareSync(String(currentPassword || ''), admin.password_hash)) {
    throw new Error('Current password is incorrect.');
  }
  const { codes, hashed } = generateBackupCodes(8);
  db.prepare(`UPDATE admins SET backup_codes_hash = ? WHERE id = ?`).run(
    JSON.stringify(hashed),
    adminId
  );

  logAdminAction({
    action: '2fa_backup_codes_regenerated',
    category: 'logins',
    target: 'admin',
    ip,
  });

  return { backupCodes: codes };
}

function reset2faCli() {
  const db = getDb();
  db.prepare(
    `UPDATE admins SET totp_secret = NULL, totp_enabled = 0, backup_codes_hash = NULL`
  ).run();
  db.prepare(`DELETE FROM sessions`).run();
}

module.exports = {
  BCRYPT_COST,
  SQLiteSessionStore,
  cleanupExpiredSessions,
  ensureAdminExists,
  validatePasswordPolicy,
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  clearFailedLogins,
  createSessionMiddleware,
  requireAllowedIp,
  requireAdminAuth,
  changeAdminPassword,
  resetPasswordCli,
  verifyAdminSecondFactor,
  beginTotpSetup,
  enableTotp,
  disableTotp,
  regenerateBackupCodes,
  reset2faCli,
};
