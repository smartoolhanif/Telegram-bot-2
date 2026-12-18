'use strict';

const { getDb, runImmediate } = require('../database/db');
const { logAdminAction } = require('./audit');

function listPromos() {
  const db = getDb();
  return db
    .prepare(`SELECT * FROM promo_events ORDER BY active DESC, starts_at DESC, id DESC`)
    .all();
}

function getActiveReferralPromo(now = Date.now()) {
  const db = getDb();
  return (
    db
      .prepare(
        `SELECT *
         FROM promo_events
         WHERE active = 1
           AND type = 'referral_multiplier'
           AND starts_at <= ?
           AND ends_at >= ?
         ORDER BY multiplier DESC, id DESC
         LIMIT 1`
      )
      .get(now, now) || null
  );
}

function validatePromoInput(payload) {
  const name = String(payload?.name || '').trim();
  if (!name || name.length > 100) {
    throw new Error('Promo event name is required (max 100 characters).');
  }
  const type = String(payload?.type || 'referral_multiplier').trim();
  if (type !== 'referral_multiplier') {
    throw new Error('Invalid promo type.');
  }
  const multiplier = Number(payload?.multiplier);
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 20) {
    throw new Error('Multiplier must be between 1.0 and 20.0.');
  }
  const startsAt = Number(payload?.starts_at);
  const endsAt = Number(payload?.ends_at);
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) {
    throw new Error('End time must be after start time.');
  }
  const active = payload?.active === false || payload?.active === 0 || payload?.active === '0' ? 0 : 1;

  return {
    name,
    type,
    multiplier: Number(multiplier.toFixed(2)),
    starts_at: Math.floor(startsAt),
    ends_at: Math.floor(endsAt),
    active,
  };
}

function createPromo(payload, ip = null) {
  const data = validatePromoInput(payload);
  const now = Date.now();
  return runImmediate((db) => {
    const res = db
      .prepare(
        `INSERT INTO promo_events (name, type, multiplier, starts_at, ends_at, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(data.name, data.type, data.multiplier, data.starts_at, data.ends_at, data.active, now, now);

    logAdminAction({
      action: 'promo_created',
      category: 'settings',
      target: `#${res.lastInsertRowid}`,
      details: data,
      ip,
    });

    return db.prepare(`SELECT * FROM promo_events WHERE id = ?`).get(res.lastInsertRowid);
  });
}

function updatePromo(id, payload, ip = null) {
  const promoId = Number(id);
  if (!Number.isInteger(promoId) || promoId <= 0) {
    throw new Error('Invalid promo ID.');
  }
  return runImmediate((db) => {
    const existing = db.prepare(`SELECT * FROM promo_events WHERE id = ?`).get(promoId);
    if (!existing) throw new Error('Promo event not found.');

    const merged = validatePromoInput({
      name: payload?.name !== undefined ? payload.name : existing.name,
      type: payload?.type !== undefined ? payload.type : existing.type,
      multiplier: payload?.multiplier !== undefined ? payload.multiplier : existing.multiplier,
      starts_at: payload?.starts_at !== undefined ? payload.starts_at : existing.starts_at,
      ends_at: payload?.ends_at !== undefined ? payload.ends_at : existing.ends_at,
      active: payload?.active !== undefined ? payload.active : existing.active,
    });

    const now = Date.now();
    db.prepare(
      `UPDATE promo_events
       SET name = ?, type = ?, multiplier = ?, starts_at = ?, ends_at = ?, active = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      merged.name,
      merged.type,
      merged.multiplier,
      merged.starts_at,
      merged.ends_at,
      merged.active,
      now,
      promoId
    );

    logAdminAction({
      action: 'promo_updated',
      category: 'settings',
      target: `#${promoId}`,
      details: merged,
      ip,
    });

    return db.prepare(`SELECT * FROM promo_events WHERE id = ?`).get(promoId);
  });
}

function deletePromo(id, ip = null) {
  const promoId = Number(id);
  return runImmediate((db) => {
    const existing = db.prepare(`SELECT * FROM promo_events WHERE id = ?`).get(promoId);
    if (!existing) throw new Error('Promo event not found.');
    db.prepare(`DELETE FROM promo_events WHERE id = ?`).run(promoId);
    logAdminAction({
      action: 'promo_deleted',
      category: 'settings',
      target: `#${promoId}`,
      details: { name: existing.name },
      ip,
    });
    return true;
  });
}

module.exports = {
  listPromos,
  getActiveReferralPromo,
  createPromo,
  updatePromo,
  deletePromo,
};
