'use strict';

const crypto = require('crypto');
const { getDb, runImmediate } = require('../database/db');
const {
  getSetting,
  getNumericSetting,
  getBoolSetting,
  getRequiredChannels,
  saveSettings,
} = require('../services/settings');
const { coinsToUnits, calculateCommissionUnits } = require('../services/money');
const { applyLedgerEntry, ensureWallet } = require('../services/ledger');
const { getActiveReferralPromo } = require('../services/promos');
const { evaluateAndAwardRankUp, invalidateLeaderboardCache } = require('../services/gamification');

const REF_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generateUniqueRefCode(db) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const len = attempt < 10 ? 6 : 7;
    const bytes = crypto.randomBytes(len);
    let code = '';
    for (let i = 0; i < len; i++) {
      code += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
    }
    const existing = db.prepare(`SELECT 1 FROM users WHERE ref_code = ?`).get(code);
    if (!existing) return code;
  }
  throw new Error('Failed to generate unique referral code');
}

function parseReferralCodeFromPayload(rawPayload) {
  const payload = String(rawPayload || '').trim();
  if (!payload) {
    return { valid: false, reason: 'empty', code: null, payload: '' };
  }

  let candidate = '';
  const lower = payload.toLowerCase();
  if (/^r[a-z0-9]{4,14}$/.test(lower)) {
    candidate = lower.slice(1);
  } else if (/^ref[_-][a-z0-9]{4,14}$/.test(lower)) {
    candidate = lower.slice(4);
  } else if (/^[a-z0-9]{5,12}$/.test(lower)) {
    candidate = lower;
  } else {
    return { valid: false, reason: 'payload_invalid', code: null, payload: payload.slice(0, 80) };
  }

  return { valid: true, reason: null, code: candidate, payload: payload.slice(0, 80) };
}

function extractStartPayloadFromContext(ctx) {
  if (!ctx) return '';
  if (ctx.startPayload && String(ctx.startPayload).trim()) {
    return String(ctx.startPayload).trim();
  }
  if (ctx.payload && String(ctx.payload).trim()) {
    return String(ctx.payload).trim();
  }
  const text = typeof ctx.message?.text === 'string' ? ctx.message.text.trim() : '';
  if (!text) return '';
  const match = text.match(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([^\s]+))?/i);
  if (match && match[1]) {
    return match[1].trim();
  }
  return '';
}

function logReferralEvent({
  event,
  reason = null,
  userId = null,
  referrerId = null,
  refCode = null,
  payload = null,
  source = 'bot',
  details = null,
}) {
  const now = Date.now();
  const safePayload = payload ? String(payload).slice(0, 80) : null;
  const detailsStr = details ? JSON.stringify(details) : null;

  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO referral_logs (
        event, reason, user_id, referrer_id, ref_code, payload, source, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String(event || 'unknown'),
      reason || null,
      userId ? Number(userId) : null,
      referrerId ? Number(referrerId) : null,
      refCode || null,
      safePayload,
      source || 'bot',
      detailsStr,
      now
    );
  } catch (_) {
    // avoid breaking referral flow if log insert fails
  }

  try {
    console.log(
      JSON.stringify({
        tag: 'REFERRAL',
        event,
        reason,
        userId: userId ? Number(userId) : null,
        referrerId: referrerId ? Number(referrerId) : null,
        refCode: refCode || null,
        payload: safePayload,
        source: source || 'bot',
        ts: now,
      })
    );
  } catch (_) {
    // ignore
  }
}

function wouldCreateCycle(db, userId, candidateReferrerId) {
  if (userId === candidateReferrerId) return true;
  const visited = new Set([userId]);
  let curr = candidateReferrerId;
  let depth = 0;
  while (curr && depth < 100) {
    if (visited.has(curr)) return true;
    visited.add(curr);
    const row = db.prepare(`SELECT referred_by FROM users WHERE id = ?`).get(curr);
    curr = row ? row.referred_by : null;
    depth++;
  }
  return false;
}

function ensureOfficialReferrerUser(preferredUserId = null) {
  return runImmediate((db) => {
    const now = Date.now();
    const prefRaw =
      preferredUserId !== null && preferredUserId !== undefined && String(preferredUserId).trim() !== ''
        ? String(preferredUserId).trim()
        : getSetting('default_referrer_user_id', '').trim() ||
          getSetting('admin_telegram_id', '').trim();

    if (prefRaw && /^\d{1,20}$/.test(prefRaw)) {
      const targetId = Number(prefRaw);
      let row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(targetId);
      if (!row) {
        const refCode = generateUniqueRefCode(db);
        db.prepare(
          `INSERT INTO users (
            id, username, first_name, last_name, ref_code, referred_by,
            is_verified, is_blocked, last_membership_check, created_at, last_active_at
          ) VALUES (?, NULL, 'Official Admin', NULL, ?, NULL, 1, 0, ?, ?, ?)`
        ).run(targetId, refCode, now, now, now);
        ensureWallet(targetId, now);
        row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(targetId);
      } else if (row.is_verified !== 1 && !row.is_blocked) {
        db.prepare(`UPDATE users SET is_verified = 1 WHERE id = ?`).run(targetId);
        row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(targetId);
      }
      if (getSetting('default_referrer_user_id', '') !== String(targetId)) {
        saveSettings({ default_referrer_user_id: String(targetId) });
      }
      return row;
    }

    // Fallback to existing verified official/first user or provision official user id = 1
    const officialId = 1;
    let official = db.prepare(`SELECT * FROM users WHERE id = ?`).get(officialId);
    if (!official) {
      const refCode = generateUniqueRefCode(db);
      db.prepare(
        `INSERT INTO users (
          id, username, first_name, last_name, ref_code, referred_by,
          is_verified, is_blocked, last_membership_check, created_at, last_active_at
        ) VALUES (?, NULL, 'Official Admin', NULL, ?, NULL, 1, 0, ?, ?, ?)`
      ).run(officialId, refCode, now, now, now);
      ensureWallet(officialId, now);
      official = db.prepare(`SELECT * FROM users WHERE id = ?`).get(officialId);
    } else if (official.is_verified !== 1) {
      db.prepare(`UPDATE users SET is_verified = 1 WHERE id = ?`).run(officialId);
      official = db.prepare(`SELECT * FROM users WHERE id = ?`).get(officialId);
    }
    if (getSetting('default_referrer_user_id', '') !== String(officialId)) {
      saveSettings({ default_referrer_user_id: String(officialId) });
    }
    return official;
  });
}

function registerOrTouchUser(tgUser, startPayload = '', source = 'bot') {
  const userId = Number(tgUser.id);
  const username = tgUser.username || null;
  const firstName = tgUser.first_name || 'User';
  const lastName = tgUser.last_name || null;
  const rawPayload = String(startPayload || '').trim();
  const parsed = parseReferralCodeFromPayload(rawPayload);

  return runImmediate((db) => {
    const now = Date.now();
    const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (existing) {
      db.prepare(
        `UPDATE users SET username = ?, first_name = ?, last_name = ?, last_active_at = ? WHERE id = ?`
      ).run(username, firstName, lastName, now, userId);
      ensureWallet(userId, now);

      if (rawPayload) {
        logReferralEvent({
          event: 'referral_rejected',
          reason: 'existing_user',
          userId,
          refCode: parsed.code,
          payload: rawPayload,
          source,
          details: { existing_referred_by: existing.referred_by || null },
        });
      }

      const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      return { user: updated, isNew: false, referralStatus: rawPayload ? 'rejected:existing_user' : null };
    }

    if (rawPayload) {
      logReferralEvent({
        event: 'start_received',
        userId,
        refCode: parsed.code,
        payload: rawPayload,
        source,
      });
    }

    let referrerId = null;
    let rejectionReason = null;

    if (rawPayload) {
      if (!parsed.valid) {
        rejectionReason = parsed.reason || 'payload_invalid';
      } else {
        const referrer = db
          .prepare(`SELECT id, is_blocked, is_verified, ref_code FROM users WHERE LOWER(ref_code) = LOWER(?)`)
          .get(parsed.code);

        if (!referrer) {
          rejectionReason = 'referrer_not_found';
        } else if (referrer.id === userId) {
          rejectionReason = 'self_referral';
        } else if (referrer.is_blocked) {
          rejectionReason = 'referrer_blocked';
        } else if (getBoolSetting('require_verified_referrer', false) && referrer.is_verified !== 1) {
          rejectionReason = 'referrer_not_verified';
        } else if (wouldCreateCycle(db, userId, referrer.id)) {
          rejectionReason = 'cycle_detected';
        } else {
          referrerId = referrer.id;
        }
      }

      if (rejectionReason) {
        logReferralEvent({
          event: 'referral_rejected',
          reason: rejectionReason,
          userId,
          refCode: parsed.code,
          payload: rawPayload,
          source,
        });
      }
    }

    const refCode = generateUniqueRefCode(db);
    db.prepare(
      `INSERT INTO users (
        id, username, first_name, last_name, ref_code, referred_by,
        is_verified, is_blocked, last_membership_check, created_at, last_active_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
    ).run(userId, username, firstName, lastName, refCode, referrerId, now, now);

    ensureWallet(userId, now);

    if (referrerId) {
      db.prepare(
        `INSERT INTO referrals (referrer_id, referred_id, status, created_at) VALUES (?, ?, 'pending', ?)`
      ).run(referrerId, userId, now);
      logReferralEvent({
        event: 'referral_created_pending',
        userId,
        referrerId,
        refCode: parsed.code,
        payload: rawPayload,
        source,
      });
    } else if (rejectionReason === 'referrer_blocked' || rejectionReason === 'referrer_not_verified') {
      const targetRef = db
        .prepare(`SELECT id FROM users WHERE LOWER(ref_code) = LOWER(?)`)
        .get(parsed.code);
      if (targetRef && targetRef.id !== userId) {
        db.prepare(
          `INSERT INTO referrals (referrer_id, referred_id, status, rejection_reason, created_at, completed_at)
           VALUES (?, ?, 'rejected', ?, ?, ?)`
        ).run(targetRef.id, userId, rejectionReason, now, now);
      }
    }

    const created = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    return {
      user: created,
      isNew: true,
      referralStatus: referrerId ? 'pending' : rejectionReason ? `rejected:${rejectionReason}` : null,
      rejectionReason,
    };
  });
}

function completeOnboardingAndReward(userId, { channelsVerified = true } = {}) {
  const requiredChannels = getRequiredChannels();
  if (requiredChannels.length > 0 && !channelsVerified) {
    return { rewarded: false, pendingVerification: true };
  }

  return runImmediate((db) => {
    const now = Date.now();
    db.prepare(
      `UPDATE users SET is_verified = 1, last_membership_check = ? WHERE id = ?`
    ).run(now, userId);

    const referral = db
      .prepare(`SELECT * FROM referrals WHERE referred_id = ? AND status = 'pending'`)
      .get(userId);

    if (!referral) {
      const rejectedRow = db
        .prepare(`SELECT rejection_reason FROM referrals WHERE referred_id = ? AND status = 'rejected'`)
        .get(userId);
      if (rejectedRow) {
        return { rewarded: false, rejected: true, reason: rejectedRow.rejection_reason || 'rejected' };
      }
      return { rewarded: false };
    }

    const referrer = db
      .prepare(`SELECT id, referred_by, is_blocked, is_verified, first_name, lang, ref_code FROM users WHERE id = ?`)
      .get(referral.referrer_id);

    if (!referrer || referrer.is_blocked) {
      db.prepare(
        `UPDATE referrals SET status = 'rejected', rejection_reason = 'referrer_blocked', completed_at = ? WHERE id = ?`
      ).run(now, referral.id);
      logReferralEvent({
        event: 'referral_rejected',
        reason: 'referrer_blocked',
        userId,
        referrerId: referral.referrer_id,
        refCode: referrer?.ref_code || null,
        source: 'verification',
      });
      return { rewarded: false, rejected: true, reason: 'referrer_blocked' };
    }

    const rewardCoins = getNumericSetting('referral_reward', 25);
    const commissionPct = getNumericSetting('commission_percent', 10);
    const baseRewardUnits = coinsToUnits(rewardCoins);
    const activePromo = getActiveReferralPromo(now);
    const multiplier = activePromo ? Number(activePromo.multiplier || 1) : 1;
    const rewardUnits = Math.round(baseRewardUnits * multiplier);

    let uplineId = null;
    let commissionUnits = 0;

    if (referrer.referred_by) {
      const upline = db
        .prepare(`SELECT id, is_blocked FROM users WHERE id = ?`)
        .get(referrer.referred_by);
      if (upline && !upline.is_blocked && rewardUnits > 0) {
        commissionUnits = calculateCommissionUnits(rewardUnits, commissionPct);
        if (commissionUnits > 0) {
          uplineId = upline.id;
        }
      }
    }

    db.prepare(
      `UPDATE referrals
       SET status = 'completed',
           reward_units = ?,
           commission_units = ?,
           upline_id = ?,
           rejection_reason = NULL,
           completed_at = ?
       WHERE id = ?`
    ).run(rewardUnits, commissionUnits, uplineId, now, referral.id);

    const promoSuffix = activePromo ? ` (Promo: ${activePromo.name} ${multiplier}x)` : '';

    if (rewardUnits > 0) {
      applyLedgerEntry({
        userId: referrer.id,
        type: 'referral_reward',
        amountUnits: rewardUnits,
        earnedDeltaUnits: rewardUnits,
        refType: 'referral',
        refId: String(referral.id),
        sourceUserId: userId,
        note: `Referral reward for user ${userId}${promoSuffix}`,
      });
    }

    if (uplineId && commissionUnits > 0) {
      applyLedgerEntry({
        userId: uplineId,
        type: 'commission',
        amountUnits: commissionUnits,
        earnedDeltaUnits: commissionUnits,
        commissionDeltaUnits: commissionUnits,
        refType: 'referral',
        refId: String(referral.id),
        sourceUserId: referrer.id,
        note: `Lifetime commission (${commissionPct}%) from user ${referrer.id}`,
      });
    }

    invalidateLeaderboardCache();
    const rankUp = evaluateAndAwardRankUp(referrer.id);

    logReferralEvent({
      event: 'referral_completed',
      userId,
      referrerId: referrer.id,
      refCode: referrer.ref_code,
      source: 'verification',
      details: { referralId: referral.id, rewardUnits, commissionUnits },
    });

    return {
      rewarded: true,
      referralId: referral.id,
      referrerId: referrer.id,
      referrerFirstName: referrer.first_name,
      referrerLang: referrer.lang || 'en',
      rewardUnits,
      uplineId,
      commissionUnits,
      promo: activePromo ? { id: activePromo.id, name: activePromo.name, multiplier } : null,
      rankUp,
    };
  });
}

function getUserReferralStats(userId) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total_direct,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS successful,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
         COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units
       FROM referrals
       WHERE referrer_id = ?`
    )
    .get(userId);

  const wallet = db
    .prepare(`SELECT total_commission_units FROM wallets WHERE user_id = ?`)
    .get(userId);

  return {
    totalDirect: Number(row?.total_direct || 0),
    successful: Number(row?.successful || 0),
    pending: Number(row?.pending || 0),
    rejected: Number(row?.rejected || 0),
    rewardEarnedUnits: Number(row?.reward_units || 0),
    commissionEarnedUnits: Number(wallet?.total_commission_units || 0),
  };
}

function getRecentReferralDiagnostics({ limit = 50, reason = '', event = '' } = {}) {
  const db = getDb();
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const where = [];
  const params = [];
  if (reason) {
    where.push(`l.reason = ?`);
    params.push(reason);
  }
  if (event) {
    where.push(`l.event = ?`);
    params.push(event);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT l.*,
              u.username AS user_username, u.first_name AS user_first_name,
              ru.username AS referrer_username, ru.first_name AS referrer_first_name
       FROM referral_logs l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN users ru ON ru.id = l.referrer_id
       ${whereSql}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT ?`
    )
    .all(...params, lim);

  const summary = db
    .prepare(
      `SELECT reason, COUNT(*) AS cnt
       FROM referral_logs
       WHERE reason IS NOT NULL
       GROUP BY reason
       ORDER BY cnt DESC`
    )
    .all();

  return { rows, summary };
}

module.exports = {
  generateUniqueRefCode,
  parseReferralCodeFromPayload,
  extractStartPayloadFromContext,
  logReferralEvent,
  ensureOfficialReferrerUser,
  registerOrTouchUser,
  completeOnboardingAndReward,
  getUserReferralStats,
  getRecentReferralDiagnostics,
};
