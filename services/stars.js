'use strict';

const crypto = require('crypto');
const { getDb, runImmediate } = require('../database/db');
const {
  getNumericSetting,
  getBoolSetting,
  getStarsPackages,
  getRequiredChannels,
} = require('./settings');
const { coinsToUnits, unitsToCoins, formatCoins } = require('./money');
const { applyLedgerEntry, ensureWallet } = require('./ledger');
const { logAdminAction } = require('./audit');
const { isMemberStatusJoined, assertUserVerifiedForRewardOrWithdrawal } = require('./channelCheck');
const { getDhakaDayWindowMs } = require('./withdrawals');

const CHANNEL_TASK_VERIFY_COOLDOWN = new Map();

function checkChannelTaskVerifyRateLimit(userId) {
  const now = Date.now();
  if (CHANNEL_TASK_VERIFY_COOLDOWN.size > 5000) {
    for (const [k, v] of CHANNEL_TASK_VERIFY_COOLDOWN.entries()) {
      if (now - v.start > 60000) CHANNEL_TASK_VERIFY_COOLDOWN.delete(k);
    }
  }
  const key = String(userId);
  let bucket = CHANNEL_TASK_VERIFY_COOLDOWN.get(key);
  if (!bucket || now - bucket.start > 60000) {
    bucket = { start: now, count: 0 };
    CHANNEL_TASK_VERIFY_COOLDOWN.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > 12) {
    const err = new Error('Too many verification attempts. Please wait a minute and try again.');
    err.code = 'RATE_LIMITED';
    throw err;
  }
}

function calculateStarsPrice(targetJoinsRaw) {
  if (!getBoolSetting('stars_enabled', true)) {
    throw new Error('Channel promotion with Telegram Stars is currently disabled.');
  }

  const targetJoins = Number(targetJoinsRaw);
  const minUsers = Math.max(1, getNumericSetting('min_users', 20));
  const maxUsers = Math.max(minUsers, getNumericSetting('max_users', 10000));

  if (!Number.isInteger(targetJoins) || targetJoins < minUsers || targetJoins > maxUsers) {
    throw new Error(`Target joins must be a whole number between ${minUsers} and ${maxUsers}.`);
  }

  const starsPerJoin = Math.max(1, getNumericSetting('stars_per_join', 2));
  const rewardCoinsPerJoin = Math.max(0.0001, getNumericSetting('reward_coins_per_join', 20));
  const rewardUnitsPerJoin = coinsToUnits(rewardCoinsPerJoin);
  const packages = getStarsPackages();
  const matchedPkg = packages.find((p) => Number(p.joins) === targetJoins) || null;
  const discountPct = matchedPkg ? Number(matchedPkg.discount_pct || 0) : 0;

  const baseStars = targetJoins * starsPerJoin;
  const starsAmount = Math.max(1, Math.round(baseStars * (1 - discountPct / 100)));
  const packageLabel = matchedPkg
    ? `${targetJoins} Joins Package${discountPct > 0 ? ` (${discountPct}% off)` : ''}`
    : `Custom (${targetJoins} Joins)`;

  return {
    targetJoins,
    starsPerJoin,
    baseStars,
    discountPct,
    starsAmount,
    packageLabel,
    rewardCoinsPerJoin,
    rewardUnitsPerJoin,
  };
}

function parseSubmittedChannelLookup(rawInput, forwardedChat = null) {
  if (forwardedChat && (forwardedChat.type === 'channel' || forwardedChat.type === 'supergroup')) {
    return {
      lookup: forwardedChat.id,
      providedUsername: forwardedChat.username ? `@${forwardedChat.username}` : '',
    };
  }

  const raw = String(rawInput || '').trim();
  if (!raw) {
    throw new Error('Enter a public channel @username, https://t.me/channel link, or forward a post from your channel.');
  }

  if (/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/\+/i.test(raw)) {
    throw new Error('Please use your channel’s public @username (or forward a post from the channel) so users can join.');
  }

  const match = raw.match(/^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i);
  if (match) {
    return {
      lookup: `@${match[1]}`,
      providedUsername: `@${match[1]}`,
    };
  }

  throw new Error('Invalid channel. Send @channelname, https://t.me/channelname, or forward a post from your channel.');
}

async function verifyChannelForPromotion({ ownerUserId, rawInput = '', forwardedChat = null, telegram }) {
  if (!telegram) {
    throw new Error('Bot connection is unavailable right now.');
  }

  const { lookup } = parseSubmittedChannelLookup(rawInput, forwardedChat);
  let chat;
  try {
    chat = await telegram.getChat(lookup);
  } catch (err) {
    const desc = err?.response?.description || err?.message || 'Channel not found';
    throw new Error(`Could not find that channel: ${desc}`);
  }

  if (!chat || (chat.type !== 'channel' && chat.type !== 'supergroup')) {
    throw new Error('Only Telegram channels or public supergroups can be promoted.');
  }

  const channelId = String(chat.id);
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id, status FROM campaigns WHERE channel_id = ? AND status IN ('pending_review', 'active', 'paused') LIMIT 1`
    )
    .get(channelId);
  if (existing) {
    throw new Error(`This channel already has an ongoing campaign (#${existing.id}, status: ${existing.status}).`);
  }

  const me = await telegram.getMe();
  let botMember;
  try {
    botMember = await telegram.getChatMember(chat.id, me.id);
  } catch (err) {
    throw new Error(
      `Bot (@${me.username}) could not inspect that channel. Please add @${me.username} as an administrator first.`
    );
  }
  if (!botMember || (botMember.status !== 'administrator' && botMember.status !== 'creator')) {
    throw new Error(
      `Please add @${me.username} as an administrator in "${chat.title || channelId}" first so we can verify member joins.`
    );
  }

  let ownerMember;
  try {
    ownerMember = await telegram.getChatMember(chat.id, Number(ownerUserId));
  } catch (_) {
    ownerMember = null;
  }
  if (!ownerMember || (ownerMember.status !== 'creator' && ownerMember.status !== 'administrator')) {
    throw new Error('Only the channel owner or an administrator of this channel can promote it.');
  }

  let inviteUrl = chat.username ? `https://t.me/${chat.username}` : chat.invite_link || '';
  if (!inviteUrl) {
    try {
      inviteUrl = await telegram.exportChatInviteLink(chat.id);
    } catch (_) {
      inviteUrl = '';
    }
  }
  if (!inviteUrl) {
    throw new Error('Channel must have a public @username or an active invite link so users can join.');
  }

  return {
    channelId,
    channelUsername: chat.username ? `@${chat.username}` : null,
    channelTitle: String(chat.title || (chat.username ? `@${chat.username}` : channelId)).slice(0, 120),
    channelInviteUrl: inviteUrl,
  };
}

function buildStarsInvoicePayload(order, priceInfo) {
  const payload = JSON.stringify({
    order_id: order.order_id,
    owner_user_id: order.owner_user_id,
    stars_amount: order.stars_amount,
  });
  const channelLabel = order.channel_username || order.channel_title || order.channel_id;
  return {
    title: `Promote ${channelLabel}`.slice(0, 32),
    description: `Get ${priceInfo.targetJoins} verified members for ${channelLabel}. (${priceInfo.packageLabel})`.slice(
      0,
      255
    ),
    payload,
    provider_token: '',
    currency: 'XTR',
    prices: [
      {
        label: `${priceInfo.targetJoins} Channel Joins`,
        amount: priceInfo.starsAmount,
      },
    ],
  };
}

function createStarsOrder({ ownerUserId, channelInfo, targetJoins }) {
  const uid = Number(ownerUserId);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error('Invalid owner user ID.');
  }
  if (!channelInfo || !channelInfo.channelId) {
    throw new Error('Verified channel details are required.');
  }

  const price = calculateStarsPrice(targetJoins);
  const now = Date.now();
  const orderId = `ord_${crypto.randomBytes(10).toString('hex')}`;

  return runImmediate((db) => {
    const user = db.prepare(`SELECT id, is_blocked FROM users WHERE id = ?`).get(uid);
    if (!user) throw new Error('User not found.');
    if (user.is_blocked) throw new Error('Your account is blocked.');

    const conflict = db
      .prepare(
        `SELECT id, status FROM campaigns WHERE channel_id = ? AND status IN ('pending_review', 'active', 'paused') LIMIT 1`
      )
      .get(channelInfo.channelId);
    if (conflict) {
      throw new Error(`Channel already has an active or pending campaign (#${conflict.id}).`);
    }

    db.prepare(
      `INSERT INTO stars_orders (
        order_id, owner_user_id, channel_id, channel_username, channel_title, channel_invite_url,
        target_joins, stars_amount, reward_units_per_join, package_label, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).run(
      orderId,
      uid,
      channelInfo.channelId,
      channelInfo.channelUsername || null,
      channelInfo.channelTitle || null,
      channelInfo.channelInviteUrl || null,
      price.targetJoins,
      price.starsAmount,
      price.rewardUnitsPerJoin,
      price.packageLabel,
      now
    );

    const order = db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(orderId);
    const invoice = buildStarsInvoicePayload(order, price);
    return { order, price, invoice };
  });
}

function validatePreCheckoutQuery({ fromUserId, payloadRaw, currency, totalAmount }) {
  if (currency !== 'XTR') {
    return { ok: false, errorMessage: 'Unsupported payment currency. Telegram Stars (XTR) required.' };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(String(payloadRaw || ''));
  } catch (_) {
    return { ok: false, errorMessage: 'Invalid order payload.' };
  }

  const orderId = String(parsed?.order_id || '').trim();
  if (!orderId) {
    return { ok: false, errorMessage: 'Missing order ID in payment payload.' };
  }

  const db = getDb();
  const order = db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(orderId);
  if (!order) {
    return { ok: false, errorMessage: 'Order not found or expired.' };
  }
  if (order.owner_user_id !== Number(fromUserId)) {
    return { ok: false, errorMessage: 'Order belongs to a different Telegram account.' };
  }
  if (order.status !== 'pending') {
    return { ok: false, errorMessage: `Order is already in "${order.status}" state.` };
  }
  if (order.stars_amount !== Number(totalAmount)) {
    return { ok: false, errorMessage: 'Payment amount does not match server order price.' };
  }

  const conflict = db
    .prepare(
      `SELECT id FROM campaigns WHERE channel_id = ? AND status IN ('pending_review', 'active', 'paused') LIMIT 1`
    )
    .get(order.channel_id);
  if (conflict) {
    return { ok: false, errorMessage: 'This channel already has an active or pending campaign.' };
  }

  return { ok: true, order };
}

function handleSuccessfulPayment({ fromUserId, payment }) {
  const chargeId = String(payment?.telegram_payment_charge_id || '').trim();
  const providerChargeId = String(payment?.provider_payment_charge_id || '').trim() || null;
  const currency = String(payment?.currency || '').trim();
  const totalAmount = Number(payment?.total_amount);

  if (!chargeId) {
    throw new Error('Missing telegram_payment_charge_id.');
  }

  let parsed = null;
  try {
    parsed = JSON.parse(String(payment?.invoice_payload || ''));
  } catch (_) {
    parsed = null;
  }
  const orderId = String(parsed?.order_id || '').trim();

  return runImmediate((db) => {
    const now = Date.now();
    const byCharge = db
      .prepare(`SELECT * FROM stars_orders WHERE telegram_payment_charge_id = ?`)
      .get(chargeId);
    if (byCharge) {
      const existingCampaign = byCharge.campaign_id
        ? db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(byCharge.campaign_id)
        : null;
      return {
        ok: byCharge.status === 'paid',
        alreadyProcessed: true,
        needsAttention: byCharge.status === 'paid_needs_attention',
        order: byCharge,
        campaign: existingCampaign,
      };
    }

    const order = orderId
      ? db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(orderId)
      : null;

    if (!order) {
      throw new Error(`Received Telegram Stars payment (${chargeId}) for unknown order.`);
    }

    if (order.status === 'paid' && order.campaign_id) {
      const existingCampaign = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(order.campaign_id);
      return {
        ok: true,
        alreadyProcessed: true,
        needsAttention: false,
        order,
        campaign: existingCampaign,
      };
    }

    const mismatchReason =
      currency !== 'XTR'
        ? `Invalid currency: ${currency}`
        : order.owner_user_id !== Number(fromUserId)
        ? `Payer ${fromUserId} !== order owner ${order.owner_user_id}`
        : order.stars_amount !== totalAmount
        ? `Amount mismatch: paid ${totalAmount}, expected ${order.stars_amount}`
        : null;

    if (mismatchReason) {
      db.prepare(
        `UPDATE stars_orders
         SET status = 'paid_needs_attention',
             telegram_payment_charge_id = ?,
             provider_payment_charge_id = ?,
             error_note = ?,
             paid_at = ?
         WHERE order_id = ?`
      ).run(chargeId, providerChargeId, mismatchReason, now, order.order_id);
      console.error(
        JSON.stringify({
          tag: 'STARS_PAYMENT_ATTENTION',
          orderId: order.order_id,
          chargeId,
          reason: mismatchReason,
          ts: now,
        })
      );
      return {
        ok: false,
        alreadyProcessed: false,
        needsAttention: true,
        order: db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(order.order_id),
        campaign: null,
      };
    }

    const requireApproval = getBoolSetting('require_campaign_approval', false);
    const initialStatus = requireApproval ? 'pending_review' : 'active';

    try {
      const campRes = db
        .prepare(
          `INSERT INTO campaigns (
            order_id, owner_user_id, channel_id, channel_username, channel_title, channel_invite_url,
            target_joins, delivered_joins, replacement_slots, stars_paid, reward_units_per_join,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`
        )
        .run(
          order.order_id,
          order.owner_user_id,
          order.channel_id,
          order.channel_username,
          order.channel_title,
          order.channel_invite_url,
          order.target_joins,
          order.stars_amount,
          order.reward_units_per_join,
          initialStatus,
          now,
          now
        );

      const campaignId = campRes.lastInsertRowid;
      db.prepare(
        `UPDATE stars_orders
         SET status = 'paid',
             telegram_payment_charge_id = ?,
             provider_payment_charge_id = ?,
             campaign_id = ?,
             paid_at = ?
         WHERE order_id = ?`
      ).run(chargeId, providerChargeId, campaignId, now, order.order_id);

      const updatedOrder = db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(order.order_id);
      const campaign = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(campaignId);
      console.log(
        JSON.stringify({
          tag: 'STARS_ORDER_PAID',
          orderId: order.order_id,
          campaignId,
          stars: order.stars_amount,
          channelId: order.channel_id,
          status: initialStatus,
          ts: now,
        })
      );

      return {
        ok: true,
        alreadyProcessed: false,
        needsAttention: false,
        order: updatedOrder,
        campaign,
      };
    } catch (err) {
      const errNote = `Campaign activation failed after payment: ${err.message}`;
      db.prepare(
        `UPDATE stars_orders
         SET status = 'paid_needs_attention',
             telegram_payment_charge_id = ?,
             provider_payment_charge_id = ?,
             error_note = ?,
             paid_at = ?
         WHERE order_id = ?`
      ).run(chargeId, providerChargeId, errNote, now, order.order_id);

      console.error(
        JSON.stringify({
          tag: 'STARS_PAYMENT_ATTENTION',
          orderId: order.order_id,
          chargeId,
          reason: errNote,
          ts: now,
        })
      );

      return {
        ok: false,
        alreadyProcessed: false,
        needsAttention: true,
        order: db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(order.order_id),
        campaign: null,
      };
    }
  });
}

function listPromotedChannelTasksForUser(userId) {
  const db = getDb();
  const uid = Number(userId);
  const rows = db
    .prepare(
      `SELECT c.*,
              cj.id AS join_id,
              cj.status AS join_status,
              cj.verified_at AS join_verified_at
       FROM campaigns c
       LEFT JOIN campaign_joins cj ON cj.user_id = ? AND cj.channel_id = c.channel_id
       WHERE c.status = 'active'
         AND c.delivered_joins < c.target_joins
         AND c.owner_user_id <> ?
       ORDER BY (cj.id IS NOT NULL) ASC, c.created_at ASC, c.id ASC`
    )
    .all(uid, uid);

  return rows.map((r) => ({
    id: r.id,
    channel_id: r.channel_id,
    channel_username: r.channel_username,
    channel_title: r.channel_title || r.channel_username || r.channel_id,
    channel_invite_url: r.channel_invite_url,
    target_joins: r.target_joins,
    delivered_joins: r.delivered_joins,
    remaining_joins: Math.max(0, r.target_joins - r.delivered_joins),
    reward_units: r.reward_units_per_join,
    reward_coins: unitsToCoins(r.reward_units_per_join),
    reward_coins_formatted: formatCoins(r.reward_units_per_join),
    completed: Boolean(r.join_id),
    join_status: r.join_status || null,
    completed_at: r.join_verified_at || null,
  }));
}

async function verifyAndClaimChannelCampaign({ userId, campaignId, telegram, botManager = null }) {
  const uid = Number(userId);
  const cid = Number(campaignId);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw new Error('Invalid campaign ID.');
  }

  checkChannelTaskVerifyRateLimit(uid);

  const db = getDb();
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(uid);
  if (!user) throw new Error('User not found.');
  if (user.is_blocked) throw new Error('Your account is blocked.');
  assertUserVerifiedForRewardOrWithdrawal(user);

  const campaign = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
  if (!campaign) {
    throw new Error('Channel campaign not found.');
  }
  if (campaign.status !== 'active' || campaign.delivered_joins >= campaign.target_joins) {
    throw new Error('This channel campaign has already ended or reached its member target.');
  }
  if (campaign.owner_user_id === uid) {
    throw new Error('Channel owners cannot earn rewards from their own campaign.');
  }

  const prevJoin = db
    .prepare(`SELECT * FROM campaign_joins WHERE user_id = ? AND channel_id = ?`)
    .get(uid, campaign.channel_id);
  if (prevJoin) {
    return {
      alreadyCompleted: true,
      campaign,
      rewardUnits: 0,
    };
  }

  // Enforce daily channel task cap before calling Telegram
  const dailyCap = getNumericSetting('daily_channel_task_cap', 20);
  if (dailyCap > 0) {
    const { startMs, endMs } = getDhakaDayWindowMs();
    const todayCnt = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM campaign_joins
         WHERE user_id = ? AND verified_at >= ? AND verified_at < ?`
      )
      .get(uid, startMs, endMs).cnt;
    if (todayCnt >= dailyCap) {
      throw new Error(`Daily channel task limit reached (${dailyCap} per day). Try again tomorrow.`);
    }
  }

  if (!telegram) {
    throw new Error('Bot connection is required to verify channel membership.');
  }

  // Double-check mandatory channels if configured and user hasn't been checked recently
  const requiredChannels = getRequiredChannels();
  if (requiredChannels.length > 0 && user.is_verified !== 1) {
    const err = new Error('Please join all required channels before completing channel tasks.');
    err.code = 'CHANNEL_NOT_VERIFIED';
    throw err;
  }

  let member;
  try {
    member = await telegram.getChatMember(campaign.channel_id, uid);
  } catch (err) {
    const desc = err?.response?.description || err?.message || 'Verification failed';
    if (desc.toLowerCase().includes('member list is inaccessible') || desc.toLowerCase().includes('kicked')) {
      try {
        db.prepare(
          `UPDATE campaigns SET flagged_reason = ?, updated_at = ? WHERE id = ?`
        ).run(`Bot lost admin access: ${desc}`, Date.now(), cid);
      } catch (_) {
        // ignore
      }
      if (botManager) {
        botManager.lastError = `Promoted channel ${campaign.channel_username || campaign.channel_id} check error: ${desc}`;
      }
    }
    throw new Error(`Could not verify membership in ${campaign.channel_title || campaign.channel_id}: ${desc}`);
  }

  if (!isMemberStatusJoined(member)) {
    const err = new Error(
      `You have not joined ${campaign.channel_username || campaign.channel_title} yet. Please join first, then tap Verify & Claim.`
    );
    err.code = 'CHANNEL_TASK_NOT_JOINED';
    throw err;
  }

  return runImmediate((txDb) => {
    const again = txDb
      .prepare(`SELECT * FROM campaign_joins WHERE user_id = ? AND channel_id = ?`)
      .get(uid, campaign.channel_id);
    if (again) {
      return {
        alreadyCompleted: true,
        campaign,
        rewardUnits: 0,
      };
    }

    if (dailyCap > 0) {
      const { startMs, endMs } = getDhakaDayWindowMs();
      const todayCnt = txDb
        .prepare(
          `SELECT COUNT(*) AS cnt FROM campaign_joins
           WHERE user_id = ? AND verified_at >= ? AND verified_at < ?`
        )
        .get(uid, startMs, endMs).cnt;
      if (todayCnt >= dailyCap) {
        throw new Error(`Daily channel task limit reached (${dailyCap} per day).`);
      }
    }

    const now = Date.now();
    const incRes = txDb
      .prepare(
        `UPDATE campaigns
         SET delivered_joins = delivered_joins + 1,
             updated_at = ?
         WHERE id = ? AND status = 'active' AND delivered_joins < target_joins`
      )
      .run(now, cid);

    if (incRes.changes === 0) {
      throw new Error('This campaign has just reached its target or is no longer active.');
    }

    const joinRes = txDb
      .prepare(
        `INSERT INTO campaign_joins (
          campaign_id, user_id, channel_id, reward_units, status, verified_at
        ) VALUES (?, ?, ?, ?, 'joined', ?)`
      )
      .run(cid, uid, campaign.channel_id, campaign.reward_units_per_join, now);

    const joinId = joinRes.lastInsertRowid;

    if (campaign.reward_units_per_join > 0) {
      applyLedgerEntry({
        userId: uid,
        type: 'channel_task_reward',
        amountUnits: campaign.reward_units_per_join,
        earnedDeltaUnits: campaign.reward_units_per_join,
        refType: 'campaign_join',
        refId: String(joinId),
        note: `Channel task join: ${campaign.channel_username || campaign.channel_title}`,
      });
    }

    const updated = txDb.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
    let campaignCompleted = false;
    if (updated && updated.delivered_joins >= updated.target_joins && updated.status === 'active') {
      txDb
        .prepare(`UPDATE campaigns SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?`)
        .run(now, now, cid);
      campaignCompleted = true;
    }

    return {
      alreadyCompleted: false,
      joinId,
      campaign: txDb.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid),
      rewardUnits: campaign.reward_units_per_join,
      campaignCompleted,
    };
  });
}

function clawbackJoinAndFreeSlot({ joinId, newStatus = 'left', reason = 'Left promoted channel before retention period', ip = null }) {
  return runImmediate((db) => {
    const now = Date.now();
    const join = db.prepare(`SELECT * FROM campaign_joins WHERE id = ?`).get(Number(joinId));
    if (!join) throw new Error('Join record not found.');
    if (join.status !== 'joined') {
      return { alreadyHandled: true, join };
    }

    const campaign = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(join.campaign_id);
    ensureWallet(join.user_id, now);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(join.user_id);

    const rewardUnits = Number(join.reward_units || 0);
    const clawbackUnits = Math.min(Math.max(0, wallet.balance_units), rewardUnits);
    const shortfallUnits = Math.max(0, rewardUnits - clawbackUnits);

    if (clawbackUnits > 0) {
      applyLedgerEntry({
        userId: join.user_id,
        type: 'channel_task_clawback',
        amountUnits: -clawbackUnits,
        refType: 'campaign_join_clawback',
        refId: String(join.id),
        note: reason,
      });
    }

    if (shortfallUnits > 0) {
      db.prepare(`UPDATE wallets SET debt_units = debt_units + ?, updated_at = ? WHERE user_id = ?`).run(
        shortfallUnits,
        now,
        join.user_id
      );
      db.prepare(
        `UPDATE users SET is_flagged = 1, flag_reason = ? WHERE id = ?`
      ).run(
        `${reason} (shortfall ${formatCoins(shortfallUnits)} coins)`,
        join.user_id
      );
    }

    db.prepare(
      `UPDATE campaign_joins
       SET status = ?,
           debt_units = ?,
           retention_checked_at = ?,
           left_at = ?,
           note = ?
       WHERE id = ?`
    ).run(newStatus, shortfallUnits, now, now, reason, join.id);

    let slotGranted = false;
    if (campaign && (campaign.status === 'active' || campaign.status === 'completed' || campaign.status === 'paused')) {
      const canReactivate =
        campaign.status === 'completed' &&
        !db
          .prepare(
            `SELECT 1 FROM campaigns WHERE channel_id = ? AND id <> ? AND status IN ('pending_review', 'active', 'paused') LIMIT 1`
          )
          .get(campaign.channel_id, campaign.id);

      const nextStatus = canReactivate ? 'active' : campaign.status;
      const nextCompletedAt = canReactivate ? null : campaign.completed_at;

      db.prepare(
        `UPDATE campaigns
         SET delivered_joins = MAX(0, delivered_joins - 1),
             replacement_slots = replacement_slots + 1,
             status = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(nextStatus, nextCompletedAt, now, campaign.id);
      slotGranted = true;
    }

    if (ip !== undefined && newStatus === 'reversed') {
      logAdminAction({
        action: 'campaign_join_reversed',
        category: 'stars',
        target: `#${join.id}`,
        details: {
          campaign_id: join.campaign_id,
          user_id: join.user_id,
          clawback_coins: formatCoins(clawbackUnits),
          debt_coins: formatCoins(shortfallUnits),
          reason,
        },
        ip,
      });
    }

    console.log(
      JSON.stringify({
        tag: 'CHANNEL_JOIN_CLAWBACK',
        joinId: join.id,
        campaignId: join.campaign_id,
        userId: join.user_id,
        status: newStatus,
        clawbackUnits,
        shortfallUnits,
        slotGranted,
        ts: now,
      })
    );

    return {
      alreadyHandled: false,
      join: db.prepare(`SELECT * FROM campaign_joins WHERE id = ?`).get(join.id),
      clawbackUnits,
      shortfallUnits,
      slotGranted,
    };
  });
}

async function runRetentionChecks(telegram, { now = Date.now(), limit = 40 } = {}) {
  const retentionDays = getNumericSetting('retention_days', 3);
  if (retentionDays <= 0 || !telegram) {
    return { checked: 0, left: 0, kept: 0 };
  }

  const db = getDb();
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const recheckGapMs = 6 * 60 * 60 * 1000;

  // Check active joins that haven't yet completed retention window verification
  const candidates = db
    .prepare(
      `SELECT cj.*, c.channel_title, c.channel_username
       FROM campaign_joins cj
       JOIN campaigns c ON c.id = cj.campaign_id
       WHERE cj.status = 'joined'
         AND cj.verified_at <= ?
         AND (cj.retention_checked_at IS NULL OR cj.retention_checked_at < cj.verified_at + ?)
         AND (cj.retention_checked_at IS NULL OR cj.retention_checked_at <= ?)
       ORDER BY cj.verified_at ASC
       LIMIT ?`
    )
    .all(now - 60 * 1000, retentionMs, now - recheckGapMs, limit);

  let checked = 0;
  let left = 0;
  let kept = 0;

  for (const row of candidates) {
    try {
      const member = await telegram.getChatMember(row.channel_id, row.user_id);
      checked++;
      if (!isMemberStatusJoined(member)) {
        clawbackJoinAndFreeSlot({
          joinId: row.id,
          newStatus: 'left',
          reason: `Left promoted channel (${row.channel_username || row.channel_title || row.channel_id}) before ${retentionDays}-day retention`,
        });
        left++;
      } else {
        db.prepare(`UPDATE campaign_joins SET retention_checked_at = ? WHERE id = ?`).run(now, row.id);
        kept++;
      }
    } catch (_) {
      // Skip transient Telegram API errors without false clawbacks
    }
  }

  return { checked, left, kept };
}

function toggleOwnerCampaignPause({ ownerUserId, campaignId }) {
  const uid = Number(ownerUserId);
  const cid = Number(campaignId);
  return runImmediate((db) => {
    const camp = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
    if (!camp || camp.owner_user_id !== uid) {
      throw new Error('Campaign not found.');
    }
    if (camp.status !== 'active' && camp.status !== 'paused') {
      throw new Error(`Cannot pause or resume a campaign with status "${camp.status}".`);
    }
    const nextStatus = camp.status === 'active' ? 'paused' : 'active';
    db.prepare(`UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?`).run(
      nextStatus,
      Date.now(),
      cid
    );
    return db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
  });
}

function listOwnerCampaignsAndOrders(ownerUserId) {
  const db = getDb();
  const uid = Number(ownerUserId);
  const campaigns = db
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM campaign_joins cj WHERE cj.campaign_id = c.id AND cj.status = 'left') AS left_count
       FROM campaigns c
       WHERE c.owner_user_id = ?
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT 30`
    )
    .all(uid);

  const orders = db
    .prepare(
      `SELECT * FROM stars_orders WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 30`
    )
    .all(uid);

  return { campaigns, orders };
}

// ── Admin queries & mutations ────────────────────────────────────────────────
function listCampaignsAdmin({ status = '', search = '', page = 1, limit = 25 } = {}) {
  const db = getDb();
  const lim = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * lim;

  const where = [];
  const params = [];
  if (status) {
    where.push(`c.status = ?`);
    params.push(status);
  }
  if (search) {
    const q = `%${String(search).trim()}%`;
    where.push(
      `(c.channel_id LIKE ? OR c.channel_username LIKE ? OR c.channel_title LIKE ? OR c.order_id LIKE ? OR CAST(c.owner_user_id AS TEXT) LIKE ?)`
    );
    params.push(q, q, q, q, q);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM campaigns c ${whereSql}`).get(...params).cnt;
  const rows = db
    .prepare(
      `SELECT c.*,
              u.username AS owner_username, u.first_name AS owner_first_name,
              (SELECT COUNT(*) FROM campaign_joins cj WHERE cj.campaign_id = c.id AND cj.status = 'left') AS left_count,
              (SELECT COUNT(*) FROM campaign_joins cj WHERE cj.campaign_id = c.id AND cj.status = 'reversed') AS reversed_count
       FROM campaigns c
       LEFT JOIN users u ON u.id = c.owner_user_id
       ${whereSql}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, lim, offset);

  return { rows, total, page: safePage, totalPages: Math.max(1, Math.ceil(total / lim)) };
}

function adminUpdateCampaign({ campaignId, action, reason = '', ip = null }) {
  const cid = Number(campaignId);
  const cleanReason = String(reason || '').trim();
  const validActions = new Set(['approve', 'reject', 'pause', 'resume', 'cancel', 'flag']);
  if (!validActions.has(action)) {
    throw new Error('Invalid campaign action.');
  }

  return runImmediate((db) => {
    const camp = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
    if (!camp) throw new Error('Campaign not found.');

    const now = Date.now();
    let nextStatus = camp.status;
    let flaggedReason = camp.flagged_reason;

    if (action === 'approve') {
      if (camp.status !== 'pending_review') throw new Error('Only pending_review campaigns can be approved.');
      nextStatus = 'active';
    } else if (action === 'reject') {
      if (camp.status !== 'pending_review') throw new Error('Only pending_review campaigns can be rejected.');
      nextStatus = 'rejected';
    } else if (action === 'pause') {
      if (camp.status !== 'active') throw new Error('Only active campaigns can be paused.');
      nextStatus = 'paused';
    } else if (action === 'resume') {
      if (camp.status !== 'paused' && camp.status !== 'flagged') {
        throw new Error('Only paused or flagged campaigns can be resumed.');
      }
      nextStatus = camp.delivered_joins >= camp.target_joins ? 'completed' : 'active';
      flaggedReason = null;
    } else if (action === 'cancel') {
      if (camp.status === 'completed' || camp.status === 'cancelled') {
        throw new Error('Campaign is already finished.');
      }
      nextStatus = 'cancelled';
    } else if (action === 'flag') {
      nextStatus = 'flagged';
      flaggedReason = cleanReason || 'Flagged by administrator';
    }

    db.prepare(
      `UPDATE campaigns
       SET status = ?,
           flagged_reason = ?,
           admin_note = COALESCE(?, admin_note),
           updated_at = ?
       WHERE id = ?`
    ).run(nextStatus, flaggedReason, cleanReason || null, now, cid);

    logAdminAction({
      action: `campaign_${action}`,
      category: 'stars',
      target: `#${cid}`,
      details: {
        channel: camp.channel_username || camp.channel_id,
        prev_status: camp.status,
        next_status: nextStatus,
        reason: cleanReason || undefined,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cid);
  });
}

function listCampaignJoinsAdmin(campaignId, { limit = 100, offset = 0 } = {}) {
  const db = getDb();
  const cid = Number(campaignId);
  const rows = db
    .prepare(
      `SELECT cj.*, u.username, u.first_name, u.is_flagged
       FROM campaign_joins cj
       JOIN users u ON u.id = cj.user_id
       WHERE cj.campaign_id = ?
       ORDER BY cj.verified_at DESC, cj.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(cid, Math.min(200, Math.max(1, Number(limit) || 100)), Math.max(0, Number(offset) || 0));
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM campaign_joins WHERE campaign_id = ?`).get(cid).cnt;
  return { rows, total };
}

function listStarsOrdersAdmin({ status = '', search = '', page = 1, limit = 25 } = {}) {
  const db = getDb();
  const lim = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * lim;

  const where = [];
  const params = [];
  if (status) {
    where.push(`o.status = ?`);
    params.push(status);
  }
  if (search) {
    const q = `%${String(search).trim()}%`;
    where.push(
      `(o.order_id LIKE ? OR o.channel_username LIKE ? OR o.channel_id LIKE ? OR o.telegram_payment_charge_id LIKE ? OR CAST(o.owner_user_id AS TEXT) LIKE ?)`
    );
    params.push(q, q, q, q, q);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM stars_orders o ${whereSql}`).get(...params).cnt;
  const rows = db
    .prepare(
      `SELECT o.*,
              u.username AS owner_username, u.first_name AS owner_first_name,
              c.status AS campaign_status, c.delivered_joins, c.target_joins AS campaign_target_joins
       FROM stars_orders o
       LEFT JOIN users u ON u.id = o.owner_user_id
       LEFT JOIN campaigns c ON c.id = o.campaign_id
       ${whereSql}
       ORDER BY o.created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, lim, offset);

  return { rows, total, page: safePage, totalPages: Math.max(1, Math.ceil(total / lim)) };
}

async function refundStarsOrder({ orderId, telegram, reason = 'Admin refund', ip = null }) {
  const cleanId = String(orderId || '').trim();
  const cleanReason = String(reason || 'Admin refund').trim();
  const db = getDb();

  const order = db.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(cleanId);
  if (!order) throw new Error('Stars order not found.');
  if (order.status !== 'paid' && order.status !== 'paid_needs_attention') {
    throw new Error(`Order with status "${order.status}" cannot be refunded.`);
  }
  if (!order.telegram_payment_charge_id) {
    throw new Error('Missing Telegram payment charge ID for this order.');
  }

  const campaign = order.campaign_id
    ? db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(order.campaign_id)
    : null;
  if (campaign && campaign.delivered_joins > 0) {
    throw new Error(
      `Cannot refund order ${cleanId}: ${campaign.delivered_joins} join(s) have already been delivered.`
    );
  }

  if (!telegram) {
    throw new Error('Bot connection is required to issue a Telegram Stars refund.');
  }

  await telegram.callApi('refundStarPayment', {
    user_id: order.owner_user_id,
    telegram_payment_charge_id: order.telegram_payment_charge_id,
  });

  return runImmediate((txDb) => {
    const now = Date.now();
    txDb
      .prepare(
        `UPDATE stars_orders SET status = 'refunded', refunded_at = ?, error_note = ? WHERE order_id = ?`
      )
      .run(now, cleanReason, cleanId);

    if (campaign) {
      txDb
        .prepare(
          `UPDATE campaigns SET status = 'cancelled', admin_note = ?, updated_at = ? WHERE id = ?`
        )
        .run(`Refunded: ${cleanReason}`, now, campaign.id);
    }

    logAdminAction({
      action: 'stars_order_refunded',
      category: 'stars',
      target: cleanId,
      details: {
        owner_user_id: order.owner_user_id,
        stars_amount: order.stars_amount,
        charge_id: order.telegram_payment_charge_id,
        reason: cleanReason,
      },
      ip,
    });

    return txDb.prepare(`SELECT * FROM stars_orders WHERE order_id = ?`).get(cleanId);
  });
}

function getStarsDashboardStats(todayStartMs) {
  const db = getDb();
  const ordersAgg = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ('paid', 'paid_needs_attention') THEN stars_amount ELSE 0 END), 0) AS total_stars_earned,
         COALESCE(SUM(CASE WHEN status = 'refunded' THEN stars_amount ELSE 0 END), 0) AS total_stars_refunded,
         SUM(CASE WHEN status = 'paid_needs_attention' THEN 1 ELSE 0 END) AS paid_needs_attention_count
       FROM stars_orders`
    )
    .get();

  const activeCampaigns = db
    .prepare(`SELECT COUNT(*) AS cnt FROM campaigns WHERE status = 'active'`)
    .get().cnt;

  const pendingReviewCampaigns = db
    .prepare(`SELECT COUNT(*) AS cnt FROM campaigns WHERE status = 'pending_review'`)
    .get().cnt;

  const joinsDeliveredToday = db
    .prepare(`SELECT COUNT(*) AS cnt FROM campaign_joins WHERE verified_at >= ? AND status = 'joined'`)
    .get(todayStartMs).cnt;

  const channelTaskCoinsRow = db
    .prepare(
      `SELECT COALESCE(SUM(amount_units), 0) AS net_units,
              COALESCE(SUM(CASE WHEN type = 'channel_task_reward' THEN amount_units ELSE 0 END), 0) AS reward_units
       FROM transactions
       WHERE type IN ('channel_task_reward', 'channel_task_clawback')`
    )
    .get();

  return {
    totalStarsEarned: Number(ordersAgg?.total_stars_earned || 0),
    totalStarsRefunded: Number(ordersAgg?.total_stars_refunded || 0),
    paidNeedsAttentionCount: Number(ordersAgg?.paid_needs_attention_count || 0),
    activeCampaigns: Number(activeCampaigns || 0),
    pendingReviewCampaigns: Number(pendingReviewCampaigns || 0),
    joinsDeliveredToday: Number(joinsDeliveredToday || 0),
    channelTaskCoinsPaidUnits: Number(channelTaskCoinsRow?.net_units || 0),
    channelTaskGrossRewardUnits: Number(channelTaskCoinsRow?.reward_units || 0),
  };
}

module.exports = {
  calculateStarsPrice,
  parseSubmittedChannelLookup,
  verifyChannelForPromotion,
  createStarsOrder,
  validatePreCheckoutQuery,
  handleSuccessfulPayment,
  listPromotedChannelTasksForUser,
  verifyAndClaimChannelCampaign,
  clawbackJoinAndFreeSlot,
  runRetentionChecks,
  toggleOwnerCampaignPause,
  listOwnerCampaignsAndOrders,
  listCampaignsAdmin,
  adminUpdateCampaign,
  listCampaignJoinsAdmin,
  listStarsOrdersAdmin,
  refundStarsOrder,
  getStarsDashboardStats,
};
