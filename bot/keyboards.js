'use strict';

function t(lang, en, bn) {
  return lang === 'bn' ? bn : en;
}

function joinChannelKeyboard(channelInviteUrl, lang = 'en') {
  const rows = [];
  if (channelInviteUrl) {
    rows.push([{ text: t(lang, '📢 Join Channel', '📢 চ্যানেলে যোগ দিন'), url: channelInviteUrl }]);
  }
  rows.push([{ text: t(lang, '✅ I Have Joined – Recheck', '✅ যোগ দিয়েছি – যাচাই করুন'), callback_data: 'recheck' }]);
  return { inline_keyboard: rows };
}

function joinChannelsKeyboard(channels = [], lang = 'en') {
  const rows = [];
  for (const ch of channels || []) {
    if (ch && ch.invite_url) {
      const label = ch.label && !ch.label.startsWith('-100') ? ch.label : '';
      const text = label
        ? t(lang, `📢 Join ${label}`, `📢 যোগ দিন: ${label}`)
        : t(lang, '📢 Join Channel', '📢 চ্যানেলে যোগ দিন');
      rows.push([{ text: text.slice(0, 60), url: ch.invite_url }]);
    }
  }
  rows.push([{ text: t(lang, '✅ I Have Joined – Recheck', '✅ যোগ দিয়েছি – যাচাই করুন'), callback_data: 'recheck' }]);
  return { inline_keyboard: rows };
}

function mainMenuKeyboard(opts = {}) {
  const { lang = 'en', miniappUrl = '', starsEnabled = true } =
    typeof opts === 'string' ? { lang: opts } : opts || {};
  const rows = [
    [
      { text: t(lang, '👥 Refer & Earn', '👥 রেফার ও আয়'), callback_data: 'menu:refer' },
      { text: t(lang, '💰 Wallet', '💰 ওয়ালেট'), callback_data: 'menu:wallet' },
    ],
    [
      { text: t(lang, '💸 Payment Request', '💸 টাকা তুলুন'), callback_data: 'menu:withdraw' },
      { text: t(lang, '🎁 Daily Bonus', '🎁 দৈনিক বোনাস'), callback_data: 'menu:daily' },
    ],
    [
      { text: t(lang, '📢 Channel Tasks', '📢 চ্যানেল টাস্ক'), callback_data: 'menu:chtasks' },
      { text: t(lang, '📋 Tasks', '📋 টাস্ক ও মিশন'), callback_data: 'menu:tasks' },
    ],
    [
      { text: t(lang, '🏆 Leaderboard', '🏆 লিডারবোর্ড'), callback_data: 'menu:leaderboard' },
      { text: t(lang, '👥 My Referrals', '👥 আমার রেফারেল'), callback_data: 'refer:list:1' },
    ],
    [
      ...(starsEnabled
        ? [{ text: t(lang, '📣 Promote Channel', '📣 চ্যানেল প্রমোট'), callback_data: 'menu:promote' }]
        : []),
      { text: t(lang, '❓ Help & Support', '❓ সাহায্য ও সাপোর্ট'), callback_data: 'menu:help' },
    ],
    [{ text: '🌐 বাংলা / English', callback_data: 'menu:lang' }],
  ];

  if (miniappUrl && /^https:\/\/.+/i.test(miniappUrl)) {
    rows.push([
      {
        text: t(lang, '📱 Open App', '📱 মিনি অ্যাপ খুলুন'),
        web_app: { url: miniappUrl },
      },
    ]);
  }

  return { inline_keyboard: rows };
}

function referKeyboard(refLink, shareMessage, lang = 'en') {
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(shareMessage)}`;
  return {
    inline_keyboard: [
      [
        { text: t(lang, '📋 Copy Link', '📋 লিংক কপি করুন'), copy_text: { text: refLink } },
        { text: t(lang, '📤 Share Link', '📤 লিংক শেয়ার করুন'), url: shareUrl },
      ],
      [{ text: t(lang, '👥 My Referrals', '👥 আমার রেফারেল তালিকা'), callback_data: 'refer:list:1' }],
      [{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }],
    ],
  };
}

function walletKeyboard(hasPayment, lang = 'en') {
  return {
    inline_keyboard: [
      [
        {
          text: hasPayment
            ? t(lang, '💳 Change bKash / Nagad / Rocket', '💳 bKash / Nagad / Rocket পরিবর্তন')
            : t(lang, '💳 Set bKash / Nagad / Rocket', '💳 bKash / Nagad / Rocket সেট করুন'),
          callback_data: 'wallet:payment',
        },
      ],
      [
        { text: t(lang, '📜 Transaction History', '📜 লেনদেনের ইতিহাস'), callback_data: 'wallet:tx:1' },
        { text: t(lang, '📊 Coin Rates', '📊 কয়েন রেট'), callback_data: 'wallet:rates' },
      ],
      [
        { text: t(lang, '💸 Payment Request', '💸 টাকা তুলুন'), callback_data: 'menu:withdraw' },
        { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
      ],
    ],
  };
}

function paymentMethodKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: '💗 bKash', callback_data: 'paymethod:bkash' },
        { text: '🧡 Nagad', callback_data: 'paymethod:nagad' },
        { text: '🚀 Rocket', callback_data: 'paymethod:rocket' },
      ],
      [{ text: t(lang, '✖️ Cancel', '✖️ বাতিল'), callback_data: 'cancel:menu:wallet' }],
    ],
  };
}

function ratesKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: t(lang, '⬅️ Back to Wallet', '⬅️ ওয়ালেটে ফিরুন'), callback_data: 'menu:wallet' },
        { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
      ],
    ],
  };
}

function cancelInputKeyboard(backTarget = 'menu:wallet', lang = 'en') {
  return {
    inline_keyboard: [[{ text: t(lang, '✖️ Cancel', '✖️ বাতিল'), callback_data: `cancel:${backTarget}` }]],
  };
}

function withdrawKeyboard({ balanceTaka, minW, maxW, hasPayment, lang = 'en' }) {
  const rows = [];
  if (hasPayment && balanceTaka >= minW) {
    const candidates = Array.from(new Set([minW, 50, 100, 250, 500, 1000]))
      .filter((v) => v >= minW && v <= maxW && v <= balanceTaka)
      .sort((a, b) => a - b);

    for (let i = 0; i < candidates.length; i += 3) {
      rows.push(
        candidates.slice(i, i + 3).map((amt) => ({
          text: `৳${amt.toLocaleString('en-BD')}`,
          callback_data: `w:amt:${amt}`,
        }))
      );
    }

    const maxPossible = Math.min(maxW, Math.floor(balanceTaka));
    if (maxPossible >= minW) {
      rows.push([
        {
          text: t(
            lang,
            `💯 Withdraw max (৳${maxPossible.toLocaleString('en-BD')})`,
            `💯 সর্বোচ্চ তুলুন (৳${maxPossible.toLocaleString('en-BD')})`
          ),
          callback_data: `w:amt:${maxPossible}`,
        },
      ]);
    }
    rows.push([{ text: t(lang, '⌨️ Enter custom amount', '⌨️ কাস্টম পরিমাণ লিখুন'), callback_data: 'w:custom' }]);
  } else if (!hasPayment) {
    rows.push([
      {
        text: t(lang, '💳 Set bKash / Nagad / Rocket', '💳 bKash / Nagad / Rocket সেট করুন'),
        callback_data: 'wallet:payment',
      },
    ]);
  }

  rows.push([{ text: t(lang, '🧾 Withdrawal History', '🧾 উত্তোলনের ইতিহাস'), callback_data: 'w:history' }]);
  rows.push([{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

function confirmWithdrawKeyboard(token, lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: t(lang, '✅ Confirm Request', '✅ নিশ্চিত করুন'), callback_data: `w:ok:${token}` },
        { text: t(lang, '✖️ Cancel', '✖️ বাতিল'), callback_data: 'menu:withdraw' },
      ],
    ],
  };
}

function withdrawalHistoryKeyboard(pendingIds = [], lang = 'en') {
  const rows = [];
  for (const id of pendingIds) {
    rows.push([
      {
        text: t(lang, `✖️ Cancel request #${id}`, `✖️ অনুরোধ #${id} বাতিল করুন`),
        callback_data: `w:creq:${id}`,
      },
    ]);
  }
  rows.push([
    { text: t(lang, '⬅️ Back', '⬅️ পেছনে'), callback_data: 'menu:withdraw' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function confirmCancelWithdrawalKeyboard(id, lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: t(lang, `✅ Yes, Cancel #${id}`, `✅ হ্যাঁ, #${id} বাতিল করুন`), callback_data: `w:cok:${id}` },
        { text: t(lang, '⬅️ Back', '⬅️ পেছনে'), callback_data: 'w:history' },
      ],
    ],
  };
}

function helpMenuKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [{ text: t(lang, '🤖 How Does This Bot Work?', '🤖 এই বট কীভাবে কাজ করে?'), callback_data: 'help:how_it_works' }],
      [{ text: t(lang, '🪙 How to Earn Coins?', '🪙 কীভাবে কয়েন আয় করবেন?'), callback_data: 'help:how_to_earn' }],
      [{ text: t(lang, '👥 How to Refer Friends?', '👥 বন্ধুদের রেফার করবেন কীভাবে?'), callback_data: 'help:how_to_refer' }],
      [{ text: t(lang, '💸 Lifetime Commission', '💸 লাইফটাইম কমিশন'), callback_data: 'help:commission' }],
      [{ text: t(lang, '🏦 How to Withdraw Money?', '🏦 টাকা তুলবেন কীভাবে?'), callback_data: 'help:how_to_withdraw' }],
      [{ text: t(lang, '📏 Minimum Withdrawal', '📏 সর্বনিম্ন উত্তোলন'), callback_data: 'help:min_withdrawal' }],
      [{ text: t(lang, '💬 Contact Support', '💬 সাপোর্টে যোগাযোগ'), callback_data: 'help:contact_support' }],
      [{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }],
    ],
  };
}

function helpTopicKeyboard(supportUrl = '', lang = 'en') {
  const rows = [];
  if (supportUrl) {
    rows.push([{ text: t(lang, '💬 Message Support', '💬 সাপোর্টে মেসেজ দিন'), url: supportUrl }]);
  }
  rows.push([
    { text: t(lang, '⬅️ Back to Help', '⬅️ সাহায্যে ফিরুন'), callback_data: 'menu:help' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function dailyBonusKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: t(lang, '💰 Wallet', '💰 ওয়ালেট'), callback_data: 'menu:wallet' },
        { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
      ],
    ],
  };
}

function leaderboardKeyboard(period = 'month', lang = 'en') {
  const monthLabel =
    period === 'month'
      ? t(lang, '• 📅 This Month •', '• 📅 এই মাস •')
      : t(lang, '📅 This Month', '📅 এই মাস');
  const allLabel =
    period === 'all'
      ? t(lang, '• 🏅 All Time •', '• 🏅 সর্বকালীন •')
      : t(lang, '🏅 All Time', '🏅 সর্বকালীন');
  return {
    inline_keyboard: [
      [
        { text: monthLabel, callback_data: 'lb:month' },
        { text: allLabel, callback_data: 'lb:all' },
      ],
      [{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }],
    ],
  };
}

function myReferralsKeyboard(page, totalPages, lang = 'en') {
  const rows = [];
  const nav = [];
  if (page > 1) {
    nav.push({ text: t(lang, '⬅️ Prev', '⬅️ আগের'), callback_data: `refer:list:${page - 1}` });
  }
  if (page < totalPages) {
    nav.push({ text: t(lang, 'Next ➡️', 'পরের ➡️'), callback_data: `refer:list:${page + 1}` });
  }
  if (nav.length > 0) rows.push(nav);
  rows.push([
    { text: t(lang, '⬅️ Refer & Earn', '⬅️ রেফার ও আয়'), callback_data: 'menu:refer' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function txHistoryKeyboard(page, totalPages, lang = 'en') {
  const rows = [];
  const nav = [];
  if (page > 1) {
    nav.push({ text: t(lang, '⬅️ Prev', '⬅️ আগের'), callback_data: `wallet:tx:${page - 1}` });
  }
  if (page < totalPages) {
    nav.push({ text: t(lang, 'Next ➡️', 'পরের ➡️'), callback_data: `wallet:tx:${page + 1}` });
  }
  if (nav.length > 0) rows.push(nav);
  rows.push([
    { text: t(lang, '⬅️ Wallet', '⬅️ ওয়ালেট'), callback_data: 'menu:wallet' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function tasksListKeyboard(tasks, lang = 'en') {
  const rows = [];
  for (const task of tasks) {
    const title = (lang === 'bn' && task.title_bn ? task.title_bn : task.title) || 'Task';
    const prefix = task.completed ? '✅ ' : '🎯 ';
    const label = `${prefix}${title}`.slice(0, 48);
    rows.push([{ text: label, callback_data: `task:view:${task.id}` }]);
  }
  rows.push([{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

function taskDetailKeyboard(task, lang = 'en') {
  const rows = [];
  if (task.target_url) {
    rows.push([{ text: t(lang, '🔗 Open Task', '🔗 টাস্ক খুলুন'), url: task.target_url }]);
  }
  if (!task.completed) {
    rows.push([
      {
        text: t(lang, '✅ Verify & Claim Reward', '✅ যাচাই করে বোনাস নিন'),
        callback_data: `task:claim:${task.id}`,
      },
    ]);
  }
  rows.push([
    { text: t(lang, '⬅️ All Tasks', '⬅️ সব টাস্ক'), callback_data: 'menu:tasks' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function langKeyboard(currentLang = 'en') {
  return {
    inline_keyboard: [
      [
        {
          text: currentLang === 'en' ? '✅ 🇬🇧 English' : '🇬🇧 English',
          callback_data: 'lang:en',
        },
        {
          text: currentLang === 'bn' ? '✅ 🇧🇩 বাংলা' : '🇧🇩 বাংলা',
          callback_data: 'lang:bn',
        },
      ],
      [{ text: t(currentLang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }],
    ],
  };
}

function channelTasksListKeyboard(campaigns, lang = 'en') {
  const rows = [];
  for (const camp of campaigns) {
    const title = camp.channel_title || camp.channel_username || 'Channel';
    const prefix = camp.completed ? '✅ ' : '📢 ';
    const suffix = camp.completed ? '' : ` (+${camp.reward_coins_formatted})`;
    rows.push([
      {
        text: `${prefix}${title}${suffix}`.slice(0, 52),
        callback_data: `chtask:view:${camp.id}`,
      },
    ]);
  }
  rows.push([{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

function channelTaskDetailKeyboard(camp, lang = 'en') {
  const rows = [];
  if (camp.channel_invite_url) {
    rows.push([{ text: t(lang, '📢 Join Channel', '📢 চ্যানেলে যোগ দিন'), url: camp.channel_invite_url }]);
  }
  if (!camp.completed) {
    rows.push([
      {
        text: t(lang, '✅ Verify & Claim Reward', '✅ যাচাই করে বোনাস নিন'),
        callback_data: `chtask:claim:${camp.id}`,
      },
    ]);
  }
  rows.push([
    { text: t(lang, '⬅️ Channel Tasks', '⬅️ চ্যানেল টাস্ক'), callback_data: 'menu:chtasks' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function promoteMenuKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [{ text: t(lang, '🚀 Promote a Channel', '🚀 চ্যানেল প্রমোট করুন'), callback_data: 'promo:new' }],
      [{ text: t(lang, '📊 My Campaigns', '📊 আমার ক্যাম্পেইন'), callback_data: 'promo:mine' }],
      [{ text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' }],
    ],
  };
}

function promotePackagesKeyboard(packages, minUsers, maxUsers, starsPerJoin, lang = 'en') {
  const rows = [];
  for (const pkg of packages) {
    const base = pkg.joins * starsPerJoin;
    const stars = Math.max(1, Math.round(base * (1 - (pkg.discount_pct || 0) / 100)));
    const discText = pkg.discount_pct > 0 ? ` (-${pkg.discount_pct}%)` : '';
    rows.push([
      {
        text: `⭐ ${pkg.joins} Joins — ${stars} Stars${discText}`,
        callback_data: `promo:pkg:${pkg.joins}`,
      },
    ]);
  }
  rows.push([
    {
      text: t(lang, `⌨️ Custom (${minUsers}–${maxUsers} joins)`, `⌨️ কাস্টম (${minUsers}–${maxUsers})`),
      callback_data: 'promo:custom',
    },
  ]);
  rows.push([
    { text: t(lang, '✖️ Cancel', '✖️ বাতিল'), callback_data: 'menu:promote' },
  ]);
  return { inline_keyboard: rows };
}

function promoteConfirmKeyboard(token, starsAmount, lang = 'en') {
  return {
    inline_keyboard: [
      [
        {
          text: t(lang, `⭐ Pay ${starsAmount} Stars`, `⭐ ${starsAmount} স্টার পে করুন`),
          callback_data: `promo:pay:${token}`,
        },
      ],
      [
        { text: t(lang, '✖️ Cancel', '✖️ বাতিল'), callback_data: 'menu:promote' },
      ],
    ],
  };
}

function myCampaignsKeyboard(campaigns, lang = 'en') {
  const rows = [];
  for (const c of campaigns) {
    if (c.status === 'active' || c.status === 'paused') {
      const label =
        c.status === 'active'
          ? t(lang, `⏸️ Pause #${c.id} (${c.channel_username || c.channel_title})`, `⏸️ থামান #${c.id}`)
          : t(lang, `▶️ Resume #${c.id} (${c.channel_username || c.channel_title})`, `▶️ চালু করুন #${c.id}`);
      rows.push([{ text: label.slice(0, 52), callback_data: `promo:toggle:${c.id}` }]);
    }
  }
  rows.push([{ text: t(lang, '🚀 Promote New Channel', '🚀 নতুন চ্যানেল প্রমোট'), callback_data: 'promo:new' }]);
  rows.push([
    { text: t(lang, '⬅️ Back', '⬅️ পেছনে'), callback_data: 'menu:promote' },
    { text: t(lang, '🏠 Main Menu', '🏠 মেইন মেনু'), callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

module.exports = {
  joinChannelKeyboard,
  joinChannelsKeyboard,
  mainMenuKeyboard,
  referKeyboard,
  walletKeyboard,
  paymentMethodKeyboard,
  ratesKeyboard,
  cancelInputKeyboard,
  withdrawKeyboard,
  confirmWithdrawKeyboard,
  withdrawalHistoryKeyboard,
  confirmCancelWithdrawalKeyboard,
  helpMenuKeyboard,
  helpTopicKeyboard,
  dailyBonusKeyboard,
  leaderboardKeyboard,
  myReferralsKeyboard,
  txHistoryKeyboard,
  tasksListKeyboard,
  taskDetailKeyboard,
  langKeyboard,
  channelTasksListKeyboard,
  channelTaskDetailKeyboard,
  promoteMenuKeyboard,
  promotePackagesKeyboard,
  promoteConfirmKeyboard,
  myCampaignsKeyboard,
};
