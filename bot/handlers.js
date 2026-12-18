'use strict';

const crypto = require('crypto');
const { getDb } = require('../database/db');
const {
  getSetting,
  getNumericSetting,
  getBoolSetting,
  getSupportUrl,
  renderTemplate,
  escapeHtml,
} = require('../services/settings');
const {
  coinsToUnits,
  formatCoins,
  unitsToPoisha,
  takaToUnits,
  formatBdt,
} = require('../services/money');
const { getWallet, getUserTransactions } = require('../services/ledger');
const {
  normalizePaymentMethod,
  formatPaymentMethodLabel,
  validatePaymentNumber,
  formatPaymentAccount,
  hasSavedPaymentAccount,
  getUserPaymentInfo,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  getUserWithdrawals,
} = require('../services/withdrawals');
const {
  registerOrTouchUser,
  completeOnboardingAndReward,
  getUserReferralStats,
} = require('./referral');
const { getActiveReferralPromo } = require('../services/promos');
const {
  claimDailyBonus,
  getLeaderboard,
  getUserRankInfo,
  listTasksForUser,
  claimTaskReward,
  maskDisplayName,
} = require('../services/gamification');
const kb = require('./keyboards');

const HELP_KEY_MAP = {
  how_it_works: 'text_help_how_it_works',
  how_to_earn: 'text_help_how_to_earn',
  how_to_refer: 'text_help_how_to_refer',
  commission: 'text_help_commission',
  how_to_withdraw: 'text_help_how_to_withdraw',
  min_withdrawal: 'text_help_min_withdrawal',
  contact_support: 'text_help_contact_support',
};

const STATUS_BADGE = {
  pending: '⏳ Pending',
  approved: '✅ Approved',
  paid: '💸 Paid',
  rejected: '❌ Rejected',
  cancelled: '✖️ Cancelled',
};

const STATUS_BADGE_BN = {
  pending: '⏳ অপেক্ষমাণ',
  approved: '✅ অনুমোদিত',
  paid: '💸 পরিশোধিত',
  rejected: '❌ বাতিল/প্রত্যাখ্যাত',
  cancelled: '✖️ বাতিল',
};

const TX_TYPE_LABEL = {
  en: {
    referral_reward: '👥 Referral Reward',
    commission: '💸 Commission',
    daily_bonus: '🎁 Daily Bonus',
    task_reward: '📋 Task Reward',
    rank_bonus: '🏅 Rank Bonus',
    withdrawal_hold: '🔒 Withdrawal Hold',
    withdrawal_refund: '↩️ Withdrawal Refund',
    admin_credit: '➕ Admin Credit',
    admin_debit: '➖ Admin Debit',
  },
  bn: {
    referral_reward: '👥 রেফারেল বোনাস',
    commission: '💸 কমিশন',
    daily_bonus: '🎁 দৈনিক বোনাস',
    task_reward: '📋 টাস্ক বোনাস',
    rank_bonus: '🏅 র‍্যাংক বোনাস',
    withdrawal_hold: '🔒 উত্তোলন রিজার্ভ',
    withdrawal_refund: '↩️ উত্তোলন ফেরত',
    admin_credit: '➕ এডমিন ক্রেডিট',
    admin_debit: '➖ এডমিন ডেবিট',
  },
};

function userLang(user) {
  return user && user.lang === 'bn' ? 'bn' : 'en';
}

function t(lang, en, bn) {
  return lang === 'bn' ? bn : en;
}

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, '');
}

function formatDhakaDate(ms, lang = 'en') {
  try {
    return new Date(Number(ms)).toLocaleDateString(lang === 'bn' ? 'bn-BD' : 'en-BD', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch (_) {
    return new Date(Number(ms)).toLocaleDateString('en-BD');
  }
}

async function sendOrEdit(ctx, text, replyMarkup, { forceNew = false } = {}) {
  const extra = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  };

  if (!forceNew && ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      await ctx.editMessageText(text, extra);
      return;
    } catch (err) {
      const desc = err?.response?.description || err?.message || '';
      if (desc.includes('message is not modified')) {
        return;
      }
      if (desc.includes("can't parse entities")) {
        try {
          await ctx.editMessageText(stripHtml(text), {
            disable_web_page_preview: true,
            reply_markup: replyMarkup,
          });
          return;
        } catch (_) {
          // fall through to reply
        }
      }
    }
  }

  try {
    await ctx.reply(text, extra);
  } catch (err) {
    const desc = err?.response?.description || err?.message || '';
    if (desc.includes("can't parse entities")) {
      await ctx.reply(stripHtml(text), {
        disable_web_page_preview: true,
        reply_markup: replyMarkup,
      });
    } else {
      throw err;
    }
  }
}

async function notifyUser(telegram, userId, htmlText) {
  if (!telegram || !userId) return;
  try {
    await telegram.sendMessage(userId, htmlText, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  } catch (err) {
    const desc = err?.response?.description || err?.message || '';
    if (desc.includes("can't parse entities")) {
      try {
        await telegram.sendMessage(userId, stripHtml(htmlText), {
          disable_web_page_preview: true,
        });
      } catch (_) {
        // user may have blocked the bot
      }
    }
  }
}

function setUserState(userId, state, stateData = null) {
  const db = getDb();
  const dataStr = stateData ? JSON.stringify(stateData) : null;
  db.prepare(`UPDATE users SET state = ?, state_data = ? WHERE id = ?`).run(
    state,
    dataStr,
    userId
  );
}

function clearUserState(userId) {
  setUserState(userId, null, null);
}

function explainChannelError(err) {
  const msg = err?.response?.description || err?.message || 'Unknown error';
  if (msg.toLowerCase().includes('member list is inaccessible')) {
    return 'Bot is not an administrator of the channel. Go to Channel → Administrators → Add Admin → choose your bot → Save.';
  }
  if (msg.toLowerCase().includes('chat not found')) {
    return 'Channel not found. Check the channel link or private Channel ID (-100...).';
  }
  return msg;
}

async function checkChannelMembership(ctx, user, botManager, force = false) {
  const channelId = getSetting('channel_username', '').trim();
  if (!channelId) {
    return { ok: true, joined: true };
  }

  const recheckMinutes = getNumericSetting('membership_recheck_minutes', 10);
  const now = Date.now();

  if (
    !force &&
    user.is_verified === 1 &&
    recheckMinutes > 0 &&
    now - Number(user.last_membership_check || 0) < recheckMinutes * 60 * 1000
  ) {
    return { ok: true, joined: true };
  }

  try {
    const member = await ctx.telegram.getChatMember(channelId, user.id);
    if (botManager) botManager.setChannelStatus(true, null);

    const status = member?.status;
    const joined =
      status === 'creator' ||
      status === 'administrator' ||
      status === 'member' ||
      (status === 'restricted' && member?.is_member === true);

    const db = getDb();
    db.prepare(`UPDATE users SET last_membership_check = ?, is_verified = ? WHERE id = ?`).run(
      now,
      joined ? 1 : 0,
      user.id
    );

    return { ok: true, joined };
  } catch (err) {
    const reason = explainChannelError(err);
    if (botManager) botManager.setChannelStatus(false, reason);
    return { ok: false, joined: false, error: reason };
  }
}

async function showJoinScreen(ctx, user, { isError = false, forceNew = false } = {}) {
  const lang = userLang(user);
  const inviteUrl = getSetting('channel_invite_url', '');
  const key = isError ? 'text_not_joined' : 'text_subscription_instructions';
  const text = renderTemplate(key, { first_name: user.first_name }, lang);
  await sendOrEdit(ctx, text, kb.joinChannelKeyboard(inviteUrl, lang), { forceNew });
}

async function showMainMenu(ctx, user, { forceNew = false } = {}) {
  clearUserState(user.id);
  const lang = userLang(user);
  const miniappUrl = getSetting('miniapp_url', '');
  const text = renderTemplate('text_main_menu', { first_name: user.first_name }, lang);
  await sendOrEdit(ctx, text, kb.mainMenuKeyboard({ lang, miniappUrl }), { forceNew });
}

async function showReferScreen(ctx, user) {
  const lang = userLang(user);
  const botUsername = getSetting('bot_username', '') || ctx.botInfo?.username || '';
  const refLink = botUsername
    ? `https://t.me/${botUsername}?start=r${user.ref_code}`
    : `r${user.ref_code}`;

  const stats = getUserReferralStats(user.id);
  const rankInfo = getUserRankInfo(stats.successful);
  const rankLabel = lang === 'bn' ? rankInfo.rank.labelBn : rankInfo.rank.label;
  const activePromo = getActiveReferralPromo();

  const baseRewardCoins = getNumericSetting('referral_reward', 25);
  const commissionPct = getNumericSetting('commission_percent', 10);
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
  const baseUnits = coinsToUnits(baseRewardCoins);
  const multiplier = activePromo ? Number(activePromo.multiplier || 1) : 1;
  const effectiveUnits = Math.round(baseUnits * multiplier);
  const effectiveBdt = formatBdt(unitsToPoisha(effectiveUnits, coinsPerTaka));

  const instructions = renderTemplate(
    'text_referral_instructions',
    { first_name: user.first_name },
    lang
  );

  const lines = [
    t(lang, `👥 <b>Refer &amp; Earn</b>`, `👥 <b>রেফার ও আয়</b>`),
    ``,
    t(lang, `🔗 <b>Your Referral Link (tap to copy):</b>`, `🔗 <b>আপনার রেফারেল লিংক (কপি করতে ট্যাপ করুন):</b>`),
    `<code>${escapeHtml(refLink)}</code>`,
    ``,
    t(lang, `🏅 <b>Rank:</b> ${rankLabel}`, `🏅 <b>র‍্যাংক:</b> ${rankLabel}`) +
      (rankInfo.nextRank
        ? t(
            lang,
            ` (${rankInfo.remainingForNext} more for ${rankInfo.nextRank.label})`,
            ` (${rankInfo.nextRank.labelBn}-এর জন্য আর ${rankInfo.remainingForNext}টি)`
          )
        : ''),
    ``,
    t(lang, `📊 <b>Your Stats:</b>`, `📊 <b>আপনার পরিসংখ্যান:</b>`),
    t(lang, `• Direct Referrals: <b>${stats.totalDirect}</b>`, `• সরাসরি রেফারেল: <b>${stats.totalDirect}</b>`),
    t(
      lang,
      `• Successful: <b>${stats.successful}</b> (⏳ Pending: ${stats.pending})`,
      `• সফল: <b>${stats.successful}</b> (⏳ অপেক্ষমাণ: ${stats.pending})`
    ),
    t(
      lang,
      `• Coins from Referrals: <b>${formatCoins(stats.rewardEarnedUnits)} 🪙</b>`,
      `• রেফারেল থেকে কয়েন: <b>${formatCoins(stats.rewardEarnedUnits)} 🪙</b>`
    ),
    t(
      lang,
      `• Lifetime Commission: <b>${formatCoins(stats.commissionEarnedUnits)} 🪙</b>`,
      `• লাইফটাইম কমিশন: <b>${formatCoins(stats.commissionEarnedUnits)} 🪙</b>`
    ),
    t(
      lang,
      `• Total Referral Earnings: <b>${formatCoins(stats.rewardEarnedUnits + stats.commissionEarnedUnits)} 🪙</b>`,
      `• মোট রেফারেল আয়: <b>${formatCoins(stats.rewardEarnedUnits + stats.commissionEarnedUnits)} 🪙</b>`
    ),
    ``,
  ];

  if (activePromo) {
    lines.push(
      t(
        lang,
        `🔥 <b>Active Promo (${activePromo.multiplier}x):</b> ${escapeHtml(activePromo.name)} — earn <b>${formatCoins(effectiveUnits)} 🪙 (${effectiveBdt})</b> per referral!`,
        `🔥 <b>চলমান প্রোমো (${activePromo.multiplier}x):</b> ${escapeHtml(activePromo.name)} — প্রতিটি রেফারে পান <b>${formatCoins(effectiveUnits)} 🪙 (${effectiveBdt})</b>!`
      )
    );
  } else {
    lines.push(
      t(
        lang,
        `🎁 <b>Reward:</b> ${formatCoins(effectiveUnits)} 🪙 (${effectiveBdt}) per referral + <b>${commissionPct}%</b> lifetime commission`,
        `🎁 <b>পুরস্কার:</b> প্রতিটি রেফারে ${formatCoins(effectiveUnits)} 🪙 (${effectiveBdt}) + <b>${commissionPct}%</b> লাইফটাইম কমিশন`
      )
    );
  }

  lines.push('', instructions);

  const shareCaption = stripHtml(
    renderTemplate('text_share_caption', { ref_link: refLink, first_name: user.first_name }, lang)
  );
  await sendOrEdit(ctx, lines.join('\n'), kb.referKeyboard(refLink, shareCaption, lang));
}

async function showWalletScreen(ctx, user) {
  clearUserState(user.id);
  const lang = userLang(user);
  const wallet = getWallet(user.id);
  const stats = getUserReferralStats(user.id);
  const rankInfo = getUserRankInfo(stats.successful);
  const rankLabel = lang === 'bn' ? rankInfo.rank.labelBn : rankInfo.rank.label;
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);

  const availPoisha = unitsToPoisha(wallet.balance_units, coinsPerTaka);
  const reservedPoisha = unitsToPoisha(wallet.reserved_units, coinsPerTaka);
  const payInfo = getUserPaymentInfo(user);
  const savedAccount = payInfo.number
    ? formatPaymentAccount(payInfo.method, payInfo.number, { masked: true })
    : t(lang, 'Not set', 'সেট করা হয়নি');
  const walletInfo = renderTemplate('text_wallet_info', { first_name: user.first_name }, lang);

  const text = [
    t(lang, `💰 <b>Your Wallet</b>`, `💰 <b>আপনার ওয়ালেট</b>`),
    ``,
    t(lang, `• Rank Badge: <b>${rankLabel}</b>`, `• র‍্যাংক ব্যাজ: <b>${rankLabel}</b>`),
    t(
      lang,
      `• Available Balance: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatBdt(availPoisha)})`,
      `• উত্তোলনযোগ্য ব্যালেন্স: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatBdt(availPoisha)})`
    ),
    t(
      lang,
      `• Pending Withdrawal: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatBdt(reservedPoisha)})`,
      `• অপেক্ষমাণ উত্তোলন: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatBdt(reservedPoisha)})`
    ),
    t(lang, `• Total Earned: <b>${formatCoins(wallet.total_earned_units)} 🪙</b>`, `• মোট আয়: <b>${formatCoins(wallet.total_earned_units)} 🪙</b>`),
    t(lang, `• Total Withdrawn: <b>${formatCoins(wallet.total_withdrawn_units)} 🪙</b>`, `• মোট উত্তোলন: <b>${formatCoins(wallet.total_withdrawn_units)} 🪙</b>`),
    t(lang, `• Saved Account: <code>${escapeHtml(savedAccount)}</code>`, `• সেভ করা অ্যাকাউন্ট: <code>${escapeHtml(savedAccount)}</code>`),
    t(lang, `• Conversion Rate: <b>${coinsPerTaka} 🪙 = ৳1</b>`, `• কনভার্সন রেট: <b>${coinsPerTaka} 🪙 = ৳1</b>`),
    ``,
    walletInfo,
  ].join('\n');

  await sendOrEdit(ctx, text, kb.walletKeyboard(hasSavedPaymentAccount(user), lang));
}

async function showSelectPaymentMethodScreen(ctx, user) {
  const lang = userLang(user);
  await sendOrEdit(
    ctx,
    t(
      lang,
      `💳 <b>Select Payment Method</b>\n\nChoose whether you want to receive withdrawals via <b>bKash</b>, <b>Nagad</b>, or <b>Rocket</b>:`,
      `💳 <b>পেমেন্ট মেথড নির্বাচন করুন</b>\n\nআপনি কোন মাধ্যমে টাকা তুলতে চান তা বেছে নিন — <b>bKash</b>, <b>Nagad</b> নাকি <b>Rocket</b>:`
    ),
    kb.paymentMethodKeyboard(lang)
  );
}

async function showConversionRatesScreen(ctx, user) {
  const lang = userLang(user);
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
  const rewardCoins = getNumericSetting('referral_reward', 25);
  const rewardUnits = coinsToUnits(rewardCoins);
  const rewardBdt = formatBdt(unitsToPoisha(rewardUnits, coinsPerTaka));

  const takaTiers = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
  const lines = takaTiers.map((tk) => {
    const c = tk * coinsPerTaka;
    return `• <b>${c.toLocaleString('en-BD')} 🪙</b> = <b>৳${tk.toLocaleString('en-BD')}</b>`;
  });

  const text = [
    t(lang, `📊 <b>Coin Conversion Rates</b>`, `📊 <b>কয়েন কনভার্সন রেট</b>`),
    ``,
    t(lang, `Rate: <b>${coinsPerTaka.toLocaleString('en-BD')} 🪙 = ৳1</b>`, `রেট: <b>${coinsPerTaka.toLocaleString('en-BD')} 🪙 = ৳1</b>`),
    t(
      lang,
      `1 Successful Referral: <b>${formatCoins(rewardUnits)} 🪙 = ${rewardBdt}</b>`,
      `১টি সফল রেফারেল: <b>${formatCoins(rewardUnits)} 🪙 = ${rewardBdt}</b>`
    ),
    ``,
    ...lines,
  ].join('\n');

  await sendOrEdit(ctx, text, kb.ratesKeyboard(lang));
}

async function showWithdrawScreen(ctx, user) {
  clearUserState(user.id);
  const lang = userLang(user);
  const wallet = getWallet(user.id);
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);

  const availPoisha = unitsToPoisha(wallet.balance_units, coinsPerTaka);
  const availTaka = Math.floor(availPoisha / 100);
  const reservedPoisha = unitsToPoisha(wallet.reserved_units, coinsPerTaka);
  const minCoinsUnits = takaToUnits(minW, coinsPerTaka);
  const payInfo = getUserPaymentInfo(user);
  const savedAccount = payInfo.number
    ? formatPaymentAccount(payInfo.method, payInfo.number, { masked: true })
    : t(lang, 'Not set', 'সেট করা হয়নি');
  const instructions = renderTemplate(
    'text_withdrawal_instructions',
    { first_name: user.first_name },
    lang
  );

  const lines = [
    t(lang, `💸 <b>Payment Request</b>`, `💸 <b>টাকা উত্তোলনের অনুরোধ</b>`),
    ``,
    t(
      lang,
      `• Available Balance: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatBdt(availPoisha)})`,
      `• উত্তোলনযোগ্য ব্যালেন্স: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatBdt(availPoisha)})`
    ),
    t(
      lang,
      `• Pending Withdrawal: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatBdt(reservedPoisha)})`,
      `• অপেক্ষমাণ উত্তোলন: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatBdt(reservedPoisha)})`
    ),
    t(lang, `• Saved Account: <code>${escapeHtml(savedAccount)}</code>`, `• সেভ করা অ্যাকাউন্ট: <code>${escapeHtml(savedAccount)}</code>`),
    t(
      lang,
      `• Limits: <b>৳${minW.toLocaleString('en-BD')} – ৳${maxW.toLocaleString('en-BD')}</b>`,
      `• সীমা: <b>৳${minW.toLocaleString('en-BD')} – ৳${maxW.toLocaleString('en-BD')}</b>`
    ),
  ];

  const hasPayment = hasSavedPaymentAccount(user);
  if (!hasPayment) {
    lines.push(
      '',
      t(
        lang,
        '⚠️ Please set your bKash, Nagad, or Rocket number first to request a withdrawal.',
        '⚠️ টাকা তুলতে প্রথমে আপনার bKash, Nagad বা Rocket নম্বর সেট করুন।'
      )
    );
  } else if (wallet.balance_units < minCoinsUnits) {
    const needed = minCoinsUnits - wallet.balance_units;
    lines.push(
      '',
      t(
        lang,
        `⚠️ You need <b>${formatCoins(needed)} 🪙</b> more to reach the minimum withdrawal of ৳${minW}.`,
        `⚠️ সর্বনিম্ন ৳${minW} তুলতে আপনার আরও <b>${formatCoins(needed)} 🪙</b> প্রয়োজন।`
      )
    );
  } else {
    lines.push('', instructions);
  }

  await sendOrEdit(
    ctx,
    lines.join('\n'),
    kb.withdrawKeyboard({
      balanceTaka: availTaka,
      minW,
      maxW,
      hasPayment,
      lang,
    })
  );
}

async function showConfirmWithdrawal(ctx, user, amountTaka) {
  const lang = userLang(user);
  const wallet = getWallet(user.id);
  const coinsPerTaka = getNumericSetting('coins_per_rupee', 100);
  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);

  if (!hasSavedPaymentAccount(user)) {
    await showWithdrawScreen(ctx, user);
    return;
  }
  if (!Number.isInteger(amountTaka) || amountTaka < minW || amountTaka > maxW) {
    await sendOrEdit(
      ctx,
      t(
        lang,
        `❌ Amount must be a whole number between ৳${minW} and ৳${maxW}.`,
        `❌ পরিমাণ অবশ্যই ৳${minW} থেকে ৳${maxW}-এর মধ্যে একটি পূর্ণ সংখ্যা হতে হবে।`
      ),
      kb.cancelInputKeyboard('menu:withdraw', lang)
    );
    return;
  }

  const coinsUnits = takaToUnits(amountTaka, coinsPerTaka);
  if (wallet.balance_units < coinsUnits) {
    const needed = coinsUnits - wallet.balance_units;
    await sendOrEdit(
      ctx,
      t(
        lang,
        `❌ Insufficient balance. You need <b>${formatCoins(needed)} 🪙</b> more for ৳${amountTaka}.`,
        `❌ পর্যাপ্ত ব্যালেন্স নেই। ৳${amountTaka} তুলতে আপনার আরও <b>${formatCoins(needed)} 🪙</b> প্রয়োজন।`
      ),
      kb.cancelInputKeyboard('menu:withdraw', lang)
    );
    return;
  }

  const token = crypto.randomBytes(6).toString('hex');
  setUserState(user.id, 'confirm_withdraw', {
    token,
    amountTaka,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  const payInfo = getUserPaymentInfo(user);
  const savedAccount = formatPaymentAccount(payInfo.method, payInfo.number, { masked: true });
  const remainingUnits = wallet.balance_units - coinsUnits;
  const text = [
    t(lang, `✅ <b>Confirm Withdrawal</b>`, `✅ <b>উত্তোলন নিশ্চিত করুন</b>`),
    ``,
    t(lang, `• Amount: <b>৳${amountTaka.toLocaleString('en-BD')}</b>`, `• পরিমাণ: <b>৳${amountTaka.toLocaleString('en-BD')}</b>`),
    t(lang, `• Coins: <b>${formatCoins(coinsUnits)} 🪙</b>`, `• কয়েন: <b>${formatCoins(coinsUnits)} 🪙</b>`),
    t(lang, `• Account: <code>${escapeHtml(savedAccount)}</code>`, `• অ্যাকাউন্ট: <code>${escapeHtml(savedAccount)}</code>`),
    t(
      lang,
      `• Balance After Request: <b>${formatCoins(remainingUnits)} 🪙</b>`,
      `• অনুরোধের পর ব্যালেন্স: <b>${formatCoins(remainingUnits)} 🪙</b>`
    ),
    ``,
    t(lang, `Tap <b>✅ Confirm Request</b> to submit.`, `জমা দিতে <b>✅ নিশ্চিত করুন</b> ট্যাপ করুন।`),
  ].join('\n');

  await sendOrEdit(ctx, text, kb.confirmWithdrawKeyboard(token, lang));
}

async function showWithdrawalHistory(ctx, user) {
  const lang = userLang(user);
  const rows = getUserWithdrawals(user.id, 10);
  if (rows.length === 0) {
    await sendOrEdit(
      ctx,
      t(
        lang,
        `🧾 <b>Withdrawal History</b>\n\nYou have no withdrawal requests yet.`,
        `🧾 <b>উত্তোলনের ইতিহাস</b>\n\nআপনার এখনও কোনো উত্তোলনের অনুরোধ নেই।`
      ),
      kb.withdrawalHistoryKeyboard([], lang)
    );
    return;
  }

  const pendingIds = [];
  const badges = lang === 'bn' ? STATUS_BADGE_BN : STATUS_BADGE;
  const lines = [
    t(lang, `🧾 <b>Withdrawal History (Last 10)</b>`, `🧾 <b>উত্তোলনের ইতিহাস (সর্বশেষ ১০টি)</b>`),
    ``,
  ];

  for (const w of rows) {
    if (w.status === 'pending') pendingIds.push(w.id);
    const dateStr = formatDhakaDate(w.created_at, lang);
    const badge = badges[w.status] || w.status;
    const methodLabel = formatPaymentMethodLabel(w.payment_method);
    const via = methodLabel ? ` (${methodLabel})` : '';
    let line = `#${w.id} · <b>${formatBdt(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙)${via} · ${badge} · ${dateStr}`;
    if (w.status === 'paid' && w.payment_ref) {
      line += `\n   TrxID: <code>${escapeHtml(w.payment_ref)}</code>`;
    }
    if (w.status === 'rejected' && w.admin_note) {
      line += `\n   ${t(lang, 'Reason', 'কারণ')}: ${escapeHtml(w.admin_note)}`;
    }
    lines.push(line);
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.withdrawalHistoryKeyboard(pendingIds, lang));
}

async function showDailyBonusScreen(ctx, user) {
  const lang = userLang(user);
  const res = claimDailyBonus(user.id);
  const key = res.alreadyClaimed ? 'text_daily_bonus_already' : 'text_daily_bonus_claimed';
  const text = renderTemplate(
    key,
    {
      first_name: user.first_name,
      bonus_coins: formatCoins(res.rewardUnits),
      streak: String(res.streak),
      longest_streak: String(res.longestStreak),
    },
    lang
  );
  await sendOrEdit(ctx, text, kb.dailyBonusKeyboard(lang));
}

async function showLeaderboardScreen(ctx, user, period = 'month') {
  const lang = userLang(user);
  const lb = getLeaderboard(period, user.id);
  const intro = renderTemplate('text_leaderboard_intro', { first_name: user.first_name }, lang);
  const periodLabel =
    lb.period === 'all'
      ? t(lang, '🏅 All Time', '🏅 সর্বকালীন')
      : t(lang, '📅 This Month (BST)', '📅 এই মাস (বাংলাদেশ সময়)');

  const lines = [intro, '', `<b>${periodLabel}</b>`, ''];

  if (lb.top10.length === 0) {
    lines.push(
      t(
        lang,
        'No referrals recorded in this period yet. Invite friends to take #1!',
        'এই সময়ে এখনও কোনো সফল রেফারেল নেই। বন্ধুদের আমন্ত্রণ জানিয়ে ১ম স্থান দখল করুন!'
      )
    );
  } else {
    const medals = ['🥇', '🥈', '🥉'];
    for (const row of lb.top10) {
      const prefix = row.rank <= 3 ? medals[row.rank - 1] : `#${row.rank}`;
      const youTag = row.isMe ? t(lang, ' <b>(You)</b>', ' <b>(আপনি)</b>') : '';
      lines.push(
        `${prefix} ${escapeHtml(row.maskedName)}${youTag} — <b>${row.refCount}</b> ${t(lang, 'refs', 'রেফার')} · ${formatCoins(row.rewardUnits)} 🪙`
      );
    }
  }

  lines.push('');
  if (lb.myRank) {
    lines.push(
      t(
        lang,
        `📍 Your Rank: <b>#${lb.myRank}</b> out of ${lb.totalRanked} (${lb.myCount} referrals)`,
        `📍 আপনার অবস্থান: <b>#${lb.myRank}</b> (${lb.totalRanked} জনের মধ্যে · ${lb.myCount}টি রেফার)`
      )
    );
  } else {
    lines.push(
      t(
        lang,
        '📍 Your Rank: Not ranked yet — refer your first friend to join the board!',
        '📍 আপনার অবস্থান: এখনও র‍্যাংকে নেই — প্রথম বন্ধুকে রেফার করে তালিকায় যোগ দিন!'
      )
    );
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.leaderboardKeyboard(lb.period, lang));
}

async function showMyReferralsScreen(ctx, user, page = 1) {
  const lang = userLang(user);
  const db = getDb();
  const limit = 10;
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS cnt FROM referrals WHERE referrer_id = ?`).get(user.id)?.cnt || 0
  );
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const offset = (safePage - 1) * limit;

  const rows = db
    .prepare(
      `SELECT r.status, r.reward_units, r.created_at, r.completed_at,
              u.id AS ref_user_id, u.first_name, u.username
       FROM referrals r
       JOIN users u ON u.id = r.referred_id
       WHERE r.referrer_id = ?
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(user.id, limit, offset);

  const lines = [
    t(
      lang,
      `👥 <b>My Referrals (${total})</b> · Page ${safePage}/${totalPages}`,
      `👥 <b>আমার রেফারেল (${total})</b> · পৃষ্ঠা ${safePage}/${totalPages}`
    ),
    ``,
  ];

  if (rows.length === 0) {
    lines.push(
      t(
        lang,
        'You have not referred anyone yet. Open Refer & Earn to get your invite link!',
        'আপনি এখনও কাউকে রেফার করেননি। আপনার লিংক পেতে রেফার ও আয় মেনুতে যান!'
      )
    );
  } else {
    for (const r of rows) {
      const displayName = maskDisplayName({
        id: r.ref_user_id,
        first_name: r.first_name,
        username: r.username,
      });
      const stBadge =
        r.status === 'completed'
          ? t(lang, '✅ Verified', '✅ ভেরিফায়েড')
          : r.status === 'rejected'
          ? t(lang, '❌ Rejected', '❌ বাতিল')
          : t(lang, '⏳ Pending', '⏳ অপেক্ষমাণ');
      const rewardStr =
        r.status === 'completed' && r.reward_units > 0 ? ` · +${formatCoins(r.reward_units)} 🪙` : '';
      const dateStr = formatDhakaDate(r.completed_at || r.created_at, lang);
      lines.push(`• ${escapeHtml(displayName)} · ${stBadge}${rewardStr} · ${dateStr}`);
    }
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.myReferralsKeyboard(safePage, totalPages, lang));
}

async function showTxHistoryScreen(ctx, user, page = 1) {
  const lang = userLang(user);
  const limit = 10;
  const firstCheck = getUserTransactions(user.id, { limit: 1, offset: 0 });
  const totalPages = Math.max(1, Math.ceil(firstCheck.total / limit));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const { rows, total } = getUserTransactions(user.id, {
    limit,
    offset: (safePage - 1) * limit,
  });

  const labels = TX_TYPE_LABEL[lang] || TX_TYPE_LABEL.en;
  const lines = [
    t(
      lang,
      `📜 <b>Transaction History (${total})</b> · Page ${safePage}/${totalPages}`,
      `📜 <b>লেনদেনের ইতিহাস (${total})</b> · পৃষ্ঠা ${safePage}/${totalPages}`
    ),
    ``,
  ];

  if (rows.length === 0) {
    lines.push(t(lang, 'No transactions recorded yet.', 'এখনও কোনো লেনদেন হয়নি।'));
  } else {
    for (const tx of rows) {
      const sign = tx.amount_units >= 0 ? '+' : '';
      const label = labels[tx.type] || tx.type;
      const dateStr = formatDhakaDate(tx.created_at, lang);
      lines.push(`${label} · <b>${sign}${formatCoins(tx.amount_units)} 🪙</b> · ${dateStr}`);
      if (tx.note) {
        lines.push(`   <i>${escapeHtml(tx.note)}</i>`);
      }
    }
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.txHistoryKeyboard(safePage, totalPages, lang));
}

async function showTasksListScreen(ctx, user) {
  const lang = userLang(user);
  const tasks = listTasksForUser(user.id);
  const intro = renderTemplate('text_tasks_intro', { first_name: user.first_name }, lang);
  const lines = [intro, ''];

  if (tasks.length === 0) {
    lines.push(
      t(
        lang,
        'No active tasks available right now. Check back soon!',
        'এই মুহূর্তে কোনো সক্রিয় টাস্ক নেই। পরে আবার দেখুন!'
      )
    );
  } else {
    for (const task of tasks) {
      const title = (lang === 'bn' && task.title_bn ? task.title_bn : task.title) || 'Task';
      const status = task.completed
        ? t(lang, '✅ Done', '✅ সম্পন্ন')
        : t(lang, `🎯 +${formatCoins(task.reward_units)} 🪙`, `🎯 +${formatCoins(task.reward_units)} 🪙`);
      lines.push(`• <b>${escapeHtml(title)}</b> — ${status}`);
    }
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.tasksListKeyboard(tasks, lang));
}

async function showTaskDetailScreen(ctx, user, taskId) {
  const lang = userLang(user);
  const tasks = listTasksForUser(user.id);
  const task = tasks.find((tk) => tk.id === Number(taskId));
  if (!task) {
    await showTasksListScreen(ctx, user);
    return;
  }

  const title = (lang === 'bn' && task.title_bn ? task.title_bn : task.title) || 'Task';
  const desc = (lang === 'bn' && task.description_bn ? task.description_bn : task.description) || '';
  const typeLabel =
    task.task_type === 'channel'
      ? t(lang, '📢 Channel Join (Verified)', '📢 চ্যানেল জয়েন (যাচাইকৃত)')
      : t(lang, '🔗 Link Visit', '🔗 লিংক ভিজিট');
  const statusLabel = task.completed
    ? t(lang, '✅ Completed', '✅ সম্পন্ন হয়েছে')
    : t(lang, '🎯 Available', '🎯 সংগ্রহযোগ্য');

  const lines = [
    `📋 <b>${escapeHtml(title)}</b>`,
    ``,
    escapeHtml(desc),
    ``,
    t(lang, `• Type: ${typeLabel}`, `• ধরন: ${typeLabel}`),
    t(lang, `• Reward: <b>+${formatCoins(task.reward_units)} 🪙</b>`, `• পুরস্কার: <b>+${formatCoins(task.reward_units)} 🪙</b>`),
    t(lang, `• Status: ${statusLabel}`, `• অবস্থা: ${statusLabel}`),
  ];

  await sendOrEdit(ctx, lines.join('\n'), kb.taskDetailKeyboard(task, lang));
}

async function handleTaskClaim(ctx, user, taskId) {
  const lang = userLang(user);
  try {
    const res = await claimTaskReward({
      userId: user.id,
      taskId,
      telegram: ctx.telegram,
    });
    if (res.alreadyCompleted) {
      await sendOrEdit(
        ctx,
        t(
          lang,
          '✅ You have already completed this task and received the reward.',
          '✅ আপনি ইতিমধ্যেই এই টাস্কটি সম্পন্ন করে পুরস্কার নিয়েছেন।'
        ),
        kb.taskDetailKeyboard({ ...res.task, completed: true }, lang)
      );
      return;
    }

    const title = (lang === 'bn' && res.task.title_bn ? res.task.title_bn : res.task.title) || 'Task';
    await sendOrEdit(
      ctx,
      t(
        lang,
        `🎉 <b>Task Completed!</b>\n\n<b>${escapeHtml(title)}</b>\nReward credited: <b>+${formatCoins(res.rewardUnits)} 🪙</b>`,
        `🎉 <b>টাস্ক সম্পন্ন হয়েছে!</b>\n\n<b>${escapeHtml(title)}</b>\nবোনাস যুক্ত হয়েছে: <b>+${formatCoins(res.rewardUnits)} 🪙</b>`
      ),
      kb.taskDetailKeyboard({ ...res.task, completed: true }, lang)
    );
  } catch (err) {
    const tasks = listTasksForUser(user.id);
    const task = tasks.find((tk) => tk.id === Number(taskId));
    const replyMarkup = task
      ? kb.taskDetailKeyboard(task, lang)
      : kb.tasksListKeyboard(tasks, lang);
    await sendOrEdit(ctx, `❌ ${escapeHtml(err.message)}`, replyMarkup);
  }
}

async function showLanguageScreen(ctx, user, { forceNew = false } = {}) {
  const lang = userLang(user);
  await sendOrEdit(
    ctx,
    t(
      lang,
      `🌐 <b>Language / ভাষা</b>\n\nSelect your preferred language:`,
      `🌐 <b>ভাষা / Language</b>\n\nআপনার পছন্দের ভাষা নির্বাচন করুন:`
    ),
    kb.langKeyboard(lang),
    { forceNew }
  );
}

async function handleRewardNotifications(telegram, rewardResult) {
  if (!rewardResult || !rewardResult.rewarded) return;
  const refLang = rewardResult.referrerLang === 'bn' ? 'bn' : 'en';

  if (rewardResult.referrerId && rewardResult.rewardUnits > 0) {
    await notifyUser(
      telegram,
      rewardResult.referrerId,
      t(
        refLang,
        `🎉 New successful referral! +${formatCoins(rewardResult.rewardUnits)} 🪙`,
        `🎉 নতুন সফল রেফারেল! +${formatCoins(rewardResult.rewardUnits)} 🪙`
      )
    );
  }

  if (rewardResult.rankUp && rewardResult.rankUp.rankedUp && rewardResult.referrerId) {
    const ru = rewardResult.rankUp;
    const rankLabel = refLang === 'bn' ? ru.rank.labelBn : ru.rank.label;
    const bonusLine =
      ru.bonusUnits > 0
        ? t(
            refLang,
            `🎁 Rank Bonus Credited: <b>+${formatCoins(ru.bonusUnits)} 🪙</b>`,
            `🎁 র‍্যাংক বোনাস যুক্ত হয়েছে: <b>+${formatCoins(ru.bonusUnits)} 🪙</b>`
          )
        : '';
    const msg = renderTemplate(
      'text_rank_up',
      {
        first_name: rewardResult.referrerFirstName || 'Friend',
        rank_label: rankLabel,
        referrals: String(ru.successfulCount),
        bonus_line: bonusLine,
      },
      refLang
    );
    await notifyUser(telegram, rewardResult.referrerId, msg);
  }

  if (rewardResult.uplineId && rewardResult.commissionUnits > 0) {
    let upLang = 'en';
    try {
      const up = getDb().prepare(`SELECT lang FROM users WHERE id = ?`).get(rewardResult.uplineId);
      if (up && up.lang === 'bn') upLang = 'bn';
    } catch (_) {
      upLang = 'en';
    }
    await notifyUser(
      telegram,
      rewardResult.uplineId,
      t(
        upLang,
        `💸 Lifetime commission earned! +${formatCoins(rewardResult.commissionUnits)} 🪙`,
        `💸 লাইফটাইম কমিশন অর্জিত হয়েছে! +${formatCoins(rewardResult.commissionUnits)} 🪙`
      )
    );
  }
}

function registerBotHandlers(bot, botManager) {
  // Private chats only + maintenance / blocked guard
  bot.use(async (ctx, next) => {
    if (!ctx.chat || ctx.chat.type !== 'private') {
      return;
    }
    if (!ctx.from) return;

    const payload = ctx.startPayload || '';
    const { user } = registerOrTouchUser(ctx.from, payload);
    ctx.state.dbUser = user;
    const lang = userLang(user);

    if (!getBoolSetting('bot_enabled', true)) {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery().catch(() => {});
      }
      const msg = renderTemplate('text_maintenance', { first_name: user.first_name }, lang);
      await sendOrEdit(ctx, msg, undefined, { forceNew: !ctx.callbackQuery });
      return;
    }

    if (user.is_blocked) {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery().catch(() => {});
      }
      const msg = renderTemplate('text_blocked', { first_name: user.first_name }, lang);
      await sendOrEdit(ctx, msg, undefined, { forceNew: !ctx.callbackQuery });
      return;
    }

    return next();
  });

  bot.start(async (ctx) => {
    const user = ctx.state.dbUser;
    const lang = userLang(user);
    clearUserState(user.id);

    const welcome = renderTemplate('text_welcome', { first_name: user.first_name }, lang);
    await ctx.reply(welcome, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(async () => {
      await ctx.reply(stripHtml(welcome), { disable_web_page_preview: true });
    });

    const check = await checkChannelMembership(ctx, user, botManager, true);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        t(
          lang,
          '⚠️ We could not verify your subscription right now. Please try again shortly.',
          '⚠️ এই মুহূর্তে আপনার সাবস্ক্রিপশন যাচাই করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'
        ),
        kb.joinChannelKeyboard(getSetting('channel_invite_url', ''), lang),
        { forceNew: true }
      );
      return;
    }

    if (!check.joined) {
      await showJoinScreen(ctx, user, { isError: false, forceNew: true });
      return;
    }

    const rewardResult = completeOnboardingAndReward(user.id);
    await handleRewardNotifications(ctx.telegram, rewardResult);
    await showMainMenu(ctx, user, { forceNew: true });
  });

  bot.command('lang', async (ctx) => {
    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(ctx.state.dbUser.id);
    if (!user) return;
    await showLanguageScreen(ctx, user, { forceNew: true });
  });

  bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery?.data || '';
    await ctx.answerCbQuery().catch(() => {});

    if (!/^[a-z0-9:_-]{1,40}$/.test(data)) {
      return;
    }

    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(ctx.state.dbUser.id);
    if (!user) return;
    const lang = userLang(user);

    // Recheck button always forces a fresh check
    if (data === 'recheck') {
      const check = await checkChannelMembership(ctx, user, botManager, true);
      if (!check.ok) {
        await sendOrEdit(
          ctx,
          t(
            lang,
            '⚠️ We could not verify your subscription right now. Please try again shortly.',
            '⚠️ এই মুহূর্তে আপনার সাবস্ক্রিপশন যাচাই করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          ),
          kb.joinChannelKeyboard(getSetting('channel_invite_url', ''), lang)
        );
        return;
      }
      if (!check.joined) {
        await showJoinScreen(ctx, user, { isError: true });
        return;
      }
      const rewardResult = completeOnboardingAndReward(user.id);
      await handleRewardNotifications(ctx.telegram, rewardResult);
      await showMainMenu(ctx, user);
      return;
    }

    // Language switch is accessible immediately after verification (or anywhere)
    if (data === 'menu:lang') {
      await showLanguageScreen(ctx, user);
      return;
    }
    if (data === 'lang:en' || data === 'lang:bn') {
      const nextLang = data === 'lang:bn' ? 'bn' : 'en';
      getDb().prepare(`UPDATE users SET lang = ? WHERE id = ?`).run(nextLang, user.id);
      const updatedUser = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(user.id);
      await showMainMenu(ctx, updatedUser);
      return;
    }

    // All other actions respect configured recheck interval
    const check = await checkChannelMembership(ctx, user, botManager, false);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        t(
          lang,
          '⚠️ We could not verify your subscription right now. Please try again shortly.',
          '⚠️ এই মুহূর্তে আপনার সাবস্ক্রিপশন যাচাই করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'
        ),
        kb.joinChannelKeyboard(getSetting('channel_invite_url', ''), lang)
      );
      return;
    }
    if (!check.joined) {
      clearUserState(user.id);
      await showJoinScreen(ctx, user, { isError: true });
      return;
    }

    // Route callbacks
    if (data === 'menu:main') {
      await showMainMenu(ctx, user);
    } else if (data === 'menu:refer') {
      await showReferScreen(ctx, user);
    } else if (data === 'menu:wallet') {
      await showWalletScreen(ctx, user);
    } else if (data === 'menu:withdraw') {
      await showWithdrawScreen(ctx, user);
    } else if (data === 'menu:daily') {
      await showDailyBonusScreen(ctx, user);
    } else if (data === 'menu:leaderboard' || data === 'lb:month') {
      await showLeaderboardScreen(ctx, user, 'month');
    } else if (data === 'lb:all') {
      await showLeaderboardScreen(ctx, user, 'all');
    } else if (data === 'menu:tasks') {
      await showTasksListScreen(ctx, user);
    } else if (data.startsWith('task:view:')) {
      const id = Number(data.slice('task:view:'.length));
      if (Number.isInteger(id) && id > 0) {
        await showTaskDetailScreen(ctx, user, id);
      }
    } else if (data.startsWith('task:claim:')) {
      const id = Number(data.slice('task:claim:'.length));
      if (Number.isInteger(id) && id > 0) {
        await handleTaskClaim(ctx, user, id);
      }
    } else if (data.startsWith('refer:list:')) {
      const page = Number(data.slice('refer:list:'.length)) || 1;
      await showMyReferralsScreen(ctx, user, page);
    } else if (data.startsWith('wallet:tx:')) {
      const page = Number(data.slice('wallet:tx:'.length)) || 1;
      await showTxHistoryScreen(ctx, user, page);
    } else if (data === 'menu:help') {
      const text = renderTemplate('text_help_intro', { first_name: user.first_name }, lang);
      await sendOrEdit(ctx, text, kb.helpMenuKeyboard(lang));
    } else if (data.startsWith('cancel:')) {
      const target = data.slice('cancel:'.length);
      clearUserState(user.id);
      if (target === 'menu:withdraw') {
        await showWithdrawScreen(ctx, user);
      } else {
        await showWalletScreen(ctx, user);
      }
    } else if (data === 'wallet:rates') {
      await showConversionRatesScreen(ctx, user);
    } else if (data === 'wallet:payment' || data === 'wallet:upi') {
      await showSelectPaymentMethodScreen(ctx, user);
    } else if (data.startsWith('paymethod:')) {
      const rawMethod = data.slice('paymethod:'.length);
      const norm = normalizePaymentMethod(rawMethod);
      if (!norm.valid) return;
      setUserState(user.id, 'awaiting_payment_number', { method: norm.method });
      await sendOrEdit(
        ctx,
        t(
          lang,
          `💳 <b>Set ${norm.label} Number</b>\n\nPlease type your 11-digit ${norm.label} personal number (e.g. <code>01712345678</code>):`,
          `💳 <b>${norm.label} নম্বর সেট করুন</b>\n\nঅনুগ্রহ করে আপনার ১১ ডিজিটের ${norm.label} পার্সোনাল নম্বর লিখুন (যেমন <code>01712345678</code>):`
        ),
        kb.cancelInputKeyboard('menu:wallet', lang)
      );
    } else if (data === 'w:custom') {
      const minW = getNumericSetting('min_withdrawal', 25);
      const maxW = getNumericSetting('max_withdrawal', 1000);
      setUserState(user.id, 'awaiting_custom_amount');
      await sendOrEdit(
        ctx,
        t(
          lang,
          `⌨️ <b>Enter Withdrawal Amount</b>\n\nType a whole Taka amount between <b>৳${minW}</b> and <b>৳${maxW}</b>:`,
          `⌨️ <b>উত্তোলনের পরিমাণ লিখুন</b>\n\n<b>৳${minW}</b> থেকে <b>৳${maxW}</b>-এর মধ্যে একটি পূর্ণ সংখ্যা লিখুন:`
        ),
        kb.cancelInputKeyboard('menu:withdraw', lang)
      );
    } else if (data.startsWith('w:amt:')) {
      const amt = Number(data.slice('w:amt:'.length));
      await showConfirmWithdrawal(ctx, user, amt);
    } else if (data.startsWith('w:ok:')) {
      const token = data.slice('w:ok:'.length);
      let stateData = null;
      try {
        stateData = user.state_data ? JSON.parse(user.state_data) : null;
      } catch (_) {
        stateData = null;
      }

      if (
        user.state !== 'confirm_withdraw' ||
        !stateData ||
        stateData.token !== token ||
        Date.now() > Number(stateData.expiresAt || 0)
      ) {
        await showWithdrawScreen(ctx, user);
        return;
      }

      // Clear state immediately to prevent double-tap
      clearUserState(user.id);

      try {
        const w = createWithdrawalRequest({
          userId: user.id,
          amountTaka: stateData.amountTaka ?? stateData.amountRupees,
        });
        const acc = formatPaymentAccount(w.payment_method, w.payment_number || w.upi_id, { masked: true });
        await sendOrEdit(
          ctx,
          t(
            lang,
            `✅ <b>Withdrawal Request #${w.id} Submitted</b>\n\n• Amount: <b>${formatBdt(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙)\n• Account: <code>${escapeHtml(acc)}</code>\n• Status: ⏳ Pending\n\nYou will be notified here once processed.`,
            `✅ <b>উত্তোলনের অনুরোধ #${w.id} জমা হয়েছে</b>\n\n• পরিমাণ: <b>${formatBdt(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙)\n• অ্যাকাউন্ট: <code>${escapeHtml(acc)}</code>\n• অবস্থা: ⏳ অপেক্ষমাণ\n\nপ্রক্রিয়া সম্পন্ন হলে আপনাকে এখানে জানানো হবে।`
          ),
          kb.withdrawalHistoryKeyboard([w.id], lang)
        );
      } catch (err) {
        let errorHtml = `❌ ${escapeHtml(err.message)}`;
        if (err.code === 'DAILY_LIMIT' && err.meta) {
          errorHtml = renderTemplate('text_withdrawal_daily_limit', err.meta, lang);
        } else if (err.code === 'MAX_PENDING' && err.meta) {
          errorHtml = renderTemplate('text_withdrawal_max_pending', err.meta, lang);
        }
        await sendOrEdit(ctx, errorHtml, kb.cancelInputKeyboard('menu:withdraw', lang));
      }
    } else if (data === 'w:history') {
      await showWithdrawalHistory(ctx, user);
    } else if (data.startsWith('w:creq:')) {
      const id = Number(data.slice('w:creq:'.length));
      if (!Number.isInteger(id) || id <= 0) return;
      await sendOrEdit(
        ctx,
        t(
          lang,
          `❓ Are you sure you want to cancel withdrawal request <b>#${id}</b> and refund the coins to your wallet?`,
          `❓ আপনি কি নিশ্চিত যে আপনি উত্তোলনের অনুরোধ <b>#${id}</b> বাতিল করে কয়েন ওয়ালেটে ফেরত নিতে চান?`
        ),
        kb.confirmCancelWithdrawalKeyboard(id, lang)
      );
    } else if (data.startsWith('w:cok:')) {
      const id = Number(data.slice('w:cok:'.length));
      if (!Number.isInteger(id) || id <= 0) return;
      try {
        const w = cancelWithdrawalByUser({ userId: user.id, withdrawalId: id });
        await sendOrEdit(
          ctx,
          t(
            lang,
            `✖️ <b>Request #${w.id} Cancelled</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> has been refunded to your available balance.`,
            `✖️ <b>অনুরোধ #${w.id} বাতিল হয়েছে</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।`
          ),
          kb.withdrawalHistoryKeyboard([], lang)
        );
      } catch (err) {
        await sendOrEdit(
          ctx,
          `❌ ${escapeHtml(err.message)}`,
          kb.withdrawalHistoryKeyboard([], lang)
        );
      }
    } else if (data.startsWith('help:')) {
      const topic = data.slice('help:'.length);
      const textKey = HELP_KEY_MAP[topic];
      if (!textKey) return;
      const text = renderTemplate(textKey, { first_name: user.first_name }, lang);
      const supportUrl =
        topic === 'contact_support'
          ? getSupportUrl(getSetting('support_username', ''))
          : '';
      await sendOrEdit(ctx, text, kb.helpTopicKeyboard(supportUrl, lang));
    }
  });

  bot.on('text', async (ctx) => {
    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(ctx.state.dbUser.id);
    if (!user) return;
    const lang = userLang(user);

    const check = await checkChannelMembership(ctx, user, botManager, false);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        t(
          lang,
          '⚠️ We could not verify your subscription right now. Please try again shortly.',
          '⚠️ এই মুহূর্তে আপনার সাবস্ক্রিপশন যাচাই করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'
        ),
        kb.joinChannelKeyboard(getSetting('channel_invite_url', ''), lang),
        { forceNew: true }
      );
      return;
    }
    if (!check.joined) {
      clearUserState(user.id);
      await showJoinScreen(ctx, user, { isError: true, forceNew: true });
      return;
    }

    const input = (ctx.message?.text || '').trim();

    if (user.state === 'awaiting_payment_number' || user.state === 'awaiting_upi') {
      let method = 'bkash';
      try {
        const parsed = user.state_data ? JSON.parse(user.state_data) : null;
        if (parsed && parsed.method) method = parsed.method;
      } catch (_) {
        // default bkash
      }
      const normMethod = normalizePaymentMethod(method);
      const activeMethod = normMethod.valid ? normMethod : { method: 'bkash', label: 'bKash' };

      const checkNum = validatePaymentNumber(input);
      if (!checkNum.valid) {
        await sendOrEdit(
          ctx,
          t(
            lang,
            `❌ ${escapeHtml(checkNum.error)}\n\nPlease enter your 11-digit ${activeMethod.label} number (e.g. <code>01712345678</code>):`,
            `❌ ${escapeHtml(checkNum.error)}\n\nঅনুগ্রহ করে আপনার ১১ ডিজিটের ${activeMethod.label} নম্বর দিন (যেমন <code>01712345678</code>):`
          ),
          kb.cancelInputKeyboard('menu:wallet', lang),
          { forceNew: true }
        );
        return;
      }
      const legacyLabel = `${activeMethod.label}: ${checkNum.number}`;
      getDb()
        .prepare(
          `UPDATE users SET payment_method = ?, payment_number = ?, upi_id = ?, state = NULL, state_data = NULL WHERE id = ?`
        )
        .run(activeMethod.method, checkNum.number, legacyLabel, user.id);
      const updatedUser = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(user.id);
      await showWalletScreen(ctx, updatedUser);
      return;
    }

    if (user.state === 'awaiting_custom_amount') {
      const cleaned = input.replace(/[৳₹,\s]|bdt|tk/gi, '');
      if (!/^\d+$/.test(cleaned)) {
        await sendOrEdit(
          ctx,
          t(
            lang,
            `❌ Please enter a valid whole Taka amount (e.g. <code>100</code>):`,
            `❌ অনুগ্রহ করে একটি সঠিক পূর্ণ সংখ্যার পরিমাণ লিখুন (যেমন <code>100</code>):`
          ),
          kb.cancelInputKeyboard('menu:withdraw', lang),
          { forceNew: true }
        );
        return;
      }
      const taka = Number(cleaned);
      await showConfirmWithdrawal(ctx, user, taka);
      return;
    }

    // Any other plain text shows the main menu
    await showMainMenu(ctx, user, { forceNew: true });
  });
}

module.exports = {
  registerBotHandlers,
  notifyUser,
  explainChannelError,
  handleRewardNotifications,
};
