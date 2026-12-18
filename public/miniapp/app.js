(function () {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;

  const I18N = {
    en: {
      avail_balance: 'Available Balance',
      pending: 'Pending',
      total_earned: 'Total Earned',
      daily_checkin: '🎁 Daily Check-In',
      rank_progress: '🏅 Rank Progress',
      direct_refs: 'Direct Referrals',
      successful_refs: 'Verified',
      comm_earned: 'Commission',
      refer_earn: '👥 Refer & Earn',
      copy: 'Copy',
      share: 'Share',
      tasks_title: '📋 Tasks & Missions',
      leaderboard: '🏆 Leaderboard',
      this_month: 'Month',
      all_time: 'All',
      payout_account: '💳 Payout Account',
      save_account: 'Save Account Number',
      withdraw_title: '💸 Request Withdrawal',
      submit_withdraw: 'Submit Request',
      recent_withdrawals: '🧾 Recent Withdrawals',
      activity_history: '📜 Activity History',
      transactions: 'Ledger',
      referrals: 'Referrals',
      need_help: '💬 Need Help?',
      support_desc: 'Contact our support team if you have any questions about referrals or payouts.',
      contact_support: 'Contact Support',
      nav_home: 'Home',
      nav_earn: 'Earn',
      nav_wallet: 'Wallet',
      nav_history: 'History',
      claim_btn: 'Claim Daily Bonus',
      claimed_btn: 'Already Claimed Today',
      open_task: 'Open',
      claim_task: 'Verify & Claim',
      completed: 'Done',
      no_tasks: 'No active tasks right now.',
      no_lb: 'No referrals recorded in this period yet.',
      no_withdrawals: 'No withdrawal requests yet.',
      no_history: 'No records found.',
      cancel: 'Cancel',
    },
    bn: {
      avail_balance: 'উত্তোলনযোগ্য ব্যালেন্স',
      pending: 'অপেক্ষমাণ',
      total_earned: 'মোট আয়',
      daily_checkin: '🎁 দৈনিক চেক-ইন',
      rank_progress: '🏅 র‍্যাংক অগ্রগতি',
      direct_refs: 'সরাসরি রেফার',
      successful_refs: 'ভেরিফায়েড',
      comm_earned: 'কমিশন',
      refer_earn: '👥 রেফার ও আয়',
      copy: 'কপি',
      share: 'শেয়ার',
      tasks_title: '📋 টাস্ক ও মিশন',
      leaderboard: '🏆 লিডারবোর্ড',
      this_month: 'এই মাস',
      all_time: 'সর্বকালীন',
      payout_account: '💳 পেমেন্ট অ্যাকাউন্ট',
      save_account: 'নম্বর সেভ করুন',
      withdraw_title: '💸 টাকা উত্তোলন',
      submit_withdraw: 'অনুরোধ জমা দিন',
      recent_withdrawals: '🧾 সাম্প্রতিক উত্তোলন',
      activity_history: '📜 কার্যকলাপের ইতিহাস',
      transactions: 'লেনদেন',
      referrals: 'রেফারেল',
      need_help: '💬 সাহায্য প্রয়োজন?',
      support_desc: 'রেফারেল বা পেমেন্ট সংক্রান্ত যেকোনো প্রশ্নে আমাদের সাপোর্ট টিমে যোগাযোগ করুন।',
      contact_support: 'সাপোর্টে যোগাযোগ',
      nav_home: 'হোম',
      nav_earn: 'আয়',
      nav_wallet: 'ওয়ালেট',
      nav_history: 'ইতিহাস',
      claim_btn: 'দৈনিক বোনাস নিন',
      claimed_btn: 'আজকের বোনাস নেওয়া হয়েছে',
      open_task: 'খুলুন',
      claim_task: 'যাচাই ও ক্লেইম',
      completed: 'সম্পন্ন',
      no_tasks: 'এই মুহূর্তে কোনো সক্রিয় টাস্ক নেই।',
      no_lb: 'এই সময়ে এখনও কোনো রেফারেল নেই।',
      no_withdrawals: 'এখনও কোনো উত্তোলনের অনুরোধ নেই।',
      no_history: 'কোনো তথ্য পাওয়া যায়নি।',
      cancel: 'বাতিল',
    },
  };

  const state = {
    initData: tg && tg.initData ? tg.initData : '',
    me: null,
    activeTab: 'home',
    lbPeriod: 'month',
    histTab: 'tx',
    histPage: 1,
    selectedMethod: 'bkash',
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function lang() {
    return state.me?.user?.lang === 'bn' ? 'bn' : 'en';
  }

  function t(key) {
    const l = lang();
    return (I18N[l] && I18N[l][key]) || I18N.en[key] || key;
  }

  function haptic(type) {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (type === 'success' || type === 'error' || type === 'warning') {
        tg.HapticFeedback.notificationOccurred(type);
      } else {
        tg.HapticFeedback.impactOccurred('light');
      }
    } catch (_) {
      // ignore on unsupported clients
    }
  }

  function showToast(msg, type = 'info') {
    const container = $('ma-toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `ma-toast ${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  async function api(path, options = {}) {
    const headers = {
      Authorization: `tma ${state.initData}`,
      ...(options.headers || {}),
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`/api/miniapp${path}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function showGate(icon, title, desc, { showJoin = false, inviteUrl = '' } = {}) {
    $('ma-shell').classList.add('hidden');
    $('ma-gate-view').classList.remove('hidden');
    $('ma-gate-icon').textContent = icon;
    $('ma-gate-title').textContent = title;
    $('ma-gate-desc').textContent = desc;
    const actions = $('ma-gate-actions');
    const joinLink = $('ma-join-link');
    if (showJoin) {
      actions.classList.remove('hidden');
      if (inviteUrl) {
        joinLink.href = inviteUrl;
        joinLink.classList.remove('hidden');
      } else {
        joinLink.classList.add('hidden');
      }
    } else {
      actions.classList.add('hidden');
    }
  }

  function applyTranslations() {
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (k) el.textContent = t(k);
    });
    $('ma-lang-btn').textContent = lang() === 'bn' ? '🌐 বাংলা' : '🌐 EN';
  }

  function formatDate(ms) {
    try {
      return new Date(Number(ms)).toLocaleDateString(lang() === 'bn' ? 'bn-BD' : 'en-BD', {
        timeZone: 'Asia/Dhaka',
        day: '2-digit',
        month: 'short',
      });
    } catch (_) {
      return '';
    }
  }

  function renderMe() {
    const me = state.me;
    if (!me) return;
    applyTranslations();

    const l = lang();
    $('ma-user-name').textContent = me.user.first_name || 'User';
    $('ma-user-rank').textContent = l === 'bn' ? me.rank.label_bn : me.rank.label;

    // Home
    $('ma-balance-coins').textContent = `${me.wallet.balance_coins} 🪙`;
    $('ma-balance-bdt').textContent = me.wallet.balance_bdt;
    $('ma-reserved-coins').textContent = `${me.wallet.reserved_coins} 🪙`;
    $('ma-earned-coins').textContent = `${me.wallet.total_earned_coins} 🪙`;

    const promoEl = $('ma-promo-banner');
    if (me.promo) {
      promoEl.classList.remove('hidden');
      promoEl.textContent =
        l === 'bn'
          ? `🔥 চলমান প্রোমো (${me.promo.multiplier}x): ${me.promo.name}!`
          : `🔥 Active Promo (${me.promo.multiplier}x): ${me.promo.name}!`;
    } else {
      promoEl.classList.add('hidden');
    }

    const d = me.daily;
    $('ma-streak-badge').textContent = `🔥 ${d.currentStreak}d`;
    const dailyBtn = $('ma-daily-btn');
    if (d.claimedToday) {
      dailyBtn.disabled = true;
      dailyBtn.textContent = t('claimed_btn');
      $('ma-daily-sub').textContent =
        l === 'bn'
          ? `সর্বোচ্চ স্ট্রিক: ${d.longestStreak} দিন`
          : `Longest streak: ${d.longestStreak} day(s)`;
    } else {
      dailyBtn.disabled = false;
      dailyBtn.textContent = `${t('claim_btn')} (+${d.nextRewardCoins} 🪙)`;
      $('ma-daily-sub').textContent =
        l === 'bn'
          ? `আজকের পুরস্কার: +${d.nextRewardCoins} 🪙`
          : `Today's reward: +${d.nextRewardCoins} 🪙`;
    }

    $('ma-rank-progress-text').textContent = `${me.rank.progress_pct}%`;
    $('ma-rank-progress-fill').style.setProperty('--prog-w', `${me.rank.progress_pct}%`);
    if (me.rank.next_label) {
      const nextLbl = l === 'bn' ? me.rank.next_label_bn : me.rank.next_label;
      $('ma-rank-next-desc').textContent =
        l === 'bn'
          ? `${nextLbl} হতে আরও ${me.rank.remaining_for_next}টি সফল রেফারেল প্রয়োজন`
          : `${me.rank.remaining_for_next} more verified referrals to reach ${nextLbl}`;
    } else {
      $('ma-rank-next-desc').textContent =
        l === 'bn' ? 'সর্বোচ্চ র‍্যাংক অর্জিত হয়েছে!' : 'Maximum rank achieved!';
    }

    $('ma-stat-direct').textContent = String(me.stats.totalDirect);
    $('ma-stat-success').textContent = String(me.stats.successful);
    $('ma-stat-comm').textContent = `${me.wallet.total_commission_coins} 🪙`;

    // Earn
    $('ma-ref-link').textContent = me.user.ref_link;
    $('ma-refer-reward-line').textContent =
      l === 'bn'
        ? `প্রতিটি সফল রেফারে ${me.settings.effective_reward_coins} 🪙 (${me.settings.effective_reward_bdt}) + ${me.settings.commission_percent}% কমিশন`
        : `Earn ${me.settings.effective_reward_coins} 🪙 (${me.settings.effective_reward_bdt}) per verified friend + ${me.settings.commission_percent}% commission`;

    // Wallet
    const savedBadge = $('ma-saved-account-badge');
    savedBadge.textContent = me.user.payment_account_masked || (l === 'bn' ? 'সেট নেই' : 'Not set');
    if (me.user.payment_method) {
      setSelectedMethod(me.user.payment_method);
    }

    $('ma-rate-badge').textContent = `${me.settings.coins_per_taka} 🪙 = ৳1`;
    $('ma-withdraw-limits').textContent =
      l === 'bn'
        ? `সীমা: ৳${me.settings.min_withdrawal} – ৳${me.settings.max_withdrawal}`
        : `Limits: ৳${me.settings.min_withdrawal} – ৳${me.settings.max_withdrawal}`;

    const presetsEl = $('ma-presets');
    const minW = me.settings.min_withdrawal;
    const maxW = me.settings.max_withdrawal;
    const balTaka = me.wallet.balance_taka_floor;
    const candidates = Array.from(new Set([minW, 50, 100, 250, 500, 1000]))
      .filter((v) => v >= minW && v <= maxW && v <= Math.max(balTaka, minW))
      .sort((a, b) => a - b);
    presetsEl.innerHTML = candidates
      .map((amt) => `<button type="button" class="ma-preset-btn" data-preset-amt="${amt}">৳${amt}</button>`)
      .join('');

    // Support
    const supportCard = $('ma-support-card');
    if (me.settings.support_url) {
      supportCard.classList.remove('hidden');
      $('ma-support-link').href = me.settings.support_url;
    } else {
      supportCard.classList.add('hidden');
    }
  }

  function setSelectedMethod(method) {
    state.selectedMethod = method;
    document.querySelectorAll('.ma-method-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.method === method);
    });
  }

  async function loadTasks() {
    const container = $('ma-tasks-list');
    try {
      const data = await api('/tasks');
      const tasks = data.tasks || [];
      if (tasks.length === 0) {
        container.innerHTML = `<div class="ma-muted">${esc(t('no_tasks'))}</div>`;
        return;
      }
      const l = lang();
      container.innerHTML = tasks
        .map((tk) => {
          const title = l === 'bn' && tk.title_bn ? tk.title_bn : tk.title;
          const desc = l === 'bn' && tk.description_bn ? tk.description_bn : tk.description;
          const actionHtml = tk.completed
            ? `<span class="ma-badge completed">✅ ${esc(t('completed'))}</span>`
            : `<div class="ma-btn-row">
                 <button type="button" class="ma-btn ma-btn-secondary ma-btn-sm" data-open-url="${esc(tk.target_url)}">${esc(t('open_task'))}</button>
                 <button type="button" class="ma-btn ma-btn-primary ma-btn-sm" data-claim-task="${tk.id}">${esc(t('claim_task'))}</button>
               </div>`;
          return `<div class="ma-item-row">
            <div class="ma-item-main">
              <div class="ma-item-title">${esc(title)}</div>
              <div class="ma-item-sub">${esc(desc)} · <strong>+${esc(tk.reward_coins)} 🪙</strong></div>
              ${tk.completed ? '' : `<div class="ma-item-sub"></div>`}
            </div>
            <div class="ma-item-right">${actionHtml}</div>
          </div>`;
        })
        .join('');
    } catch (err) {
      container.innerHTML = `<div class="ma-muted">${esc(err.message)}</div>`;
    }
  }

  async function loadLeaderboard() {
    const listEl = $('ma-lb-list');
    const mineEl = $('ma-lb-mine');
    try {
      const data = await api(`/leaderboard?period=${encodeURIComponent(state.lbPeriod)}`);
      const l = lang();
      if (data.my_rank) {
        mineEl.textContent =
          l === 'bn'
            ? `আপনার র‍্যাংক: #${data.my_rank} / ${data.total_ranked} (${data.my_count}টি রেফার)`
            : `Your Rank: #${data.my_rank} of ${data.total_ranked} (${data.my_count} referrals)`;
      } else {
        mineEl.textContent =
          l === 'bn'
            ? 'আপনার র‍্যাংক: এখনও তালিকায় নেই'
            : 'Your Rank: Not ranked yet';
      }

      const rows = data.top10 || [];
      if (rows.length === 0) {
        listEl.innerHTML = `<div class="ma-muted">${esc(t('no_lb'))}</div>`;
        return;
      }
      const medals = ['🥇', '🥈', '🥉'];
      listEl.innerHTML = rows
        .map((r) => {
          const badge = r.rank <= 3 ? medals[r.rank - 1] : `#${r.rank}`;
          const you = r.is_me ? (l === 'bn' ? ' (আপনি)' : ' (You)') : '';
          return `<div class="ma-item-row">
            <div class="ma-item-main">
              <div class="ma-item-title">${badge} ${esc(r.masked_name)}${esc(you)}</div>
              <div class="ma-item-sub">${r.ref_count} ${l === 'bn' ? 'টি রেফার' : 'referrals'}</div>
            </div>
            <div class="ma-item-right"><strong>${esc(r.reward_coins)} 🪙</strong></div>
          </div>`;
        })
        .join('');
    } catch (err) {
      listEl.innerHTML = `<div class="ma-muted">${esc(err.message)}</div>`;
    }
  }

  async function loadWithdrawals() {
    const listEl = $('ma-withdrawals-list');
    try {
      const data = await api('/withdrawals');
      const rows = data.rows || [];
      if (rows.length === 0) {
        listEl.innerHTML = `<div class="ma-muted">${esc(t('no_withdrawals'))}</div>`;
        return;
      }
      listEl.innerHTML = rows
        .map((w) => {
          const cancelBtn =
            w.status === 'pending'
              ? `<button type="button" class="ma-btn ma-btn-danger ma-btn-sm" data-cancel-wd="${w.id}">${esc(t('cancel'))}</button>`
              : '';
          const trx = w.payment_ref ? ` · TrxID: ${esc(w.payment_ref)}` : '';
          const reason = w.admin_note && w.status === 'rejected' ? ` · ${esc(w.admin_note)}` : '';
          return `<div class="ma-item-row">
            <div class="ma-item-main">
              <div class="ma-item-title">#${w.id} · ${esc(w.amount_bdt)} (${esc(w.coins)} 🪙)</div>
              <div class="ma-item-sub">${esc(w.account_masked)} · ${formatDate(w.created_at)}${trx}${reason}</div>
            </div>
            <div class="ma-item-right">
              <span class="ma-badge ${esc(w.status)}">${esc(w.status)}</span>
              ${cancelBtn}
            </div>
          </div>`;
        })
        .join('');
    } catch (err) {
      listEl.innerHTML = `<div class="ma-muted">${esc(err.message)}</div>`;
    }
  }

  async function loadHistory() {
    const listEl = $('ma-history-list');
    const pagerEl = $('ma-history-pager');
    try {
      const endpoint =
        state.histTab === 'refs'
          ? `/referrals?page=${state.histPage}&limit=15`
          : `/transactions?page=${state.histPage}&limit=15`;
      const data = await api(endpoint);
      const rows = data.rows || [];
      if (rows.length === 0) {
        listEl.innerHTML = `<div class="ma-muted">${esc(t('no_history'))}</div>`;
        pagerEl.classList.add('hidden');
        return;
      }

      if (state.histTab === 'refs') {
        listEl.innerHTML = rows
          .map(
            (r) => `<div class="ma-item-row">
              <div class="ma-item-main">
                <div class="ma-item-title">${esc(r.display_name)}</div>
                <div class="ma-item-sub">${formatDate(r.completed_at || r.created_at)}</div>
              </div>
              <div class="ma-item-right">
                <span class="ma-badge ${esc(r.status)}">${esc(r.status)}</span>
                ${r.status === 'completed' ? `<span>+${esc(r.reward_coins)} 🪙</span>` : ''}
              </div>
            </div>`
          )
          .join('');
      } else {
        listEl.innerHTML = rows
          .map(
            (tx) => `<div class="ma-item-row">
              <div class="ma-item-main">
                <div class="ma-item-title">${esc(tx.type)}</div>
                <div class="ma-item-sub">${esc(tx.note || formatDate(tx.created_at))}</div>
              </div>
              <div class="ma-item-right">
                <span class="${tx.is_positive ? 'ma-pos' : 'ma-neg'}">${tx.is_positive ? '+' : '-'}${esc(tx.amount_coins)} 🪙</span>
                <span class="ma-muted">${formatDate(tx.created_at)}</span>
              </div>
            </div>`
          )
          .join('');
      }

      if (data.total_pages > 1) {
        pagerEl.classList.remove('hidden');
        $('ma-hist-page-info').textContent = `${data.page} / ${data.total_pages}`;
        $('ma-hist-prev').disabled = data.page <= 1;
        $('ma-hist-next').disabled = data.page >= data.total_pages;
      } else {
        pagerEl.classList.add('hidden');
      }
    } catch (err) {
      listEl.innerHTML = `<div class="ma-muted">${esc(err.message)}</div>`;
      pagerEl.classList.add('hidden');
    }
  }

  function switchTab(tab) {
    state.activeTab = tab;
    ['home', 'earn', 'wallet', 'history'].forEach((name) => {
      $(`tab-${name}`).classList.toggle('hidden', name !== tab);
    });
    document.querySelectorAll('.ma-nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    if (tg && tg.BackButton) {
      if (tab === 'home') tg.BackButton.hide();
      else tg.BackButton.show();
    }

    haptic('light');
    if (tab === 'earn') {
      loadTasks();
      loadLeaderboard();
    } else if (tab === 'wallet') {
      loadWithdrawals();
    } else if (tab === 'history') {
      loadHistory();
    }
  }

  async function refreshMe() {
    const me = await api('/me');
    state.me = me;
    if (!me.user.channel_verified) {
      const l = me.user.lang === 'bn' ? 'bn' : 'en';
      showGate(
        '📢',
        l === 'bn' ? 'চ্যানেল সাবস্ক্রিপশন প্রয়োজন' : 'Channel Subscription Required',
        l === 'bn'
          ? 'মিনি অ্যাপ ব্যবহার করতে আমাদের অফিসিয়াল টেলিগ্রাম চ্যানেলে যোগ দিন এবং যাচাই করুন।'
          : 'Please join our official Telegram channel first, then tap Recheck.',
        { showJoin: true, inviteUrl: me.settings.channel_invite_url || '' }
      );
      return false;
    }

    $('ma-gate-view').classList.add('hidden');
    $('ma-shell').classList.remove('hidden');
    renderMe();
    return true;
  }

  async function boot() {
    if (tg) {
      try {
        tg.ready();
        tg.expand();
        if (tg.BackButton) {
          tg.BackButton.onClick(() => {
            if (state.activeTab !== 'home') switchTab('home');
          });
        }
      } catch (_) {
        // ignore
      }
    }

    if (!state.initData) {
      showGate(
        '📱',
        'Open Inside Telegram',
        'This Mini App can only be accessed securely from inside Telegram via the bot menu.'
      );
      return;
    }

    try {
      await refreshMe();
    } catch (err) {
      showGate(
        err.data?.maintenance ? '🛠️' : '⚠️',
        err.data?.maintenance ? 'Maintenance Mode' : 'Access Unavailable',
        err.message
      );
    }
  }

  // Event wiring (strictly no inline handlers)
  $('ma-bottom-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.ma-nav-btn');
    if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
  });

  $('ma-recheck-btn').addEventListener('click', async () => {
    const btn = $('ma-recheck-btn');
    btn.disabled = true;
    try {
      const res = await api('/recheck-channel', { method: 'POST' });
      if (res.joined) {
        haptic('success');
        await refreshMe();
      } else {
        haptic('error');
        showToast('Channel membership not found yet.', 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('ma-lang-btn').addEventListener('click', async () => {
    const nextLang = lang() === 'bn' ? 'en' : 'bn';
    try {
      await api('/language', { method: 'POST', body: { lang: nextLang } });
      state.me.user.lang = nextLang;
      renderMe();
      if (state.activeTab === 'earn') {
        loadTasks();
        loadLeaderboard();
      } else if (state.activeTab === 'wallet') {
        loadWithdrawals();
      } else if (state.activeTab === 'history') {
        loadHistory();
      }
      haptic('light');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('ma-daily-btn').addEventListener('click', async () => {
    const btn = $('ma-daily-btn');
    btn.disabled = true;
    try {
      const res = await api('/daily-checkin', { method: 'POST' });
      state.me.wallet = res.wallet;
      state.me.daily = res.daily;
      renderMe();
      haptic('success');
      showToast(
        res.alreadyClaimed
          ? t('claimed_btn')
          : `+${res.bonus_coins_formatted} 🪙 (${res.streak}d streak!)`,
        'success'
      );
    } catch (err) {
      haptic('error');
      showToast(err.message, 'error');
      btn.disabled = false;
    }
  });

  $('ma-copy-ref-btn').addEventListener('click', async () => {
    const link = state.me?.user?.ref_link || '';
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      haptic('success');
      showToast(lang() === 'bn' ? 'লিংক কপি হয়েছে!' : 'Referral link copied!', 'success');
    } catch (_) {
      showToast(link, 'info');
    }
  });

  $('ma-share-ref-btn').addEventListener('click', () => {
    const link = state.me?.user?.ref_link || '';
    const caption = state.me?.user?.share_caption || link;
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(caption)}`;
    if (tg && typeof tg.openTelegramLink === 'function') {
      tg.openTelegramLink(shareUrl);
    } else {
      window.open(shareUrl, '_blank', 'noopener,noreferrer');
    }
  });

  $('ma-tasks-list').addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-open-url]');
    if (openBtn) {
      const url = openBtn.dataset.openUrl;
      if (url && /^https?:\/\//i.test(url)) {
        if (url.startsWith('https://t.me/') && tg && typeof tg.openTelegramLink === 'function') {
          tg.openTelegramLink(url);
        } else if (tg && typeof tg.openLink === 'function') {
          tg.openLink(url);
        } else {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      }
      return;
    }

    const claimBtn = e.target.closest('[data-claim-task]');
    if (claimBtn) {
      claimBtn.disabled = true;
      try {
        const res = await api(`/tasks/${claimBtn.dataset.claimTask}/claim`, { method: 'POST' });
        state.me.wallet = res.wallet;
        renderMe();
        await loadTasks();
        haptic('success');
        showToast(`+${res.reward_coins} 🪙`, 'success');
      } catch (err) {
        haptic('error');
        showToast(err.message, 'error');
        claimBtn.disabled = false;
      }
    }
  });

  document.querySelectorAll('[data-lb-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.lbPeriod = btn.dataset.lbPeriod === 'all' ? 'all' : 'month';
      document.querySelectorAll('[data-lb-period]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      loadLeaderboard();
    });
  });

  $('ma-method-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('.ma-method-btn');
    if (btn && btn.dataset.method) setSelectedMethod(btn.dataset.method);
  });

  $('ma-account-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = $('ma-account-number').value.trim();
    try {
      const res = await api('/payment-account', {
        method: 'POST',
        body: { method: state.selectedMethod, number: num },
      });
      state.me.user.has_payment_account = true;
      state.me.user.payment_method = res.payment_method;
      state.me.user.payment_account_masked = res.payment_account_masked;
      $('ma-account-number').value = '';
      renderMe();
      haptic('success');
      showToast(lang() === 'bn' ? 'অ্যাকাউন্ট সেভ হয়েছে!' : 'Payment account saved!', 'success');
    } catch (err) {
      haptic('error');
      showToast(err.message, 'error');
    }
  });

  $('ma-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset-amt]');
    if (btn) {
      $('ma-withdraw-amount').value = btn.dataset.presetAmt;
      haptic('light');
    }
  });

  $('ma-withdraw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const amountTaka = Number($('ma-withdraw-amount').value);
    const btn = $('ma-withdraw-submit');
    btn.disabled = true;
    try {
      const res = await api('/withdrawals', {
        method: 'POST',
        body: { amount_taka: amountTaka },
      });
      state.me.wallet = res.wallet;
      $('ma-withdraw-amount').value = '';
      renderMe();
      await loadWithdrawals();
      haptic('success');
      showToast(
        lang() === 'bn'
          ? `অনুরোধ #${res.withdrawal.id} জমা হয়েছে!`
          : `Withdrawal #${res.withdrawal.id} submitted!`,
        'success'
      );
    } catch (err) {
      haptic('error');
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('ma-withdrawals-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cancel-wd]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await api(`/withdrawals/${btn.dataset.cancelWd}/cancel`, { method: 'POST' });
      state.me.wallet = res.wallet;
      renderMe();
      await loadWithdrawals();
      haptic('success');
      showToast(lang() === 'bn' ? 'অনুরোধ বাতিল হয়েছে' : 'Request cancelled & refunded', 'success');
    } catch (err) {
      haptic('error');
      showToast(err.message, 'error');
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-hist-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.histTab = btn.dataset.histTab === 'refs' ? 'refs' : 'tx';
      state.histPage = 1;
      document.querySelectorAll('[data-hist-tab]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      loadHistory();
    });
  });

  $('ma-hist-prev').addEventListener('click', () => {
    if (state.histPage > 1) {
      state.histPage--;
      loadHistory();
    }
  });

  $('ma-hist-next').addEventListener('click', () => {
    state.histPage++;
    loadHistory();
  });

  boot();
})();
