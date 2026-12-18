'use strict';

const { getDb, runImmediate } = require('../database/db');
const { getSetting } = require('./settings');
const { logAdminAction } = require('./audit');

const VALID_AUDIENCES = new Set([
  'all',
  'verified',
  'unverified',
  'active7d',
  'has_withdrawn',
  'min_referrals',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateBroadcastHtml(rawHtml) {
  const html = String(rawHtml || '').trim();
  if (!html) {
    throw new Error('Broadcast message cannot be empty.');
  }
  if (html.length > 4000) {
    throw new Error('Broadcast message exceeds Telegram 4,000-character limit.');
  }
  if (/<\s*(script|style|iframe|object|embed)\b/i.test(html)) {
    throw new Error('Disallowed HTML tag in broadcast message.');
  }
  return html;
}

function buildAudienceQuery(audience, filter = {}) {
  const aud = VALID_AUDIENCES.has(audience) ? audience : 'all';
  const where = ['u.is_blocked = 0', 'u.bot_blocked = 0'];
  const params = [];

  if (aud === 'verified') {
    where.push('u.is_verified = 1');
  } else if (aud === 'unverified') {
    where.push('u.is_verified = 0');
  } else if (aud === 'active7d') {
    where.push('u.last_active_at >= ?');
    params.push(Date.now() - 7 * 24 * 60 * 60 * 1000);
  } else if (aud === 'has_withdrawn') {
    where.push(`EXISTS (SELECT 1 FROM withdrawals w WHERE w.user_id = u.id)`);
  } else if (aud === 'min_referrals') {
    const minRefs = Math.max(1, Math.floor(Number(filter?.min_referrals) || 1));
    where.push(
      `(SELECT COUNT(*) FROM referrals r WHERE r.referrer_id = u.id AND r.status = 'completed') >= ?`
    );
    params.push(minRefs);
  }

  return {
    audience: aud,
    whereSql: `WHERE ${where.join(' AND ')}`,
    params,
  };
}

function countAudience(audience, filter = {}) {
  const db = getDb();
  const { whereSql, params } = buildAudienceQuery(audience, filter);
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM users u ${whereSql}`).get(...params);
  return Number(row?.cnt || 0);
}

function getAudienceIds(audience, filter = {}) {
  const db = getDb();
  const { whereSql, params } = buildAudienceQuery(audience, filter);
  return db
    .prepare(`SELECT u.id FROM users u ${whereSql} ORDER BY u.id ASC`)
    .all(...params)
    .map((r) => r.id);
}

const activeJobs = new Map();

async function processBroadcast(broadcastId, botManager) {
  if (activeJobs.has(broadcastId)) return;
  const state = { cancelled: false };
  activeJobs.set(broadcastId, state);

  try {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM broadcasts WHERE id = ?`).get(broadcastId);
    if (!row || row.status === 'cancelled') return;

    const telegram = botManager?.bot?.telegram;
    if (!telegram) {
      db.prepare(
        `UPDATE broadcasts SET status = 'failed', last_error = ?, completed_at = ? WHERE id = ?`
      ).run('Bot is not connected.', Date.now(), broadcastId);
      return;
    }

    let filterObj = {};
    try {
      filterObj = row.filter_json ? JSON.parse(row.filter_json) : {};
    } catch (_) {
      filterObj = {};
    }

    const userIds = getAudienceIds(row.audience, filterObj);
    const startedAt = Date.now();
    db.prepare(
      `UPDATE broadcasts SET status = 'sending', total_targets = ?, started_at = ? WHERE id = ?`
    ).run(userIds.length, startedAt, broadcastId);

    let sent = 0;
    let failed = 0;
    let blocked = 0;
    let lastError = null;

    const updateProgress = db.prepare(
      `UPDATE broadcasts SET sent_count = ?, failed_count = ?, blocked_count = ?, last_error = ? WHERE id = ?`
    );
    const markBlocked = db.prepare(`UPDATE users SET bot_blocked = 1 WHERE id = ?`);

    for (let i = 0; i < userIds.length; i++) {
      if (state.cancelled) {
        updateProgress.run(sent, failed, blocked, lastError, broadcastId);
        db.prepare(
          `UPDATE broadcasts SET status = 'cancelled', completed_at = ? WHERE id = ?`
        ).run(Date.now(), broadcastId);
        return;
      }

      const fresh = db.prepare(`SELECT status FROM broadcasts WHERE id = ?`).get(broadcastId);
      if (fresh?.status === 'cancelled') {
        state.cancelled = true;
        return;
      }

      const uid = userIds[i];
      let delivered = false;
      for (let attempt = 0; attempt < 2 && !delivered; attempt++) {
        try {
          await telegram.sendMessage(uid, row.message_html, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          });
          sent++;
          delivered = true;
        } catch (err) {
          const code = err?.response?.error_code;
          const retryAfter = err?.response?.parameters?.retry_after;
          const desc = String(err?.response?.description || err?.message || 'Send error');

          if (code === 429 && retryAfter) {
            await sleep((Number(retryAfter) + 1) * 1000);
            continue;
          }
          if (
            code === 403 ||
            desc.toLowerCase().includes('blocked') ||
            desc.toLowerCase().includes('deactivated') ||
            desc.toLowerCase().includes('chat not found')
          ) {
            markBlocked.run(uid);
            blocked++;
            failed++;
          } else {
            failed++;
            lastError = desc.slice(0, 200);
          }
          break;
        }
      }

      if (i % 10 === 9 || i === userIds.length - 1) {
        updateProgress.run(sent, failed, blocked, lastError, broadcastId);
      }

      // ~25 messages per second throttle
      if (i < userIds.length - 1) {
        await sleep(40);
      }
    }

    db.prepare(
      `UPDATE broadcasts
       SET status = 'completed',
           sent_count = ?,
           failed_count = ?,
           blocked_count = ?,
           last_error = ?,
           completed_at = ?
       WHERE id = ?`
    ).run(sent, failed, blocked, lastError, Date.now(), broadcastId);
  } catch (err) {
    try {
      getDb()
        .prepare(`UPDATE broadcasts SET status = 'failed', last_error = ?, completed_at = ? WHERE id = ?`)
        .run(String(err.message || 'Broadcast failed').slice(0, 200), Date.now(), broadcastId);
    } catch (_) {
      // ignore
    }
  } finally {
    activeJobs.delete(broadcastId);
  }
}

function createBroadcast({ messageHtml, audience = 'all', filter = {}, botManager, ip = null }) {
  const html = validateBroadcastHtml(messageHtml);
  const aud = VALID_AUDIENCES.has(audience) ? audience : 'all';
  const cleanFilter =
    aud === 'min_referrals'
      ? { min_referrals: Math.max(1, Math.floor(Number(filter?.min_referrals) || 1)) }
      : {};

  if (!botManager?.bot?.telegram) {
    throw new Error('Bot must be connected before sending a broadcast.');
  }

  const totalTargets = countAudience(aud, cleanFilter);
  if (totalTargets === 0) {
    throw new Error('No reachable users match the selected audience filter.');
  }

  const record = runImmediate((db) => {
    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO broadcasts (
          message_html, audience, filter_json, status, total_targets, created_at
        ) VALUES (?, ?, ?, 'queued', ?, ?)`
      )
      .run(html, aud, JSON.stringify(cleanFilter), totalTargets, now);

    logAdminAction({
      action: 'broadcast_started',
      category: 'content',
      target: `#${res.lastInsertRowid}`,
      details: { audience: aud, filter: cleanFilter, total_targets: totalTargets },
      ip,
    });

    return db.prepare(`SELECT * FROM broadcasts WHERE id = ?`).get(res.lastInsertRowid);
  });

  setImmediate(() => {
    processBroadcast(record.id, botManager).catch(() => {});
  });

  return record;
}

function cancelBroadcast(broadcastId, ip = null) {
  const id = Number(broadcastId);
  const db = getDb();
  const row = db.prepare(`SELECT * FROM broadcasts WHERE id = ?`).get(id);
  if (!row) throw new Error('Broadcast not found.');
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
    throw new Error(`Broadcast is already ${row.status}.`);
  }

  const job = activeJobs.get(id);
  if (job) job.cancelled = true;
  db.prepare(`UPDATE broadcasts SET status = 'cancelled', completed_at = ? WHERE id = ?`).run(
    Date.now(),
    id
  );
  logAdminAction({
    action: 'broadcast_cancelled',
    category: 'content',
    target: `#${id}`,
    ip,
  });
  return db.prepare(`SELECT * FROM broadcasts WHERE id = ?`).get(id);
}

async function sendTestBroadcast({ messageHtml, botManager }) {
  const html = validateBroadcastHtml(messageHtml);
  const adminTgId = getSetting('admin_telegram_id', '').trim();
  if (!adminTgId) {
    throw new Error('Set "Admin Telegram ID" in Bot Settings first to send a test message.');
  }
  if (!botManager?.bot?.telegram) {
    throw new Error('Bot must be connected to send a test message.');
  }
  await botManager.bot.telegram.sendMessage(Number(adminTgId), html, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  return { sentTo: adminTgId };
}

function listBroadcasts(limit = 30) {
  const db = getDb();
  return db
    .prepare(`SELECT * FROM broadcasts ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(limit);
}

module.exports = {
  VALID_AUDIENCES,
  validateBroadcastHtml,
  countAudience,
  createBroadcast,
  cancelBroadcast,
  sendTestBroadcast,
  listBroadcasts,
};
