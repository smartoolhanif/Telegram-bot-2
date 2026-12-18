'use strict';

const { getDb } = require('../database/db');
const { getNumericSetting, getRequiredChannels } = require('./settings');

function explainChannelError(err, channelLabel = '') {
  const msg = err?.response?.description || err?.message || 'Unknown error';
  const prefix = channelLabel ? `${channelLabel}: ` : '';
  const lower = msg.toLowerCase();
  if (lower.includes('member list is inaccessible') || lower.includes('bot was kicked') || lower.includes('not enough rights')) {
    return `${prefix}Bot is not an administrator of the channel. Add the bot as Admin in Telegram channel settings.`;
  }
  if (lower.includes('chat not found')) {
    return `${prefix}Channel not found. Check the channel username or -100... Channel ID.`;
  }
  return `${prefix}${msg}`;
}

function isMemberStatusJoined(member) {
  const st = member?.status;
  return (
    st === 'creator' ||
    st === 'administrator' ||
    st === 'member' ||
    (st === 'restricted' && member?.is_member === true)
  );
}

async function verifyUserChannels({ user, telegram, botManager = null, force = false }) {
  const channels = getRequiredChannels();
  if (channels.length === 0) {
    return {
      ok: true,
      joined: true,
      channels: [],
      unjoined: [],
      errors: [],
    };
  }

  const recheckMinutes = getNumericSetting('membership_recheck_minutes', 10);
  const now = Date.now();

  if (
    !force &&
    user &&
    user.is_verified === 1 &&
    recheckMinutes > 0 &&
    now - Number(user.last_membership_check || 0) < recheckMinutes * 60 * 1000
  ) {
    return {
      ok: true,
      joined: true,
      channels,
      unjoined: [],
      errors: [],
      cached: true,
    };
  }

  if (!telegram) {
    return {
      ok: false,
      joined: false,
      channels,
      unjoined: channels,
      errors: [{ chat_id: '*', label: 'Bot', error: 'Bot connection is unavailable right now.' }],
      error: 'Bot connection is unavailable right now.',
    };
  }

  const unjoined = [];
  const errors = [];

  for (const ch of channels) {
    try {
      const member = await telegram.getChatMember(ch.chat_id, user.id);
      if (botManager) {
        if (typeof botManager.setChannelCheckResult === 'function') {
          botManager.setChannelCheckResult(ch.chat_id, true, null);
        } else if (typeof botManager.setChannelStatus === 'function') {
          botManager.setChannelStatus(true, null);
        }
      }
      if (!isMemberStatusJoined(member)) {
        unjoined.push(ch);
      }
    } catch (err) {
      const reason = explainChannelError(err, ch.label || ch.chat_id);
      if (botManager) {
        if (typeof botManager.setChannelCheckResult === 'function') {
          botManager.setChannelCheckResult(ch.chat_id, false, reason);
        } else if (typeof botManager.setChannelStatus === 'function') {
          botManager.setChannelStatus(false, reason);
        }
      }
      console.error(
        JSON.stringify({
          tag: 'CHANNEL_VERIFY_ERROR',
          channel: ch.chat_id,
          userId: user?.id || null,
          error: reason,
          ts: now,
        })
      );
      errors.push({ ...ch, error: reason });
    }
  }

  const db = getDb();
  if (errors.length > 0) {
    // Do not treat failed check as verified; clear verification so rewards/withdrawals do not slip through
    db.prepare(`UPDATE users SET last_membership_check = ?, is_verified = 0 WHERE id = ?`).run(
      now,
      user.id
    );
    return {
      ok: false,
      joined: false,
      channels,
      unjoined: [...unjoined, ...errors],
      errors,
      error: errors.map((e) => e.error).join(' | '),
    };
  }

  const allJoined = unjoined.length === 0;
  db.prepare(`UPDATE users SET last_membership_check = ?, is_verified = ? WHERE id = ?`).run(
    now,
    allJoined ? 1 : 0,
    user.id
  );

  return {
    ok: true,
    joined: allJoined,
    channels,
    unjoined,
    errors: [],
  };
}

function assertUserVerifiedForRewardOrWithdrawal(user) {
  const requiredChannels = getRequiredChannels();
  if (requiredChannels.length > 0 && (!user || user.is_verified !== 1)) {
    const err = new Error('Please join all required channels before earning or withdrawing.');
    err.code = 'CHANNEL_NOT_VERIFIED';
    throw err;
  }
}

module.exports = {
  explainChannelError,
  isMemberStatusJoined,
  verifyUserChannels,
  assertUserVerifiedForRewardOrWithdrawal,
};
