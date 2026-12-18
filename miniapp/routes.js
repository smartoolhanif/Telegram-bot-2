'use strict';

const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../database/db');
const {
  getSetting,
  getNumericSetting,
  getBoolSetting,
  getSupportUrl,
  getRequiredChannels,
  getStarsPackages,
  renderTemplate,
} = require('../services/settings');
const {
  coinsToUnits,
  formatCoins,
  unitsToPoisha,
  unitsToCoins,
  formatBdt,
} = require('../services/money');
const { getWallet, getUserTransactions } = require('../services/ledger');
const {
  normalizePaymentMethod,
  validatePaymentNumber,
  formatPaymentAccount,
  formatPaymentMethodLabel,
  getUserPaymentInfo,
  hasSavedPaymentAccount,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  getUserWithdrawals,
} = require('../services/withdrawals');
const {
  registerOrTouchUser,
  completeOnboardingAndReward,
  getUserReferralStats,
} = require('../bot/referral');
const { handleRewardNotifications } = require('../bot/handlers');
const { getActiveReferralPromo } = require('../services/promos');
const {
  getDailyStatus,
  claimDailyBonus,
  getLeaderboard,
  getUserRankInfo,
  listTasksForUser,
  claimTaskReward,
  maskDisplayName,
} = require('../services/gamification');
const { verifyUserChannels } = require('../services/channelCheck');
const {
  calculateStarsPrice,
  verifyChannelForPromotion,
  createStarsOrder,
  listPromotedChannelTasksForUser,
  verifyAndClaimChannelCampaign,
  toggleOwnerCampaignPause,
  listOwnerCampaignsAndOrders,
} = require('../services/stars');

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, '');
}

/**
 * Verify Telegram WebApp initData per official Telegram specification:
 * secret_key = HMAC_SHA256("WebAppData", bot_token)
 * expected_hash = HMAC_SHA256(secret_key, data_check_string)
 */
function verifyTelegramInitData(initDataRaw, botToken, maxAgeSec = 86400) {
  if (!initDataRaw || typeof initDataRaw !== 'string' || initDataRaw.length > 8192) {
    return { ok: false, error: 'Missing or invalid initData.' };
  }
  if (!botToken || typeof botToken !== 'string') {
    return { ok: false, error: 'Bot token is not configured.' };
  }

  let params;
  try {
    params = new URLSearchParams(initDataRaw);
  } catch (_) {
    return { ok: false, error: 'Malformed initData.' };
  }

  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
    return { ok: false, error: 'Missing or invalid signature hash.' };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const gotBuf = Buffer.from(hash.toLowerCase(), 'hex');
  const expBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
    return { ok: false, error: 'Invalid Telegram signature.' };
  }

  const authDate = Number(params.get('auth_date'));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: 'Missing auth_date.' };
  }
  if (authDate > nowSec + 300) {
    return { ok: false, error: 'Invalid future auth_date.' };
  }
  if (maxAgeSec > 0 && nowSec - authDate > maxAgeSec) {
    return { ok: false, error: 'Session expired. Please reopen the Mini App from Telegram.' };
  }

  const userJson = params.get('user');
  if (!userJson) {
    return { ok: false, error: 'Missing Telegram user payload.' };
  }

  let tgUser;
  try {
    tgUser = JSON.parse(userJson);
  } catch (_) {
    return { ok: false, error: 'Invalid user payload.' };
  }

  const userId = Number(tgUser?.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    return { ok: false, error: 'Invalid Telegram user ID.' };
  }

  return {
    ok: true,
    user: {
      id: userId,
      first_name: String(tgUser.first_name || 'User'),
      last_name: tgUser.last_name ? String(tgUser.last_name) : null,
      username: tgUser.username ? String(tgUser.username) : null,
      language_code: tgUser.language_code ? String(tgUser.language_code) : null,
    },
    authDate,
    startParam: params.get('start_param') || '',
  };
}

function createMiniAppRouter(botManager) {
  const router = express.Router();
  const rateBuckets = new Map();

  function checkRateLimit(userId, isMutation) {
    const now = Date.now();
    const key = `${userId}:${isMutation ? 'mut' : 'read'}`;
    const limit = isMutation ? 20 : 90;
    const windowMs = 60 * 1000;

    if (rateBuckets.size > 5000) {
      for (const [k, b] of rateBuckets.entries()) {
        if (now - b.start > windowMs) rateBuckets.delete(k);
      }
    }

    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      rateBuckets.set(key, bucket);
    }
    bucket.count++;
    return bucket.count <= limit;
  }

  // Strictly isolated auth: accepts ONLY `Authorization: tma <initData>`, never admin cookies
  router.use((req, res, next) => {
    const authHeader = String(req.get('Authorization') || '');
    if (!authHeader.startsWith('tma ')) {
      return res.status(401).json({ error: 'Missing Telegram Mini App authorization.' });
    }

    const initDataRaw = authHeader.slice(4).trim();
    const botToken = getSetting('bot_token', '').trim();
    if (!botToken) {
      return res.status(503).json({ error: 'Bot is not configured yet.' });
    }

    const verified = verifyTelegramInitData(initDataRaw, botToken);
    if (!verified.ok) {
      return res.status(401).json({ error: verified.error || 'Unauthorized' });
    }

    const isMutation = req.method !== 'GET' && req.method !== 'HEAD';
    if (!checkRateLimit(verified.user.id, isMutation)) {
      return res.status(429).json({ error: 'Too many requests. Please slow down.' });
    }

    if (!getBoolSetting('bot_enabled', true)) {
      return res.status(503).json({
        error: 'Bot is currently under maintenance. Please try again shortly.',
        maintenance: true,
      });
    }

    const { user } = registerOrTouchUser(verified.user, verified.startParam, 'miniapp');
    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been restricted.', blocked: true });
    }

    req.tgUser = verified.user;
    req.dbUser = user;
    next();
  });

  async function verifyChannelStatus(user, force = false) {
    const channels = getRequiredChannels();
    if (channels.length === 0) {
      if (user.is_verified !== 1) {
        const rewardResult = completeOnboardingAndReward(user.id, { channelsVerified: true });
        if (rewardResult?.rewarded && botManager.bot?.telegram) {
          await handleRewardNotifications(botManager.bot.telegram, rewardResult).catch(() => {});
        }
      }
      return { ok: true, joined: true, channels: [], unjoined: [] };
    }

    const check = await verifyUserChannels({
      user,
      telegram: botManager.bot?.telegram || null,
      botManager,
      force,
    });

    if (check.ok && check.joined) {
      const rewardResult = completeOnboardingAndReward(user.id, { channelsVerified: true });
      if (rewardResult?.rewarded && botManager.bot?.telegram) {
        await handleRewardNotifications(botManager.bot.telegram, rewardResult).catch(() => {});
      }
    }

    return check;
  }

  async function requireChannelJoined(req, res) {
    const check = await verifyChannelStatus(req.dbUser, false);
    if (!check.joined) {
      res.status(403).json({
        error: check.error || 'Please join all required Telegram channels first.',
        channel_required: true,
        channel_invite_url: getSetting('channel_invite_url', ''),
        unjoined_channels: check.unjoined || getRequiredChannels(),
      });
      return false;
    }
    const fresh = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(req.dbUser.id);
    if (fresh) req.dbUser = fresh;
    return true;
  }

  function formatWalletSummary(userId) {
    const wallet = getWallet(userId);
    const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
    const availPoisha = unitsToPoisha(wallet.balance_units, coinsPerTaka);
    const reservedPoisha = unitsToPoisha(wallet.reserved_units, coinsPerTaka);
    return {
      balance_units: wallet.balance_units,
      balance_coins: formatCoins(wallet.balance_units),
      balance_coins_num: unitsToCoins(wallet.balance_units),
      balance_bdt: formatBdt(availPoisha),
      balance_taka_floor: Math.floor(availPoisha / 100),
      reserved_units: wallet.reserved_units,
      reserved_coins: formatCoins(wallet.reserved_units),
      reserved_bdt: formatBdt(reservedPoisha),
      total_earned_coins: formatCoins(wallet.total_earned_units),
      total_withdrawn_coins: formatCoins(wallet.total_withdrawn_units),
      total_commission_coins: formatCoins(wallet.total_commission_units),
    };
  }

  router.get('/me', async (req, res) => {
    const check = await verifyChannelStatus(req.dbUser, false);
    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(req.dbUser.id);
    const lang = user.lang === 'bn' ? 'bn' : 'en';

    const stats = getUserReferralStats(user.id);
    const rankInfo = getUserRankInfo(stats.successful);
    const dailyStatus = getDailyStatus(user.id);
    const activePromo = getActiveReferralPromo();

    const botUsername = getSetting('bot_username', '') || botManager.botUsername || '';
    const refLink = botUsername
      ? `https://t.me/${botUsername}?start=r${user.ref_code}`
      : `r${user.ref_code}`;

    const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
    const baseRewardCoins = getNumericSetting('referral_reward', 25);
    const multiplier = activePromo ? Number(activePromo.multiplier || 1) : 1;
    const effectiveUnits = Math.round(coinsToUnits(baseRewardCoins) * multiplier);
    const payInfo = getUserPaymentInfo(user);
    const shareCaption = stripHtml(
      renderTemplate('text_share_caption', { ref_link: refLink, first_name: user.first_name }, lang)
    );

    res.json({
      user: {
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        username: user.username,
        lang,
        ref_code: user.ref_code,
        ref_link: refLink,
        share_caption: shareCaption,
        channel_verified: Boolean(check.joined),
        has_payment_account: hasSavedPaymentAccount(user),
        payment_method: payInfo.method,
        payment_method_label: payInfo.methodLabel,
        payment_account_masked: payInfo.number
          ? formatPaymentAccount(payInfo.method, payInfo.number, { masked: true })
          : '',
      },
      wallet: formatWalletSummary(user.id),
      stats,
      rank: {
        key: rankInfo.rank.key,
        label: rankInfo.rank.label,
        label_bn: rankInfo.rank.labelBn,
        next_label: rankInfo.nextRank ? rankInfo.nextRank.label : null,
        next_label_bn: rankInfo.nextRank ? rankInfo.nextRank.labelBn : null,
        next_min: rankInfo.nextRank ? rankInfo.nextRank.min : null,
        remaining_for_next: rankInfo.remainingForNext,
        progress_pct: rankInfo.progressPct,
      },
      daily: dailyStatus,
      promo: activePromo
        ? {
            id: activePromo.id,
            name: activePromo.name,
            multiplier: Number(activePromo.multiplier),
            ends_at: activePromo.ends_at,
          }
        : null,
      settings: {
        bot_username: botUsername,
        channel_invite_url: getSetting('channel_invite_url', ''),
        channel_username: getSetting('channel_username', ''),
        required_channels: getRequiredChannels(),
        unjoined_channels: check.unjoined || [],
        support_username: getSetting('support_username', ''),
        support_url: getSupportUrl(getSetting('support_username', '')),
        coins_per_taka: coinsPerTaka,
        referral_reward: baseRewardCoins,
        effective_reward_coins: formatCoins(effectiveUnits),
        effective_reward_bdt: formatBdt(unitsToPoisha(effectiveUnits, coinsPerTaka)),
        commission_percent: getNumericSetting('commission_percent', 10),
        min_withdrawal: getNumericSetting('min_withdrawal', 25),
        max_withdrawal: getNumericSetting('max_withdrawal', 1000),
        daily_withdrawal_limit_per_user: getNumericSetting('daily_withdrawal_limit_per_user', 0),
        max_pending_withdrawals_per_user: getNumericSetting('max_pending_withdrawals_per_user', 0),
        stars_enabled: getBoolSetting('stars_enabled', true),
        stars_per_join: getNumericSetting('stars_per_join', 2),
        reward_coins_per_join: getNumericSetting('reward_coins_per_join', 20),
        min_users: getNumericSetting('min_users', 20),
        max_users: getNumericSetting('max_users', 10000),
        stars_packages: getStarsPackages(),
        retention_days: getNumericSetting('retention_days', 3),
      },
    });
  });

  router.post('/recheck-channel', async (req, res) => {
    const check = await verifyChannelStatus(req.dbUser, true);
    if (!check.ok) {
      return res.status(503).json({
        error: check.error || 'Could not verify channel membership right now.',
        joined: false,
        unjoined_channels: check.unjoined || getRequiredChannels(),
      });
    }
    return res.json({
      joined: Boolean(check.joined),
      unjoined_channels: check.unjoined || [],
    });
  });

  router.post('/language', (req, res) => {
    const nextLang = req.body?.lang === 'bn' ? 'bn' : 'en';
    getDb().prepare(`UPDATE users SET lang = ? WHERE id = ?`).run(nextLang, req.dbUser.id);
    res.json({ ok: true, lang: nextLang });
  });

  router.post('/daily-checkin', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    try {
      const result = claimDailyBonus(req.dbUser.id);
      const status = getDailyStatus(req.dbUser.id);
      res.json({
        ok: true,
        ...result,
        bonus_coins_formatted: formatCoins(result.rewardUnits),
        daily: status,
        wallet: formatWalletSummary(req.dbUser.id),
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/leaderboard', (req, res) => {
    const period = req.query.period === 'all' ? 'all' : 'month';
    const lb = getLeaderboard(period, req.dbUser.id);
    res.json({
      period: lb.period,
      my_rank: lb.myRank,
      my_count: lb.myCount,
      total_ranked: lb.totalRanked,
      top10: lb.top10.map((entry) => ({
        rank: entry.rank,
        masked_name: entry.maskedName,
        ref_count: entry.refCount,
        reward_coins: formatCoins(entry.rewardUnits),
        is_me: entry.isMe,
      })),
    });
  });

  router.get('/tasks', (req, res) => {
    const tasks = listTasksForUser(req.dbUser.id);
    res.json({
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        title_bn: t.title_bn,
        description: t.description,
        description_bn: t.description_bn,
        task_type: t.task_type,
        target_url: t.target_url,
        reward_coins: formatCoins(t.reward_units),
        completed: t.completed,
        completed_at: t.completed_at || null,
      })),
    });
  });

  router.post('/tasks/:id/claim', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      return res.status(400).json({ error: 'Invalid task ID.' });
    }
    try {
      const result = await claimTaskReward({
        userId: req.dbUser.id,
        taskId,
        telegram: botManager.bot?.telegram || null,
      });
      res.json({
        ok: true,
        already_completed: result.alreadyCompleted,
        reward_coins: formatCoins(result.rewardUnits || 0),
        wallet: formatWalletSummary(req.dbUser.id),
      });
    } catch (err) {
      res.status(err.code === 'TASK_NOT_JOINED' ? 403 : 400).json({
        error: err.message,
        code: err.code || null,
      });
    }
  });

  router.get('/channel-tasks', (req, res) => {
    const items = listPromotedChannelTasksForUser(req.dbUser.id);
    res.json({
      retention_days: getNumericSetting('retention_days', 3),
      tasks: items,
    });
  });

  router.post('/channel-tasks/:id/claim', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    const campaignId = Number(req.params.id);
    if (!Number.isInteger(campaignId) || campaignId <= 0) {
      return res.status(400).json({ error: 'Invalid campaign ID.' });
    }
    try {
      const result = await verifyAndClaimChannelCampaign({
        userId: req.dbUser.id,
        campaignId,
        telegram: botManager.bot?.telegram || null,
        botManager,
      });
      res.json({
        ok: true,
        already_completed: result.alreadyCompleted,
        reward_coins: formatCoins(result.rewardUnits || 0),
        wallet: formatWalletSummary(req.dbUser.id),
      });
    } catch (err) {
      const status =
        err.code === 'CHANNEL_TASK_NOT_JOINED' || err.code === 'CHANNEL_NOT_VERIFIED'
          ? 403
          : err.code === 'RATE_LIMITED'
          ? 429
          : 400;
      res.status(status).json({
        error: err.message,
        code: err.code || null,
      });
    }
  });

  router.get('/promote/my-campaigns', (req, res) => {
    const { campaigns, orders } = listOwnerCampaignsAndOrders(req.dbUser.id);
    res.json({ campaigns, orders });
  });

  router.post('/promote/verify-channel', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    if (!getBoolSetting('stars_enabled', true)) {
      return res.status(400).json({ error: 'Channel promotion is currently disabled.' });
    }
    try {
      const channelInfo = await verifyChannelForPromotion({
        ownerUserId: req.dbUser.id,
        rawInput: req.body?.channel || '',
        telegram: botManager.bot?.telegram || null,
      });
      res.json({ ok: true, channel: channelInfo });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/promote/quote', (req, res) => {
    try {
      const price = calculateStarsPrice(req.body?.target_joins);
      res.json({ ok: true, price });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/promote/create-invoice', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    if (!getBoolSetting('stars_enabled', true)) {
      return res.status(400).json({ error: 'Channel promotion is currently disabled.' });
    }
    const telegram = botManager.bot?.telegram;
    if (!telegram) {
      return res.status(503).json({ error: 'Bot connection is unavailable right now.' });
    }
    try {
      const channelInfo = await verifyChannelForPromotion({
        ownerUserId: req.dbUser.id,
        rawInput: req.body?.channel || '',
        telegram,
      });
      const { order, price, invoice } = createStarsOrder({
        ownerUserId: req.dbUser.id,
        channelInfo,
        targetJoins: req.body?.target_joins,
      });
      const invoiceLink = await telegram.createInvoiceLink(invoice);
      res.json({
        ok: true,
        order_id: order.order_id,
        stars_amount: price.starsAmount,
        target_joins: price.targetJoins,
        invoice_link: invoiceLink,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/promote/campaigns/:id/toggle', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    try {
      const campaign = toggleOwnerCampaignPause({
        ownerUserId: req.dbUser.id,
        campaignId: req.params.id,
      });
      res.json({ ok: true, campaign });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/referrals', (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);
    const offset = (page - 1) * limit;
    const db = getDb();

    const total = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM referrals WHERE referrer_id = ?`).get(req.dbUser.id)
        ?.cnt || 0
    );
    const rows = db
      .prepare(
        `SELECT r.id, r.status, r.reward_units, r.created_at, r.completed_at,
                u.id AS ref_user_id, u.first_name, u.username
         FROM referrals r
         JOIN users u ON u.id = r.referred_id
         WHERE r.referrer_id = ?
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(req.dbUser.id, limit, offset);

    res.json({
      page,
      total,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      rows: rows.map((r) => ({
        id: r.id,
        display_name: maskDisplayName({
          id: r.ref_user_id,
          first_name: r.first_name,
          username: r.username,
        }),
        status: r.status,
        reward_coins: formatCoins(r.reward_units || 0),
        created_at: r.created_at,
        completed_at: r.completed_at,
      })),
    });
  });

  router.get('/transactions', (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);
    const offset = (page - 1) * limit;
    const { rows, total } = getUserTransactions(req.dbUser.id, { limit, offset });

    res.json({
      page,
      total,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      rows: rows.map((tx) => ({
        id: tx.id,
        type: tx.type,
        amount_units: tx.amount_units,
        amount_coins: formatCoins(Math.abs(tx.amount_units)),
        is_positive: tx.amount_units >= 0,
        note: tx.note || '',
        created_at: tx.created_at,
      })),
    });
  });

  router.get('/withdrawals', (req, res) => {
    const rows = getUserWithdrawals(req.dbUser.id, 20);
    res.json({
      rows: rows.map((w) => ({
        id: w.id,
        amount_bdt: formatBdt(w.amount_paise),
        amount_taka: Math.floor(w.amount_paise / 100),
        coins: formatCoins(w.coins_units),
        payment_method: w.payment_method,
        payment_method_label: formatPaymentMethodLabel(w.payment_method),
        account_masked: formatPaymentAccount(w.payment_method, w.payment_number || w.upi_id, {
          masked: true,
        }),
        status: w.status,
        payment_ref: w.payment_ref || null,
        admin_note: w.admin_note || null,
        created_at: w.created_at,
      })),
    });
  });

  router.post('/payment-account', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    const norm = normalizePaymentMethod(req.body?.method);
    if (!norm.valid) {
      return res.status(400).json({ error: norm.error });
    }
    const checkNum = validatePaymentNumber(req.body?.number);
    if (!checkNum.valid) {
      return res.status(400).json({ error: checkNum.error });
    }

    const legacyLabel = `${norm.label}: ${checkNum.number}`;
    getDb()
      .prepare(
        `UPDATE users SET payment_method = ?, payment_number = ?, upi_id = ? WHERE id = ?`
      )
      .run(norm.method, checkNum.number, legacyLabel, req.dbUser.id);

    res.json({
      ok: true,
      payment_method: norm.method,
      payment_method_label: norm.label,
      payment_account_masked: formatPaymentAccount(norm.method, checkNum.number, { masked: true }),
    });
  });

  router.post('/withdrawals', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    const amountTaka = Number(req.body?.amount_taka);
    try {
      const w = createWithdrawalRequest({
        userId: req.dbUser.id,
        amountTaka,
      });
      res.json({
        ok: true,
        withdrawal: {
          id: w.id,
          amount_bdt: formatBdt(w.amount_paise),
          coins: formatCoins(w.coins_units),
          status: w.status,
          account_masked: formatPaymentAccount(w.payment_method, w.payment_number || w.upi_id, {
            masked: true,
          }),
          created_at: w.created_at,
        },
        wallet: formatWalletSummary(req.dbUser.id),
      });
    } catch (err) {
      res.status(400).json({
        error: err.message,
        code: err.code || null,
        meta: err.meta || null,
      });
    }
  });

  router.post('/withdrawals/:id/cancel', async (req, res) => {
    if (!(await requireChannelJoined(req, res))) return;
    try {
      const w = cancelWithdrawalByUser({
        userId: req.dbUser.id,
        withdrawalId: req.params.id,
      });
      res.json({
        ok: true,
        withdrawal_id: w.id,
        wallet: formatWalletSummary(req.dbUser.id),
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}

module.exports = {
  verifyTelegramInitData,
  createMiniAppRouter,
};
