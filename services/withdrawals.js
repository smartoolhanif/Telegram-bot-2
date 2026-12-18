'use strict';

const { getDb, runImmediate } = require('../database/db');
const { getNumericSetting } = require('./settings');
const { takaToUnits, formatBdt, formatCoins } = require('./money');
const { applyLedgerEntry, ensureWallet } = require('./ledger');
const { logAdminAction } = require('./audit');
const { assertUserVerifiedForRewardOrWithdrawal } = require('./channelCheck');

const PAYMENT_METHODS = {
  bkash: 'bKash',
  nagad: 'Nagad',
  rocket: 'Rocket',
};

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

function getDhakaDayWindowMs(now = Date.now()) {
  const shifted = new Date(now + DHAKA_OFFSET_MS);
  const startShifted = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate()
  );
  const startMs = startShifted - DHAKA_OFFSET_MS;
  const endMs = startMs + 24 * 60 * 60 * 1000;
  return { startMs, endMs };
}

function normalizePaymentMethod(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'bkash') return { valid: true, method: 'bkash', label: 'bKash' };
  if (key === 'nagad') return { valid: true, method: 'nagad', label: 'Nagad' };
  if (key === 'rocket') return { valid: true, method: 'rocket', label: 'Rocket' };
  return { valid: false, error: 'Payment method must be bKash, Nagad, or Rocket.' };
}

function formatPaymentMethodLabel(method) {
  const key = String(method || '').trim().toLowerCase();
  return PAYMENT_METHODS[key] || '';
}

function validatePaymentNumber(raw) {
  let num = String(raw || '').trim().replace(/[\s\-()]/g, '');
  if (num.startsWith('+880')) {
    num = '0' + num.slice(4);
  } else if (num.startsWith('880') && num.length === 13) {
    num = '0' + num.slice(3);
  }
  if (!/^01[3-9]\d{8}$/.test(num)) {
    return {
      valid: false,
      error: 'Invalid Bangladesh mobile number. Enter an 11-digit number starting with 01 (e.g. 01712345678).',
    };
  }
  return { valid: true, number: num };
}

function maskPaymentNumber(number) {
  if (!number || typeof number !== 'string') return 'Not set';
  const clean = number.trim();
  if (clean.length < 7) return clean;
  return `${clean.slice(0, 3)}••••${clean.slice(-4)}`;
}

function formatPaymentAccount(method, number, { masked = false } = {}) {
  const label = formatPaymentMethodLabel(method);
  const num = masked ? maskPaymentNumber(number) : number;
  if (!num || num === 'Not set') return 'Not set';
  return label ? `${label} · ${num}` : num;
}

function hasSavedPaymentAccount(user) {
  return Boolean(user && ((user.payment_method && user.payment_number) || user.upi_id));
}

function getUserPaymentInfo(user) {
  if (!user) return { method: '', methodLabel: '', number: '' };
  if (user.payment_method && user.payment_number) {
    return {
      method: user.payment_method,
      methodLabel: formatPaymentMethodLabel(user.payment_method),
      number: user.payment_number,
    };
  }
  if (user.upi_id) {
    return {
      method: '',
      methodLabel: '',
      number: user.upi_id,
    };
  }
  return { method: '', methodLabel: '', number: '' };
}

function createWithdrawalRequest({ userId, amountTaka, amountRupees }) {
  const taka = Number(amountTaka !== undefined ? amountTaka : amountRupees);
  if (!Number.isInteger(taka) || taka <= 0) {
    throw new Error('Withdrawal amount must be a whole number of Taka.');
  }

  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
  const dailyLimitTaka = getNumericSetting('daily_withdrawal_limit_per_user', 0);
  const maxPending = getNumericSetting('max_pending_withdrawals_per_user', 0);

  if (taka < minW) {
    throw new Error(`Minimum withdrawal is ৳${minW}.`);
  }
  if (taka > maxW) {
    throw new Error(`Maximum withdrawal is ৳${maxW} per request.`);
  }

  const amountPoisha = taka * 100;
  const coinsUnits = takaToUnits(taka, coinsPerTaka);

  return runImmediate((db) => {
    const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (!user) {
      throw new Error('User not found.');
    }
    if (user.is_blocked) {
      throw new Error('Your account is blocked.');
    }
    assertUserVerifiedForRewardOrWithdrawal(user);

    const payInfo = getUserPaymentInfo(user);
    if (!payInfo.number) {
      throw new Error('Please set your bKash, Nagad, or Rocket number first.');
    }

    if (maxPending > 0) {
      const pendingCount = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM withdrawals WHERE user_id = ? AND status IN ('pending', 'approved')`
        )
        .get(userId).cnt;
      if (pendingCount >= maxPending) {
        const err = new Error(
          `You already have ${pendingCount} open withdrawal requests (max ${maxPending}).`
        );
        err.code = 'MAX_PENDING';
        err.meta = { pending_count: pendingCount, max_pending: maxPending };
        throw err;
      }
    }

    const now = Date.now();
    if (dailyLimitTaka > 0) {
      const { startMs, endMs } = getDhakaDayWindowMs(now);
      const todayRow = db
        .prepare(
          `SELECT COALESCE(SUM(amount_paise), 0) AS total_paise
           FROM withdrawals
           WHERE user_id = ?
             AND status NOT IN ('rejected', 'cancelled')
             AND created_at >= ?
             AND created_at < ?`
        )
        .get(userId, startMs, endMs);
      const usedPaise = Number(todayRow?.total_paise || 0);
      const limitPaise = dailyLimitTaka * 100;
      if (usedPaise + amountPoisha > limitPaise) {
        const remainingBdt = Math.max(0, Math.floor((limitPaise - usedPaise) / 100));
        const err = new Error(
          `Daily withdrawal limit of ৳${dailyLimitTaka} exceeded. Remaining today: ৳${remainingBdt}.`
        );
        err.code = 'DAILY_LIMIT';
        err.meta = { daily_limit: dailyLimitTaka, remaining_bdt: remainingBdt };
        throw err;
      }
    }

    ensureWallet(userId);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);
    if (wallet.balance_units < coinsUnits) {
      throw new Error('Insufficient coin balance.');
    }

    const accountLabel = payInfo.methodLabel
      ? `${payInfo.methodLabel}: ${payInfo.number}`
      : payInfo.number;

    const res = db
      .prepare(
        `INSERT INTO withdrawals (
          user_id, coins_units, amount_paise, coins_per_rupee, upi_id, payment_method, payment_number, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(
        userId,
        coinsUnits,
        amountPoisha,
        coinsPerTaka,
        accountLabel,
        payInfo.method || null,
        payInfo.number,
        now,
        now
      );

    const withdrawalId = res.lastInsertRowid;

    applyLedgerEntry({
      userId,
      type: 'withdrawal_reserve',
      amountUnits: -coinsUnits,
      reservedDeltaUnits: coinsUnits,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Withdrawal request #${withdrawalId} (${formatBdt(amountPoisha)} via ${accountLabel})`,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function cancelWithdrawalByUser({ userId, withdrawalId }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w || w.user_id !== userId) {
      throw new Error('Withdrawal request not found.');
    }
    if (w.status !== 'pending') {
      throw new Error('Only pending withdrawal requests can be cancelled.');
    }

    const now = Date.now();
    db.prepare(
      `UPDATE withdrawals SET status = 'cancelled', updated_at = ?, processed_at = ? WHERE id = ?`
    ).run(now, now, withdrawalId);

    applyLedgerEntry({
      userId,
      type: 'withdrawal_refund',
      amountUnits: w.coins_units,
      reservedDeltaUnits: -w.coins_units,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Cancelled by user (#${withdrawalId})`,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function approveWithdrawal({ withdrawalId, note = '', ip = null }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'pending') {
      throw new Error(`Cannot approve a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    const cleanNote = String(note || '').trim() || null;
    db.prepare(
      `UPDATE withdrawals SET status = 'approved', admin_note = COALESCE(?, admin_note), updated_at = ? WHERE id = ?`
    ).run(cleanNote, now, withdrawalId);

    logAdminAction({
      action: 'withdrawal_approved',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_bdt: formatBdt(w.amount_paise),
        coins: formatCoins(w.coins_units),
        payment_method: formatPaymentMethodLabel(w.payment_method) || undefined,
        payment_number: w.payment_number || w.upi_id,
        note: cleanNote,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function markWithdrawalPaid({ withdrawalId, paymentRef = '', note = '', ip = null }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'pending' && w.status !== 'approved') {
      throw new Error(`Cannot mark paid a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    const cleanRef = String(paymentRef || '').trim() || null;
    const cleanNote = String(note || '').trim() || null;

    db.prepare(
      `UPDATE withdrawals
       SET status = 'paid',
           payment_ref = ?,
           admin_note = COALESCE(?, admin_note),
           updated_at = ?,
           processed_at = ?
       WHERE id = ?`
    ).run(cleanRef, cleanNote, now, now, withdrawalId);

    ensureWallet(w.user_id, now);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(w.user_id);
    if (wallet.reserved_units < w.coins_units) {
      throw new Error('Reserved coin balance mismatch.');
    }

    db.prepare(
      `UPDATE wallets
       SET reserved_units = reserved_units - ?,
           total_withdrawn_units = total_withdrawn_units + ?,
           updated_at = ?
       WHERE user_id = ?`
    ).run(w.coins_units, w.coins_units, now, w.user_id);

    logAdminAction({
      action: 'withdrawal_paid',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_bdt: formatBdt(w.amount_paise),
        coins: formatCoins(w.coins_units),
        payment_method: formatPaymentMethodLabel(w.payment_method) || undefined,
        payment_number: w.payment_number || w.upi_id,
        payment_ref: cleanRef,
        note: cleanNote,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function rejectWithdrawal({ withdrawalId, reason, ip = null }) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Rejection reason is required.');
  }

  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status === 'paid') {
      throw new Error('A paid withdrawal cannot be rejected.');
    }
    if (w.status !== 'pending' && w.status !== 'approved') {
      throw new Error(`Cannot reject a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    db.prepare(
      `UPDATE withdrawals
       SET status = 'rejected',
           admin_note = ?,
           updated_at = ?,
           processed_at = ?
       WHERE id = ?`
    ).run(cleanReason, now, now, withdrawalId);

    applyLedgerEntry({
      userId: w.user_id,
      type: 'withdrawal_refund',
      amountUnits: w.coins_units,
      reservedDeltaUnits: -w.coins_units,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Rejected: ${cleanReason}`,
    });

    logAdminAction({
      action: 'withdrawal_rejected',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_bdt: formatBdt(w.amount_paise),
        coins: formatCoins(w.coins_units),
        reason: cleanReason,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function bulkApproveWithdrawals({ ids = [], note = '', ip = null }) {
  const cleanIds = Array.from(new Set(ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)));
  if (cleanIds.length === 0) {
    throw new Error('Select at least one withdrawal request.');
  }
  if (cleanIds.length > 100) {
    throw new Error('Maximum 100 requests per bulk action.');
  }

  const succeeded = [];
  const failed = [];
  for (const id of cleanIds) {
    try {
      const w = approveWithdrawal({ withdrawalId: id, note, ip });
      succeeded.push(w);
    } catch (err) {
      failed.push({ id, error: err.message });
    }
  }

  logAdminAction({
    action: 'withdrawal_bulk_approved',
    category: 'payments',
    target: `${succeeded.length}/${cleanIds.length}`,
    details: { ids: cleanIds, succeeded_ids: succeeded.map((w) => w.id), failed },
    ip,
  });

  return { succeeded, failed };
}

function bulkRejectWithdrawals({ ids = [], reason, ip = null }) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Rejection reason is required for bulk reject.');
  }
  const cleanIds = Array.from(new Set(ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)));
  if (cleanIds.length === 0) {
    throw new Error('Select at least one withdrawal request.');
  }
  if (cleanIds.length > 100) {
    throw new Error('Maximum 100 requests per bulk action.');
  }

  const succeeded = [];
  const failed = [];
  for (const id of cleanIds) {
    try {
      const w = rejectWithdrawal({ withdrawalId: id, reason: cleanReason, ip });
      succeeded.push(w);
    } catch (err) {
      failed.push({ id, error: err.message });
    }
  }

  logAdminAction({
    action: 'withdrawal_bulk_rejected',
    category: 'payments',
    target: `${succeeded.length}/${cleanIds.length}`,
    details: { ids: cleanIds, reason: cleanReason, succeeded_ids: succeeded.map((w) => w.id), failed },
    ip,
  });

  return { succeeded, failed };
}

function updateWithdrawalRef({ withdrawalId, paymentRef, note = null, ip = null }) {
  const cleanRef = String(paymentRef || '').trim();
  if (!cleanRef) {
    throw new Error('Payment reference is required.');
  }

  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'paid') {
      throw new Error('Payment reference can only be updated on paid withdrawals.');
    }

    const now = Date.now();
    const cleanNote = note !== null && note !== undefined ? String(note).trim() || null : w.admin_note;
    db.prepare(
      `UPDATE withdrawals SET payment_ref = ?, admin_note = ?, updated_at = ? WHERE id = ?`
    ).run(cleanRef, cleanNote, now, withdrawalId);

    logAdminAction({
      action: 'withdrawal_ref_updated',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: { payment_ref: cleanRef, note: cleanNote },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function getUserWithdrawals(userId, limit = 10) {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(userId, limit);
}

module.exports = {
  PAYMENT_METHODS,
  getDhakaDayWindowMs,
  normalizePaymentMethod,
  formatPaymentMethodLabel,
  validatePaymentNumber,
  maskPaymentNumber,
  formatPaymentAccount,
  hasSavedPaymentAccount,
  getUserPaymentInfo,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
  bulkApproveWithdrawals,
  bulkRejectWithdrawals,
  updateWithdrawalRef,
  getUserWithdrawals,
};
