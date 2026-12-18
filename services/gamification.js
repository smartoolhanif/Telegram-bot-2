'use strict';

const { getDb, runImmediate } = require('../database/db');
const { getNumericSetting } = require('./settings');
const { coinsToUnits, unitsToCoins } = require('./money');
const { applyLedgerEntry } = require('./ledger');
const { logAdminAction } = require('./audit');
const { assertUserVerifiedForRewardOrWithdrawal } = require('./channelCheck');

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const LEADERBOARD_TTL_MS = 60 * 1000;
const leaderboardCache = {
  month: null,
  all: null,
};

function getDhakaDateKey(now = Date.now()) {
  const shifted = new Date(now + DHAKA_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getPreviousDhakaDateKey(now = Date.now()) {
  return getDhakaDateKey(now - 24 * 60 * 60 * 1000);
}

function getDhakaMonthStartMs(now = Date.now()) {
  const shifted = new Date(now + DHAKA_OFFSET_MS);
  const startUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1, 0, 0, 0, 0);
  return startUtc - DHAKA_OFFSET_MS;
}

function invalidateLeaderboardCache() {
  leaderboardCache.month = null;
  leaderboardCache.all = null;
}

function maskDisplayName(user) {
  const raw = (user.first_name || '').trim();
  const uname = (user.username || '').trim();
  if (raw.length >= 2) {
    if (raw.length <= 3) return `${raw[0]}**`;
    return `${raw.slice(0, 2)}***${raw.slice(-1)}`;
  }
  if (uname.length >= 3) {
    return `@${uname.slice(0, 2)}***${uname.slice(-1)}`;
  }
  const idStr = String(user.id || '');
  return `User ••${idStr.slice(-3)}`;
}

// ── Daily Bonus / Check-In ───────────────────────────────────────────────────
function getDailyStatus(userId, now = Date.now()) {
  const db = getDb();
  const user = db
    .prepare(`SELECT id, current_streak, longest_streak, last_checkin_date FROM users WHERE id = ?`)
    .get(userId);
  if (!user) throw new Error('User not found.');

  const todayKey = getDhakaDateKey(now);
  const yesterdayKey = getPreviousDhakaDateKey(now);
  const existing = db
    .prepare(`SELECT id, streak, reward_units, created_at FROM daily_claims WHERE user_id = ? AND claim_date = ?`)
    .get(userId, todayKey);

  const baseCoins = getNumericSetting('daily_bonus_coins', 5);
  const streakBonusCoins = getNumericSetting('daily_streak_bonus_coins', 2);

  const activeStreak =
    user.last_checkin_date === todayKey || user.last_checkin_date === yesterdayKey
      ? Number(user.current_streak || 0)
      : 0;
  const upcomingStreak = existing ? activeStreak : activeStreak + 1;
  const nextRewardCoins = Number(
    (baseCoins + Math.min(Math.max(upcomingStreak - 1, 0), 6) * streakBonusCoins).toFixed(4)
  );

  return {
    claimedToday: Boolean(existing),
    dateKey: todayKey,
    currentStreak: activeStreak,
    longestStreak: Number(user.longest_streak || 0),
    baseCoins,
    streakBonusCoins,
    nextRewardCoins,
    lastClaim: existing || null,
  };
}

function claimDailyBonus(userId, now = Date.now()) {
  return runImmediate((db) => {
    const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (!user) throw new Error('User not found.');
    if (user.is_blocked) throw new Error('Your account is blocked.');
    assertUserVerifiedForRewardOrWithdrawal(user);

    const todayKey = getDhakaDateKey(now);
    const yesterdayKey = getPreviousDhakaDateKey(now);

    const existing = db
      .prepare(`SELECT * FROM daily_claims WHERE user_id = ? AND claim_date = ?`)
      .get(userId, todayKey);

    if (existing) {
      return {
        alreadyClaimed: true,
        dateKey: todayKey,
        streak: Number(user.current_streak || existing.streak || 1),
        longestStreak: Number(user.longest_streak || 1),
        rewardUnits: existing.reward_units,
        bonusCoins: unitsToCoins(existing.reward_units),
      };
    }

    const nextStreak =
      user.last_checkin_date === yesterdayKey ? Number(user.current_streak || 0) + 1 : 1;
    const longestStreak = Math.max(Number(user.longest_streak || 0), nextStreak);

    const baseCoins = getNumericSetting('daily_bonus_coins', 5);
    const streakBonusCoins = getNumericSetting('daily_streak_bonus_coins', 2);
    const bonusCoins = Number(
      (baseCoins + Math.min(nextStreak - 1, 6) * streakBonusCoins).toFixed(4)
    );
    const rewardUnits = coinsToUnits(bonusCoins);

    db.prepare(
      `INSERT INTO daily_claims (user_id, claim_date, streak, reward_units, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(userId, todayKey, nextStreak, rewardUnits, now);

    db.prepare(
      `UPDATE users
       SET current_streak = ?, longest_streak = ?, last_checkin_date = ?
       WHERE id = ?`
    ).run(nextStreak, longestStreak, todayKey, userId);

    if (rewardUnits > 0) {
      applyLedgerEntry({
        userId,
        type: 'daily_bonus',
        amountUnits: rewardUnits,
        earnedDeltaUnits: rewardUnits,
        refType: 'daily_claim',
        refId: todayKey,
        note: `Daily check-in bonus (${todayKey}, streak ${nextStreak})`,
      });
    }

    return {
      alreadyClaimed: false,
      dateKey: todayKey,
      streak: nextStreak,
      longestStreak,
      rewardUnits,
      bonusCoins,
    };
  });
}

// ── Leaderboard (cached 60s) ─────────────────────────────────────────────────
function computeLeaderboardData(period) {
  const db = getDb();
  const isMonth = period === 'month';
  const monthStart = isMonth ? getDhakaMonthStartMs() : 0;

  const rows = isMonth
    ? db
        .prepare(
          `SELECT u.id, u.first_name, u.username,
                  COUNT(r.id) AS ref_count,
                  COALESCE(SUM(r.reward_units), 0) AS reward_units
           FROM referrals r
           JOIN users u ON u.id = r.referrer_id
           WHERE r.status = 'completed'
             AND u.is_blocked = 0
             AND r.completed_at >= ?
           GROUP BY u.id
           ORDER BY ref_count DESC, MIN(r.completed_at) ASC`
        )
        .all(monthStart)
    : db
        .prepare(
          `SELECT u.id, u.first_name, u.username,
                  COUNT(r.id) AS ref_count,
                  COALESCE(SUM(r.reward_units), 0) AS reward_units
           FROM referrals r
           JOIN users u ON u.id = r.referrer_id
           WHERE r.status = 'completed'
             AND u.is_blocked = 0
           GROUP BY u.id
           ORDER BY ref_count DESC, MIN(r.completed_at) ASC`
        )
        .all();

  const rankByUser = new Map();
  const top10 = [];
  rows.forEach((row, idx) => {
    const rank = idx + 1;
    rankByUser.set(row.id, { rank, count: Number(row.ref_count || 0) });
    if (idx < 10) {
      top10.push({
        rank,
        userId: row.id,
        maskedName: maskDisplayName(row),
        refCount: Number(row.ref_count || 0),
        rewardUnits: Number(row.reward_units || 0),
      });
    }
  });

  return {
    cachedAt: Date.now(),
    top10,
    rankByUser,
    totalRanked: rows.length,
  };
}

function getLeaderboard(period = 'month', userId = null) {
  const key = period === 'all' ? 'all' : 'month';
  const cached = leaderboardCache[key];
  let data = cached;
  if (!cached || Date.now() - cached.cachedAt >= LEADERBOARD_TTL_MS) {
    data = computeLeaderboardData(key);
    leaderboardCache[key] = data;
  }

  const mine = userId ? data.rankByUser.get(Number(userId)) : null;
  return {
    period: key,
    top10: data.top10.map((entry) => ({
      ...entry,
      isMe: userId ? entry.userId === Number(userId) : false,
    })),
    myRank: mine ? mine.rank : null,
    myCount: mine ? mine.count : 0,
    totalRanked: data.totalRanked,
  };
}

// ── Ranks / Badges ───────────────────────────────────────────────────────────
function getRankTiers() {
  const bronzeMin = Math.max(1, getNumericSetting('rank_bronze_min', 10));
  const silverMin = Math.max(bronzeMin, getNumericSetting('rank_silver_min', 50));
  const goldMin = Math.max(silverMin, getNumericSetting('rank_gold_min', 100));

  return [
    {
      key: 'bronze',
      order: 1,
      min: bronzeMin,
      bonusCoins: Math.max(0, getNumericSetting('rank_bronze_bonus', 50)),
      label: '🥉 Bronze',
      labelBn: '🥉 ব্রোঞ্জ',
    },
    {
      key: 'silver',
      order: 2,
      min: silverMin,
      bonusCoins: Math.max(0, getNumericSetting('rank_silver_bonus', 250)),
      label: '🥈 Silver',
      labelBn: '🥈 সিলভার',
    },
    {
      key: 'gold',
      order: 3,
      min: goldMin,
      bonusCoins: Math.max(0, getNumericSetting('rank_gold_bonus', 500)),
      label: '🥇 Gold',
      labelBn: '🥇 গোল্ড',
    },
  ];
}

function getRankByKey(key) {
  const tiers = getRankTiers();
  return tiers.find((t) => t.key === key) || {
    key: 'starter',
    order: 0,
    min: 0,
    bonusCoins: 0,
    label: '🌱 Starter',
    labelBn: '🌱 স্টার্টার',
  };
}

function getUserRankInfo(successfulCount) {
  const count = Number(successfulCount || 0);
  const tiers = getRankTiers();
  let current = {
    key: 'starter',
    order: 0,
    min: 0,
    bonusCoins: 0,
    label: '🌱 Starter',
    labelBn: '🌱 স্টার্টার',
  };
  let next = tiers[0];

  for (let i = 0; i < tiers.length; i++) {
    if (count >= tiers[i].min) {
      current = tiers[i];
      next = tiers[i + 1] || null;
    }
  }

  let progressPct = 100;
  if (next) {
    const span = Math.max(1, next.min - current.min);
    progressPct = Math.min(100, Math.max(0, Math.round(((count - current.min) / span) * 100)));
  }

  return {
    rank: current,
    nextRank: next,
    successfulCount: count,
    progressPct,
    remainingForNext: next ? Math.max(0, next.min - count) : 0,
  };
}

function evaluateAndAwardRankUp(userId) {
  return runImmediate((db) => {
    const user = db.prepare(`SELECT id, highest_rank_key FROM users WHERE id = ?`).get(userId);
    if (!user) return { rankedUp: false };

    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM referrals WHERE referrer_id = ? AND status = 'completed'`)
      .get(userId);
    const successfulCount = Number(countRow?.cnt || 0);
    const info = getUserRankInfo(successfulCount);
    const prevRank = getRankByKey(user.highest_rank_key);

    if (info.rank.order <= prevRank.order || info.rank.order === 0) {
      return { rankedUp: false, currentRank: info.rank, successfulCount };
    }

    db.prepare(`UPDATE users SET highest_rank_key = ? WHERE id = ?`).run(info.rank.key, userId);

    const bonusUnits = coinsToUnits(info.rank.bonusCoins);
    let awardedUnits = 0;
    if (bonusUnits > 0) {
      const already = db
        .prepare(
          `SELECT 1 FROM transactions WHERE user_id = ? AND type = 'rank_bonus' AND ref_type = 'rank' AND ref_id = ?`
        )
        .get(userId, info.rank.key);
      if (!already) {
        applyLedgerEntry({
          userId,
          type: 'rank_bonus',
          amountUnits: bonusUnits,
          earnedDeltaUnits: bonusUnits,
          refType: 'rank',
          refId: info.rank.key,
          note: `Rank up bonus (${info.rank.label})`,
        });
        awardedUnits = bonusUnits;
      }
    }

    return {
      rankedUp: true,
      rank: info.rank,
      bonusUnits: awardedUnits,
      successfulCount,
    };
  });
}

// ── Tasks / Missions ─────────────────────────────────────────────────────────
function validateTaskPayload(payload) {
  const title = String(payload?.title || '').trim();
  const titleBn = String(payload?.title_bn || '').trim() || null;
  const description = String(payload?.description || '').trim();
  const descriptionBn = String(payload?.description_bn || '').trim() || null;
  const taskType = String(payload?.task_type || 'link').trim().toLowerCase();
  const targetUrl = String(payload?.target_url || '').trim();
  const channelId = String(payload?.channel_id || '').trim() || null;
  const rewardCoins = Number(payload?.reward_coins);
  const sortOrder = Number.isFinite(Number(payload?.sort_order)) ? Math.floor(Number(payload.sort_order)) : 0;
  const active = payload?.active === false || payload?.active === 0 || payload?.active === '0' ? 0 : 1;

  if (!title || title.length > 100) {
    throw new Error('Task title is required (max 100 characters).');
  }
  if (!description || description.length > 500) {
    throw new Error('Task description is required (max 500 characters).');
  }
  if (taskType !== 'channel' && taskType !== 'link') {
    throw new Error('Task type must be channel or link.');
  }
  if (!/^https?:\/\/.+/i.test(targetUrl)) {
    throw new Error('Target URL must start with http:// or https://');
  }
  if (taskType === 'channel' && !channelId) {
    throw new Error('Channel @username or -100... ID is required for channel tasks.');
  }
  if (channelId && !/^(@[A-Za-z][A-Za-z0-9_]{3,31}|-100\d{5,})$/.test(channelId)) {
    throw new Error('Channel ID must be @username or -100... numeric ID.');
  }
  if (!Number.isFinite(rewardCoins) || rewardCoins <= 0 || rewardCoins > 1000000) {
    throw new Error('Reward coins must be greater than 0.');
  }

  return {
    title,
    title_bn: titleBn,
    description,
    description_bn: descriptionBn,
    task_type: taskType,
    target_url: targetUrl,
    channel_id: channelId,
    reward_units: coinsToUnits(Number(rewardCoins.toFixed(4))),
    active,
    sort_order: sortOrder,
  };
}

function listAllTasksAdmin() {
  const db = getDb();
  return db
    .prepare(
      `SELECT t.*,
              (SELECT COUNT(*) FROM task_completions tc WHERE tc.task_id = t.id) AS completions_count
       FROM tasks t
       ORDER BY t.active DESC, t.sort_order ASC, t.id DESC`
    )
    .all();
}

function createTask(payload, ip = null) {
  const data = validateTaskPayload(payload);
  const now = Date.now();
  return runImmediate((db) => {
    const res = db
      .prepare(
        `INSERT INTO tasks (
          title, title_bn, description, description_bn, task_type, target_url, channel_id,
          reward_units, active, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.title,
        data.title_bn,
        data.description,
        data.description_bn,
        data.task_type,
        data.target_url,
        data.channel_id,
        data.reward_units,
        data.active,
        data.sort_order,
        now,
        now
      );

    logAdminAction({
      action: 'task_created',
      category: 'settings',
      target: `#${res.lastInsertRowid}`,
      details: { title: data.title, type: data.task_type, reward_coins: unitsToCoins(data.reward_units) },
      ip,
    });

    return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(res.lastInsertRowid);
  });
}

function updateTask(id, payload, ip = null) {
  const taskId = Number(id);
  if (!Number.isInteger(taskId) || taskId <= 0) throw new Error('Invalid task ID.');

  return runImmediate((db) => {
    const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!existing) throw new Error('Task not found.');

    const merged = validateTaskPayload({
      title: payload?.title !== undefined ? payload.title : existing.title,
      title_bn: payload?.title_bn !== undefined ? payload.title_bn : existing.title_bn,
      description: payload?.description !== undefined ? payload.description : existing.description,
      description_bn: payload?.description_bn !== undefined ? payload.description_bn : existing.description_bn,
      task_type: payload?.task_type !== undefined ? payload.task_type : existing.task_type,
      target_url: payload?.target_url !== undefined ? payload.target_url : existing.target_url,
      channel_id: payload?.channel_id !== undefined ? payload.channel_id : existing.channel_id,
      reward_coins:
        payload?.reward_coins !== undefined ? payload.reward_coins : unitsToCoins(existing.reward_units),
      active: payload?.active !== undefined ? payload.active : existing.active,
      sort_order: payload?.sort_order !== undefined ? payload.sort_order : existing.sort_order,
    });

    const now = Date.now();
    db.prepare(
      `UPDATE tasks
       SET title = ?, title_bn = ?, description = ?, description_bn = ?, task_type = ?,
           target_url = ?, channel_id = ?, reward_units = ?, active = ?, sort_order = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      merged.title,
      merged.title_bn,
      merged.description,
      merged.description_bn,
      merged.task_type,
      merged.target_url,
      merged.channel_id,
      merged.reward_units,
      merged.active,
      merged.sort_order,
      now,
      taskId
    );

    logAdminAction({
      action: 'task_updated',
      category: 'settings',
      target: `#${taskId}`,
      details: { title: merged.title, active: merged.active },
      ip,
    });

    return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
  });
}

function deleteTask(id, ip = null) {
  const taskId = Number(id);
  return runImmediate((db) => {
    const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    if (!existing) throw new Error('Task not found.');
    db.prepare(`DELETE FROM tasks WHERE id = ?`).run(taskId);
    logAdminAction({
      action: 'task_deleted',
      category: 'settings',
      target: `#${taskId}`,
      details: { title: existing.title },
      ip,
    });
    return true;
  });
}

function listTasksForUser(userId) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT t.*,
              tc.completed_at
       FROM tasks t
       LEFT JOIN task_completions tc ON tc.task_id = t.id AND tc.user_id = ?
       WHERE t.active = 1
       ORDER BY t.sort_order ASC, t.id ASC`
    )
    .all(userId);
  return rows.map((r) => ({
    ...r,
    completed: Boolean(r.completed_at),
    reward_coins: unitsToCoins(r.reward_units),
  }));
}

async function claimTaskReward({ userId, taskId, telegram = null }) {
  const db = getDb();
  const tid = Number(taskId);
  const task = db.prepare(`SELECT * FROM tasks WHERE id = ? AND active = 1`).get(tid);
  if (!task) {
    throw new Error('Task not found or no longer active.');
  }

  const user = db.prepare(`SELECT id, is_blocked, is_verified FROM users WHERE id = ?`).get(userId);
  if (!user) throw new Error('User not found.');
  if (user.is_blocked) throw new Error('Your account is blocked.');
  assertUserVerifiedForRewardOrWithdrawal(user);

  const existing = db
    .prepare(`SELECT * FROM task_completions WHERE task_id = ? AND user_id = ?`)
    .get(tid, userId);
  if (existing) {
    return { alreadyCompleted: true, task, rewardUnits: 0 };
  }

  if (task.task_type === 'channel') {
    if (!telegram) {
      throw new Error('Bot connection is required to verify channel membership.');
    }
    try {
      const member = await telegram.getChatMember(task.channel_id, userId);
      const st = member?.status;
      const joined =
        st === 'creator' ||
        st === 'administrator' ||
        st === 'member' ||
        (st === 'restricted' && member?.is_member === true);
      if (!joined) {
        const err = new Error(`Please join ${task.channel_id} first before claiming this reward.`);
        err.code = 'TASK_NOT_JOINED';
        throw err;
      }
    } catch (err) {
      if (err.code === 'TASK_NOT_JOINED') throw err;
      throw new Error(
        `Could not verify membership in ${task.channel_id}. Make sure the bot is an admin in that channel.`
      );
    }
  }

  return runImmediate((txDb) => {
    const again = txDb
      .prepare(`SELECT * FROM task_completions WHERE task_id = ? AND user_id = ?`)
      .get(tid, userId);
    if (again) {
      return { alreadyCompleted: true, task, rewardUnits: 0 };
    }

    const now = Date.now();
    txDb
      .prepare(
        `INSERT INTO task_completions (task_id, user_id, reward_units, completed_at) VALUES (?, ?, ?, ?)`
      )
      .run(tid, userId, task.reward_units, now);

    applyLedgerEntry({
      userId,
      type: 'task_reward',
      amountUnits: task.reward_units,
      earnedDeltaUnits: task.reward_units,
      refType: 'task',
      refId: String(tid),
      note: `Task reward: ${task.title}`,
    });

    return {
      alreadyCompleted: false,
      task,
      rewardUnits: task.reward_units,
    };
  });
}

module.exports = {
  getDhakaDateKey,
  getPreviousDhakaDateKey,
  getDhakaMonthStartMs,
  invalidateLeaderboardCache,
  maskDisplayName,
  getDailyStatus,
  claimDailyBonus,
  getLeaderboard,
  getRankTiers,
  getRankByKey,
  getUserRankInfo,
  evaluateAndAwardRankUp,
  listAllTasksAdmin,
  createTask,
  updateTask,
  deleteTask,
  listTasksForUser,
  claimTaskReward,
};
