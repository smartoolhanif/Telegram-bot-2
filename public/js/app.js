'use strict';

(function () {
  const COIN_SCALE = 10000;
  let csrfToken = '';
  let mustChangePassword = false;
  let hasUnsavedChanges = false;
  let statusPollTimer = null;
  let pending2faMode = false;
  let lastFocusedEl = null;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ── Theme Management ──────────────────────────────────────────────────────
  function getStoredTheme() {
    try {
      return localStorage.getItem('admin_theme');
    } catch (_) {
      return null;
    }
  }

  function storeTheme(theme) {
    try {
      localStorage.setItem('admin_theme', theme);
    } catch (_) {
      // ignore storage failure in private frames
    }
  }

  function getEffectiveTheme() {
    const stored = getStoredTheme();
    if (stored === 'dark' || stored === 'light') return stored;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }

  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  function toggleTheme() {
    const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
    storeTheme(next);
    applyTheme(next);
  }

  const initialStoredTheme = getStoredTheme();
  if (initialStoredTheme === 'dark' || initialStoredTheme === 'light') {
    applyTheme(initialStoredTheme);
  }

  // ── Escaping & Formatting ─────────────────────────────────────────────────
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCoins(units) {
    const coins = Number(units || 0) / COIN_SCALE;
    return Number(coins.toFixed(4)).toLocaleString('en-BD', { maximumFractionDigits: 4 });
  }

  function formatBdt(poisha) {
    const t = Number(poisha || 0) / 100;
    const isWhole = Math.abs(t - Math.round(t)) < 1e-9;
    return '৳' + t.toLocaleString('en-BD', {
      minimumFractionDigits: isWhole ? 0 : 2,
      maximumFractionDigits: 2,
    });
  }

  function unitsToBdt(units, coinsPerTaka) {
    const coins = Number(units || 0) / COIN_SCALE;
    const poisha = Math.floor((coins / Number(coinsPerTaka || 100)) * 100 + 1e-9);
    return formatBdt(poisha);
  }

  function formatPayMethod(method) {
    const m = String(method || '').toLowerCase();
    if (m === 'bkash') return 'bKash';
    if (m === 'nagad') return 'Nagad';
    if (m === 'rocket') return 'Rocket';
    return '';
  }

  function formatPayAccountHtml(row) {
    const method = String(row?.payment_method || '').toLowerCase();
    const methodLabel = formatPayMethod(method);
    const num = row?.payment_number || row?.upi_id || '';
    if (!num) return '—';
    let badgeCls = 'badge-muted';
    if (method === 'bkash') badgeCls = 'badge-bkash';
    else if (method === 'nagad') badgeCls = 'badge-nagad';
    else if (method === 'rocket') badgeCls = 'badge-rocket';
    const badge = methodLabel ? `<span class="badge ${badgeCls}">${esc(methodLabel)}</span> ` : '';
    return `${badge}<span class="mono">${esc(num)}</span>`;
  }

  function formatDate(ms) {
    if (!ms) return '—';
    return new Date(Number(ms)).toLocaleString('en-BD', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function toDatetimeLocalValue(ms) {
    const d = new Date(Number(ms || Date.now()));
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function statusBadge(status) {
    const s = String(status || '').toLowerCase();
    const known = [
      'paid', 'completed', 'active', 'approved', 'pending', 'rejected',
      'blocked', 'cancelled', 'sending', 'queued', 'failed',
      'pending_review', 'paused', 'flagged', 'refunded', 'paid_needs_attention',
      'left', 'reversed', 'joined', 'created',
    ];
    if (known.includes(s)) {
      return `<span class="badge badge-${esc(s)}">${esc(s.replace(/_/g, ' '))}</span>`;
    }
    return `<span class="badge badge-muted">${esc(status)}</span>`;
  }

  function userLabel(u) {
    const name = u.first_name || u.user_first_name || 'User';
    const uname = u.username || u.user_username;
    return uname ? `${esc(name)} <span class="text-muted">@${esc(uname)}</span>` : esc(name);
  }

  function emptyStateHtml(title, subtitle = '') {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="8" y1="15" x2="16" y2="15"></line><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line></svg>
        </div>
        <div class="empty-state-title">${esc(title)}</div>
        ${subtitle ? `<div class="text-muted">${esc(subtitle)}</div>` : ''}
      </div>`;
  }

  function skeletonDashboardHtml(title) {
    return `
      <div class="page-header"><h1 class="page-title">${esc(title)}</h1></div>
      <div class="skeleton-grid">
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
      </div>
      <div class="skeleton-block"></div>`;
  }

  function animateCounters(root) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    $$('[data-count]', root).forEach((el) => {
      const target = Number(el.dataset.count);
      if (!Number.isFinite(target) || target <= 0) return;
      const start = performance.now();
      const duration = 420;
      const step = (now) => {
        const p = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = Math.round(target * eased).toLocaleString('en-BD');
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  // Safe Telegram HTML preview renderer using DOM creation (never executes scripts)
  function renderTelegramPreview(container, rawHtml) {
    container.innerHTML = '';
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${String(rawHtml || '')}</div>`, 'text/html');
    const allowedTags = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'INS', 'S', 'STRIKE', 'DEL', 'CODE', 'PRE', 'A', 'BLOCKQUOTE']);

    function cloneSafe(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return document.createTextNode(node.textContent);
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return null;
      if (node.tagName === 'BR') return document.createElement('br');
      if (!allowedTags.has(node.tagName)) {
        const frag = document.createDocumentFragment();
        node.childNodes.forEach((child) => {
          const c = cloneSafe(child);
          if (c) frag.appendChild(c);
        });
        return frag;
      }
      const el = document.createElement(node.tagName.toLowerCase());
      if (node.tagName === 'A') {
        const href = node.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) {
          el.setAttribute('href', href);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
      }
      node.childNodes.forEach((child) => {
        const c = cloneSafe(child);
        if (c) el.appendChild(c);
      });
      return el;
    }

    const rootNode = doc.body.firstChild;
    if (rootNode) {
      rootNode.childNodes.forEach((child) => {
        const safe = cloneSafe(child);
        if (safe) container.appendChild(safe);
      });
    }
  }

  function toast(message, type = 'success') {
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  async function api(url, options = {}) {
    const opts = {
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
    };
    if (options.body !== undefined) {
      if (options.raw) {
        opts.body = options.body;
      } else {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(options.body);
      }
    }
    if (opts.method !== 'GET' && csrfToken) {
      opts.headers['X-CSRF-Token'] = csrfToken;
    }

    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/login-2fa') {
      showLogin();
      throw new Error('Session expired.');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  // ── Accessible Modal (focus trap + ESC) ───────────────────────────────────
  function openModal(title, htmlContent, onMount) {
    lastFocusedEl = document.activeElement;
    $('#modal-title').textContent = title;
    const body = $('#modal-body');
    body.innerHTML = htmlContent;
    const overlay = $('#modal-overlay');
    overlay.classList.remove('hidden');
    if (onMount) onMount(body);

    const focusables = $$(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      overlay
    );
    if (focusables.length > 0) {
      focusables[0].focus();
    } else {
      $('.modal-box', overlay).focus();
    }
  }

  function closeModal() {
    const overlay = $('#modal-overlay');
    if (overlay.classList.contains('hidden')) return;
    overlay.classList.add('hidden');
    $('#modal-body').innerHTML = '';
    if (lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
      lastFocusedEl.focus();
      lastFocusedEl = null;
    }
  }

  document.addEventListener('keydown', (e) => {
    const overlay = $('#modal-overlay');
    if (overlay.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
      return;
    }
    if (e.key === 'Tab') {
      const focusables = $$(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        overlay
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  function updateSidebarStatus(botStatus, openPaymentsCount) {
    const pill = $('#sidebar-bot-status');
    const dot = $('#mobile-bot-dot');
    const badge = $('#nav-payments-badge');

    pill.classList.remove('connected', 'error');
    dot.classList.remove('connected', 'error');

    if (botStatus?.status === 'connected') {
      pill.textContent = botStatus.bot_username
        ? `Connected · @${botStatus.bot_username}`
        : 'Connected';
      pill.classList.add('connected');
      dot.classList.add('connected');
    } else if (botStatus?.status === 'error') {
      pill.textContent = 'Not working';
      pill.classList.add('error');
      dot.classList.add('error');
    } else {
      pill.textContent = 'Not connected';
    }

    if (typeof openPaymentsCount === 'number') {
      if (openPaymentsCount > 0) {
        badge.textContent = String(openPaymentsCount);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
  }

  function setLoginStep(step) {
    pending2faMode = step === '2fa';
    $('#login-error').classList.add('hidden');
    if (pending2faMode) {
      $('#login-password-group').classList.add('hidden');
      $('#login-password').required = false;
      $('#login-totp-group').classList.remove('hidden');
      $('#login-totp').value = '';
      $('#login-submit-btn').textContent = 'Verify 2FA Code';
      $('#login-back-btn').classList.remove('hidden');
      $('#login-totp').focus();
    } else {
      $('#login-password-group').classList.remove('hidden');
      $('#login-password').required = true;
      $('#login-totp-group').classList.add('hidden');
      $('#login-totp').value = '';
      $('#login-submit-btn').textContent = 'Sign in';
      $('#login-back-btn').classList.add('hidden');
      $('#login-password').focus();
    }
  }

  function showLogin(startAt2fa = false) {
    if (statusPollTimer) clearInterval(statusPollTimer);
    $('#app-shell').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    $('#login-password').value = '';
    setLoginStep(startAt2fa ? '2fa' : 'password');
  }

  function showApp() {
    $('#login-view').classList.add('hidden');
    $('#app-shell').classList.remove('hidden');
    if (mustChangePassword) {
      $('#password-banner').classList.remove('hidden');
    } else {
      $('#password-banner').classList.add('hidden');
    }
    if (statusPollTimer) clearInterval(statusPollTimer);
    statusPollTimer = setInterval(async () => {
      try {
        const s = await api('/api/auth/status');
        if (s.authenticated) {
          mustChangePassword = s.mustChangePassword;
          updateSidebarStatus(s.botStatus, s.openPaymentsCount);
        }
      } catch (_) {
        // ignore
      }
    }, 30000);
    renderRoute();
  }

  // ── Helper: Bar Chart Builder ─────────────────────────────────────────────
  function buildDualChartHtml(items, { firstKey, firstLabel, firstClass, secondKey, secondLabel, secondClass, labelKey }) {
    const maxVal = Math.max(
      1,
      ...items.map((d) => Math.max(Number(d[firstKey] || 0), Number(d[secondKey] || 0)))
    );
    const halfVal = Math.round(maxVal / 2);

    const cols = items
      .map((d) => {
        const v1 = Number(d[firstKey] || 0);
        const v2 = Number(d[secondKey] || 0);
        const p1 = Math.round((v1 / maxVal) * 100);
        const p2 = Math.round((v2 / maxVal) * 100);
        const lbl = String(d[labelKey] || '');
        const shortLbl = lbl.length > 6 ? lbl.slice(-5) : lbl.split(' ')[0];
        return `
          <div class="chart-col" tabindex="0">
            <div class="chart-tooltip">${esc(lbl)}: ${v1} / ${v2}</div>
            <div class="chart-pair">
              <div class="${firstClass}" data-pct="${p1}"></div>
              <div class="${secondClass}" data-pct="${p2}"></div>
            </div>
            <div class="chart-label">${esc(shortLbl)}</div>
          </div>`;
      })
      .join('');

    return `
      <div class="chart-legend">
        <span><span class="legend-dot ${firstClass.replace('bar-', 'legend-')}"></span>${esc(firstLabel)}</span>
        <span><span class="legend-dot ${secondClass.replace('bar-', 'legend-')}"></span>${esc(secondLabel)}</span>
      </div>
      <div class="chart-wrap">
        <div class="chart-gridlines">
          <div class="chart-gridline"><span class="chart-gridline-label">${maxVal}</span></div>
          <div class="chart-gridline"><span class="chart-gridline-label">${halfVal}</span></div>
          <div class="chart-gridline"><span class="chart-gridline-label">0</span></div>
        </div>
        <div class="chart-bars">${cols}</div>
      </div>`;
  }

  function applyChartBarHeights(root) {
    $$('.bar-users, .bar-refs, .bar-coins', root).forEach((el) => {
      el.style.setProperty('--bar-h', `${el.dataset.pct || 0}%`);
    });
  }

  // ── Route: Dashboard ──────────────────────────────────────────────────────
  async function renderDashboard(root) {
    root.innerHTML = skeletonDashboardHtml('Dashboard');
    const data = await api('/api/dashboard');
    const s = data.stats;
    updateSidebarStatus(data.botStatus, s.pendingWithdrawals + s.approvedWithdrawals);

    let botAlert = '';
    if (data.botStatus.status !== 'connected') {
      botAlert = `
        <div class="alert-banner alert-danger">
          <span>Bot is ${data.botStatus.status === 'error' ? 'not working: ' + esc(data.botStatus.last_error || '') : 'not connected'}.</span>
          <a href="#/settings" class="btn btn-sm btn-secondary">Bot Settings</a>
        </div>`;
    }

    const channelAlerts = (data.channelWarnings || [])
      .map((w) => `
        <div class="alert-banner alert-danger">
          <span><strong>Channel Verification Failing:</strong> ${esc(w.error)}</span>
          <a href="#/settings" class="btn btn-sm btn-secondary">Fix Channel</a>
        </div>`)
      .join('');

    const starsAttentionAlert = data.paidNeedsAttentionCount > 0
      ? `
        <div class="alert-banner alert-warning">
          <span><strong>${data.paidNeedsAttentionCount}</strong> Stars payment order(s) could not auto-activate campaign and need admin review.</span>
          <a href="#/stars-orders" class="btn btn-sm btn-secondary">Review Stars Orders</a>
        </div>`
      : '';

    let promoBanner = '';
    if (data.activePromo) {
      promoBanner = `
        <div class="alert-banner alert-promo">
          <span><strong>Active Promo: ${esc(data.activePromo.name)}</strong> · ${esc(data.activePromo.multiplier)}x Referral Multiplier until ${formatDate(data.activePromo.ends_at)}</span>
          <a href="#/promos" class="btn btn-sm btn-secondary">Manage Promos</a>
        </div>`;
    }

    const ss = data.starsStats || {
      totalStarsEarned: 0,
      activeCampaigns: 0,
      pendingReviewCampaigns: 0,
      joinsDeliveredToday: 0,
      channelTaskCoinsPaidUnits: 0,
    };
    const estStarsBdt = Number(ss.totalStarsEarned || 0) * Number(data.starsToTakaEstimate || 1.8);

    const chartHtml = buildDualChartHtml(data.chart, {
      firstKey: 'new_users',
      firstLabel: 'New users',
      firstClass: 'bar-users',
      secondKey: 'referrals',
      secondLabel: 'Successful referrals',
      secondClass: 'bar-refs',
      labelKey: 'label',
    });

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Dashboard</h1>
        <div class="btn-row">
          <a href="#/campaigns" class="btn btn-secondary">Campaigns</a>
          <a href="#/broadcast" class="btn btn-secondary">Broadcast</a>
          <a href="#/reports" class="btn btn-secondary">Reports</a>
        </div>
      </div>
      ${botAlert}
      ${channelAlerts}
      ${starsAttentionAlert}
      ${promoBanner}
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Registered Users</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle></svg></span>
          </div>
          <div class="stat-value" data-count="${s.totalUsers}">${s.totalUsers.toLocaleString('en-BD')}</div>
          <div class="stat-sub">${s.verifiedUsers} verified · ${s.newToday} new today</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Active Users (7d)</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg></span>
          </div>
          <div class="stat-value" data-count="${s.active7d}">${s.active7d.toLocaleString('en-BD')}</div>
          <div class="stat-sub">${s.blockedUsers} blocked</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Confirmed Referrals</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle></svg></span>
          </div>
          <div class="stat-value" data-count="${s.successfulReferrals}">${s.successfulReferrals.toLocaleString('en-BD')}</div>
          <div class="stat-sub">${s.pendingReferrals} pending · ${data.referralRejections24h || 0} rejected (24h)</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Coins Distributed 🪙</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v10M9 10h6"></path></svg></span>
          </div>
          <div class="stat-value text-yellow">${formatCoins(s.totalDistributedUnits)}</div>
          <div class="stat-sub">${formatCoins(s.rewardDistributedUnits)} rewards · ${formatCoins(s.commissionDistributedUnits)} comm.</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Withdrawal Requests</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line></svg></span>
          </div>
          <div class="stat-value" data-count="${s.totalWithdrawals}">${s.totalWithdrawals.toLocaleString('en-BD')}</div>
          <div class="stat-sub">${s.approvedWithdrawals} approved, awaiting payout</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Pending Payments</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg></span>
          </div>
          <div class="stat-value text-yellow" data-count="${s.pendingWithdrawals}">${s.pendingWithdrawals.toLocaleString('en-BD')}</div>
          <div class="stat-sub">${formatBdt(s.openWithdrawalsPaise)} open total</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Paid Withdrawals</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg></span>
          </div>
          <div class="stat-value text-green">${formatBdt(s.paidWithdrawalsPaise)}</div>
          <div class="stat-sub">${s.paidWithdrawalsCount} completed payouts</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Outstanding Liability</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg></span>
          </div>
          <div class="stat-value">${formatBdt(s.liabilityPaise)}</div>
          <div class="stat-sub">open requests + user wallets</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Stars Earned ⭐</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg></span>
          </div>
          <div class="stat-value text-accent" data-count="${ss.totalStarsEarned}">${Number(ss.totalStarsEarned || 0).toLocaleString('en-BD')}</div>
          <div class="stat-sub">~${formatBdt(Math.round(estStarsBdt * 100))} est.</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Promoted Campaigns</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"></path></svg></span>
          </div>
          <div class="stat-value" data-count="${ss.activeCampaigns}">${Number(ss.activeCampaigns || 0).toLocaleString('en-BD')}</div>
          <div class="stat-sub">${ss.pendingReviewCampaigns || 0} pending review · ${ss.joinsDeliveredToday || 0} joins today</div>
        </div>
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-label">Channel Task Coins 🪙</span>
            <span class="stat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 11 12 14 22 4"></polyline></svg></span>
          </div>
          <div class="stat-value text-yellow">${formatCoins(ss.channelTaskCoinsPaidUnits)}</div>
          <div class="stat-sub">net coins paid (after clawbacks)</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Last 14 days activity</div>
        ${chartHtml}
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-title">Awaiting action <a href="#/payments" class="btn btn-sm btn-secondary">View all</a></div>
          <div class="table-wrap">
            ${data.awaitingPayments.length === 0 ? emptyStateHtml('All caught up', 'No pending or approved withdrawals awaiting action.') : `
              <table>
                <thead><tr><th>#</th><th>User</th><th>Amount</th><th>Status</th></tr></thead>
                <tbody>
                  ${data.awaitingPayments.map((w) => `
                    <tr class="clickable" data-goto="#/payments">
                      <td>#${w.id}</td>
                      <td>${userLabel(w)}</td>
                      <td><strong>${formatBdt(w.amount_paise)}</strong></td>
                      <td>${statusBadge(w.status)}</td>
                    </tr>`).join('')}
                </tbody>
              </table>`}
          </div>
        </div>
        <div class="card">
          <div class="card-title">Newest users <a href="#/users" class="btn btn-sm btn-secondary">View all</a></div>
          <div class="table-wrap">
            ${data.newestUsers.length === 0 ? emptyStateHtml('No users yet', 'Users will appear here once they start the bot.') : `
              <table>
                <thead><tr><th>User</th><th>Balance</th><th>Status</th></tr></thead>
                <tbody>
                  ${data.newestUsers.map((u) => `
                    <tr class="clickable" data-goto="#/users/${u.id}">
                      <td>${userLabel(u)}</td>
                      <td class="text-yellow">${formatCoins(u.balance_units)} 🪙</td>
                      <td>${u.is_blocked ? statusBadge('blocked') : (u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">unverified</span>')}</td>
                    </tr>`).join('')}
                </tbody>
              </table>`}
          </div>
        </div>
      </div>
    `;

    applyChartBarHeights(root);
    animateCounters(root);
    $$('tr[data-goto]', root).forEach((tr) => {
      tr.addEventListener('click', () => {
        location.hash = tr.dataset.goto;
      });
    });
  }

  // ── Modal: Edit Coins ─────────────────────────────────────────────────────
  function openEditCoinsModal(userId, currentBalanceUnits, onDone) {
    openModal(
      `Edit coins · User ${userId}`,
      `
      <div class="form-group">
        <label>Current balance</label>
        <div class="text-yellow mono">${formatCoins(currentBalanceUnits)} 🪙</div>
      </div>
      <div class="form-group">
        <label for="ec-action">Action</label>
        <select id="ec-action">
          <option value="add">Add coins</option>
          <option value="deduct">Deduct coins</option>
          <option value="set">Set balance to</option>
        </select>
      </div>
      <div class="form-group">
        <label for="ec-coins">Coins</label>
        <input id="ec-coins" type="number" step="0.0001" min="0" required>
      </div>
      <div class="form-group">
        <label for="ec-reason">Reason</label>
        <input id="ec-reason" type="text" required>
      </div>
      <div id="ec-err" class="form-error hidden"></div>
      <div class="btn-row">
        <button id="ec-submit" type="button" class="btn btn-primary">Save</button>
        <button id="ec-cancel" type="button" class="btn btn-secondary">Cancel</button>
      </div>
      `,
      (box) => {
        $('#ec-cancel', box).addEventListener('click', closeModal);
        $('#ec-submit', box).addEventListener('click', async () => {
          const errEl = $('#ec-err', box);
          errEl.classList.add('hidden');
          try {
            await api(`/api/users/${userId}/coins`, {
              method: 'POST',
              body: {
                action: $('#ec-action', box).value,
                coins: $('#ec-coins', box).value,
                reason: $('#ec-reason', box).value,
              },
            });
            closeModal();
            toast('Balance updated');
            onDone();
          } catch (err) {
            errEl.textContent = err.message;
            errEl.classList.remove('hidden');
          }
        });
      }
    );
  }

  // ── Route: Users List ─────────────────────────────────────────────────────
  async function renderUsers(root) {
    let search = '';
    let filter = 'all';
    let tag = '';
    let page = 1;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Users</h1>
        <div class="btn-row">
          <a href="/api/export/users" class="btn btn-secondary">Export Users CSV</a>
          <a href="/api/export/transactions" class="btn btn-secondary">Export Ledger CSV</a>
        </div>
      </div>
      <div class="toolbar">
        <input id="u-search" type="text" placeholder="Search ID, username, name, code, number">
        <input id="u-tag" type="text" placeholder="Filter by tag (e.g. vip)">
        <select id="u-filter">
          <option value="all">All</option>
          <option value="active7d">Active (7 days)</option>
          <option value="verified">Channel joined</option>
          <option value="unverified">Not verified</option>
          <option value="blocked">Blocked</option>
          <option value="flagged">Flagged (debt/clawback)</option>
        </select>
        <button id="u-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>User</th><th>Telegram ID</th><th>Balance</th><th>Referrals</th>
                <th>Tags</th><th>Status</th><th>Registered</th><th></th>
              </tr>
            </thead>
            <tbody id="u-tbody"></tbody>
          </table>
        </div>
        <div id="u-pager" class="pagination"></div>
      </div>
    `;

    async function load() {
      const data = await api(
        `/api/users?search=${encodeURIComponent(search)}&filter=${encodeURIComponent(filter)}&tag=${encodeURIComponent(tag)}&page=${page}`
      );
      const tbody = $('#u-tbody', root);
      tbody.innerHTML =
        data.rows.length === 0
          ? `<tr><td colspan="8">${emptyStateHtml('No matching users', 'Try clearing your search or tag filters.')}</td></tr>`
          : data.rows
              .map((u) => {
                const tagsHtml = u.tags
                  ? u.tags
                      .split(',')
                      .filter(Boolean)
                      .map((t) => `<span class="tag-chip">${esc(t)}</span>`)
                      .join('')
                  : '<span class="text-muted">—</span>';
                return `
                  <tr class="clickable" data-uid="${u.id}">
                    <td>${userLabel(u)}</td>
                    <td class="mono">${u.id}</td>
                    <td class="text-yellow">${formatCoins(u.balance_units)} 🪙</td>
                    <td>${u.referral_count}</td>
                    <td>${tagsHtml}</td>
                    <td>${u.is_blocked ? statusBadge('blocked') : (u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">not verified</span>')} ${u.is_flagged ? statusBadge('flagged') : ''}</td>
                    <td>${formatDate(u.created_at)}</td>
                    <td><button class="btn btn-sm btn-secondary edit-coins-btn" data-uid="${u.id}" data-bal="${u.balance_units}" type="button">Edit coins</button></td>
                  </tr>`;
              })
              .join('');

      $$('tr[data-uid]', tbody).forEach((tr) => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('.edit-coins-btn')) return;
          location.hash = `#/users/${tr.dataset.uid}`;
        });
      });

      $$('.edit-coins-btn', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openEditCoinsModal(Number(btn.dataset.uid), Number(btn.dataset.bal), load);
        });
      });

      $('#u-pager', root).innerHTML = `
        <span>Page ${data.page} of ${data.totalPages} (${data.total} total)</span>
        <div class="btn-row">
          <button id="u-prev" class="btn btn-sm btn-secondary" ${data.page <= 1 ? 'disabled' : ''}>Prev</button>
          <button id="u-next" class="btn btn-sm btn-secondary" ${data.page >= data.totalPages ? 'disabled' : ''}>Next</button>
        </div>`;
      $('#u-prev', root).addEventListener('click', () => { page--; load(); });
      $('#u-next', root).addEventListener('click', () => { page++; load(); });
    }

    const triggerSearch = () => {
      search = $('#u-search', root).value.trim();
      tag = $('#u-tag', root).value.trim();
      filter = $('#u-filter', root).value;
      page = 1;
      load();
    };

    $('#u-go', root).addEventListener('click', triggerSearch);
    $('#u-search', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') triggerSearch(); });
    $('#u-tag', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') triggerSearch(); });
    $('#u-filter', root).addEventListener('change', triggerSearch);

    await load();
  }

  // ── Route: User Profile ────────────────────────────────────────────────────
  async function renderUserProfile(root, userId) {
    let txPage = 1;
    async function load() {
      const data = await api(`/api/users/${userId}?txPage=${txPage}`);
      const u = data.user;
      const w = data.wallet;
      const lc = data.ledgerCheck;
      const rs = data.refStats;

      const botRefLink = data.botUsername ? `https://t.me/${data.botUsername}?start=r${u.ref_code}` : `r${u.ref_code}`;

      root.innerHTML = `
        <div class="page-header">
          <h1 class="page-title">${esc(u.first_name || 'User')} ${u.username ? '(@' + esc(u.username) + ')' : ''}</h1>
          <div class="btn-row">
            <a href="#/referrals?tree=${u.id}" class="btn btn-secondary">Referral tree</a>
            <button id="up-edit-coins" class="btn btn-secondary" type="button">Edit coins</button>
            <button id="up-block" class="btn ${u.is_blocked ? 'btn-success' : 'btn-danger'}" type="button">${u.is_blocked ? 'Unblock' : 'Block user'}</button>
          </div>
        </div>

        ${u.is_flagged ? `<div class="alert-banner alert-danger"><span><strong>Flagged Account:</strong> ${esc(u.flag_reason || 'Retention clawback shortfall / debt')}</span></div>` : ''}

        <div class="grid-3">
          <div class="card">
            <div class="card-title">Profile</div>
            <div class="kv-list">
              <div class="kv-label">Telegram ID</div><div class="mono">${u.id}</div>
              <div class="kv-label">Username</div><div>${u.username ? '@' + esc(u.username) : '—'}</div>
              <div class="kv-label">Language</div><div>${u.lang === 'bn' ? 'বাংলা (bn)' : 'English (en)'}</div>
              <div class="kv-label">Streak / Rank</div><div>${u.current_streak || 0}d 🔥 · ${esc(u.highest_rank_key || 'starter')}</div>
              <div class="kv-label">Registered</div><div>${formatDate(u.created_at)}</div>
              <div class="kv-label">Last active</div><div>${formatDate(u.last_active_at)}</div>
              <div class="kv-label">Channel</div><div>${u.is_verified ? statusBadge('active') : '<span class="badge badge-muted">not joined</span>'}</div>
              <div class="kv-label">Status</div><div>${u.is_blocked ? statusBadge('blocked') : statusBadge('active')} ${u.is_flagged ? statusBadge('flagged') : ''}</div>
              <div class="kv-label">Referral source</div><div>${u.referred_by ? `<a href="#/users/${u.referred_by}">${u.referrer_username ? '@' + esc(u.referrer_username) : u.referred_by}</a>` : 'Organic'}</div>
              <div class="kv-label">Referral code</div><div class="mono">${esc(u.ref_code)}</div>
              <div class="kv-label">Referral link</div><div><div class="ref-link-row"><div class="qr-link-box mono">${esc(botRefLink)}</div><button id="up-copy-ref" class="btn btn-sm btn-secondary" type="button">Copy</button></div></div>
              <div class="kv-label">Payment Account</div><div>${formatPayAccountHtml(u)}</div>
            </div>
          </div>

          <div class="card">
            <div class="card-title">Wallet</div>
            <div class="kv-list">
              <div class="kv-label">Available</div><div class="text-yellow">${formatCoins(w.balance_units)} 🪙 (${unitsToBdt(w.balance_units, data.coinsPerRupee)})</div>
              <div class="kv-label">Pending</div><div>${formatCoins(w.reserved_units)} 🪙</div>
              <div class="kv-label">Total earned</div><div>${formatCoins(w.total_earned_units)} 🪙</div>
              <div class="kv-label">Commission</div><div>${formatCoins(w.total_commission_units)} 🪙</div>
              <div class="kv-label">Withdrawn</div><div>${formatCoins(w.total_withdrawn_units)} 🪙</div>
              ${w.debt_units > 0 ? `<div class="kv-label">Clawback Debt</div><div class="text-red">${formatCoins(w.debt_units)} 🪙</div>` : ''}
              <div class="kv-label">Ledger check</div><div>${lc.consistent ? '<span class="badge badge-green">OK</span>' : '<span class="badge badge-red">Mismatch</span>'}</div>
            </div>
          </div>

          <div class="card">
            <div class="card-title">Referrals</div>
            <div class="kv-list">
              <div class="kv-label">Direct</div><div>${rs.direct}</div>
              <div class="kv-label">Confirmed</div><div class="text-green">${rs.successful}</div>
              <div class="kv-label">Pending</div><div class="text-yellow">${rs.pending}</div>
              <div class="kv-label">Rejected</div><div class="text-red">${rs.rejected}</div>
              <div class="kv-label">Reward coins</div><div>${formatCoins(rs.reward_units)} 🪙</div>
              <div class="kv-label">Commission</div><div>${formatCoins(w.total_commission_units)} 🪙</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">Admin Notes &amp; Tags</div>
          <form id="up-meta-form">
            <div class="form-grid-2">
              <div class="form-group">
                <label for="up-tags">Tags (comma-separated, e.g. vip, trusted, flagged)</label>
                <input id="up-tags" type="text" value="${esc(u.tags || '')}" placeholder="vip, promoter">
              </div>
              <div class="form-group">
                <label for="up-note">Internal Admin Note</label>
                <input id="up-note" type="text" value="${esc(u.admin_note || '')}" placeholder="Private note visible only to admins">
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">Save Notes &amp; Tags</button>
          </form>
        </div>

        <div class="card">
          <div class="card-title">Transaction history</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Balance after</th><th>Note</th></tr></thead>
              <tbody>
                ${data.transactions.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No transactions</td></tr>` : data.transactions.rows.map((t) => `
                  <tr>
                    <td>${formatDate(t.created_at)}</td>
                    <td class="mono">${esc(t.type)}</td>
                    <td class="${t.amount_units >= 0 ? 'text-green' : 'text-red'}">${t.amount_units >= 0 ? '+' : ''}${formatCoins(t.amount_units)} 🪙</td>
                    <td>${formatCoins(t.balance_after_units)} 🪙</td>
                    <td>${esc(t.note || '—')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          <div class="pagination">
            <span>${data.transactions.total} transactions</span>
            <div class="btn-row">
              <button id="tx-prev" class="btn btn-sm btn-secondary" ${txPage <= 1 ? 'disabled' : ''}>Prev</button>
              <button id="tx-next" class="btn btn-sm btn-secondary" ${txPage * 20 >= data.transactions.total ? 'disabled' : ''}>Next</button>
            </div>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title">Referral history</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Referred user</th><th>Status</th><th>Reward</th><th>Date</th></tr></thead>
                <tbody>
                  ${data.referrals.length === 0 ? `<tr><td colspan="4" class="text-muted">None</td></tr>` : data.referrals.map((r) => `
                    <tr class="clickable" data-goto="#/users/${r.referred_id}">
                      <td>${esc(r.referred_first_name || '')} ${r.referred_username ? '@' + esc(r.referred_username) : r.referred_id}</td>
                      <td>${statusBadge(r.status)}</td>
                      <td>${formatCoins(r.reward_units)} 🪙</td>
                      <td>${formatDate(r.created_at)}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
          <div class="card">
            <div class="card-title">Withdrawals</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>#</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
                <tbody>
                  ${data.withdrawals.length === 0 ? `<tr><td colspan="4" class="text-muted">None</td></tr>` : data.withdrawals.map((wd) => `
                    <tr>
                      <td>#${wd.id}</td>
                      <td>${formatBdt(wd.amount_paise)}</td>
                      <td>${statusBadge(wd.status)}</td>
                      <td>${formatDate(wd.created_at)}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;

      $('#up-meta-form', root).addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api(`/api/users/${u.id}/meta`, {
            method: 'POST',
            body: {
              tags: $('#up-tags', root).value,
              admin_note: $('#up-note', root).value,
            },
          });
          toast('Notes & tags saved');
          load();
        } catch (err) {
          toast(err.message, 'error');
        }
      });

      $('#up-edit-coins', root).addEventListener('click', () => {
        openEditCoinsModal(u.id, w.balance_units, load);
      });

      const copyRefBtn = $('#up-copy-ref', root);
      if (copyRefBtn) {
        copyRefBtn.addEventListener('click', () => {
          navigator.clipboard?.writeText(botRefLink);
          toast('Referral link copied');
        });
      }

      $('#up-block', root).addEventListener('click', () => {
        if (u.is_blocked) {
          api(`/api/users/${u.id}/block`, { method: 'POST', body: { blocked: false } })
            .then(() => { toast('User unblocked'); load(); })
            .catch((e) => toast(e.message, 'error'));
        } else {
          openModal(
            `Block user ${u.id}`,
            `
            <div class="form-group">
              <label for="blk-reason">Reason (optional)</label>
              <input id="blk-reason" type="text">
            </div>
            <div class="btn-row">
              <button id="blk-ok" class="btn btn-danger" type="button">Block user</button>
              <button id="blk-cancel" class="btn btn-secondary" type="button">Cancel</button>
            </div>
            `,
            (box) => {
              $('#blk-cancel', box).addEventListener('click', closeModal);
              $('#blk-ok', box).addEventListener('click', async () => {
                await api(`/api/users/${u.id}/block`, {
                  method: 'POST',
                  body: { blocked: true, reason: $('#blk-reason', box).value },
                });
                closeModal();
                toast('User blocked');
                load();
              });
            }
          );
        }
      });

      $('#tx-prev', root).addEventListener('click', () => { txPage--; load(); });
      $('#tx-next', root).addEventListener('click', () => { txPage++; load(); });
      $$('tr[data-goto]', root).forEach((tr) => {
        tr.addEventListener('click', () => { location.hash = tr.dataset.goto; });
      });
    }
    await load();
  }

  // ── Route: Referrals ───────────────────────────────────────────────────────
  async function renderReferrals(root) {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    let activeTab = params.get('tree') ? 'tree' : (params.get('tab') || 'overview');
    let treeUserId = params.get('tree') || '';

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Referrals</h1>
        <a href="/api/export/referrals" class="btn btn-secondary">Export Referrals CSV</a>
      </div>
      <div class="tabs" id="ref-tabs">
        <button class="tab-btn" data-tab="overview">Overview &amp; Official Link</button>
        <button class="tab-btn" data-tab="relationships">Relationships</button>
        <button class="tab-btn" data-tab="diagnostics">Diagnostics &amp; Logs</button>
        <button class="tab-btn" data-tab="tree">Referral Tree</button>
        <button class="tab-btn" data-tab="rewards">Direct Rewards</button>
        <button class="tab-btn" data-tab="commission">Commission History</button>
        <button class="tab-btn" data-tab="suspicious">Suspicious Activity</button>
      </div>
      <div id="ref-body"></div>
    `;

    function setTab(tab) {
      activeTab = tab;
      $$('.tab-btn', root).forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
      loadTab();
    }

    async function loadTab() {
      const body = $('#ref-body', root);
      if (activeTab === 'overview') {
        const d = await api('/api/referrals/overview');
        const t = d.totals;
        const off = d.officialReferrer || {};
        body.innerHTML = `
          <div class="stats-grid">
            <div class="stat-card"><div class="stat-label">Total Referrals</div><div class="stat-value">${t.total}</div><div class="stat-sub">${t.completed} confirmed · ${t.pending} pending · ${t.rejected} rejected</div></div>
            <div class="stat-card"><div class="stat-label">Direct Rewards Paid</div><div class="stat-value text-yellow">${formatCoins(t.reward_units)} 🪙</div><div class="stat-sub">${d.rates.referral_reward} 🪙 per referral</div></div>
            <div class="stat-card"><div class="stat-label">Commission Paid</div><div class="stat-value text-yellow">${formatCoins(t.commission_units)} 🪙</div><div class="stat-sub">${d.rates.commission_percent}% lifetime</div></div>
          </div>

          <div class="card">
            <div class="card-title">Official Admin Referral Link <span class="badge badge-green">Real User Row #${esc(off.user_id || 1)}</span></div>
            <div class="form-hint">Backed by real Telegram user row #${esc(off.user_id)} (${esc(off.first_name || 'Official Admin')}, code <span class="mono">${esc(off.ref_code || '')}</span>). New users opening this link are tracked and verified normally.</div>
            <div class="form-grid-2">
              <div class="form-group">
                <label>Bot Referral Link</label>
                <div class="ref-link-row">
                  <div class="qr-link-box mono">${esc(off.bot_link || 'Connect bot token first to generate t.me link (payload: ' + (off.payload || '') + ')')}</div>
                  ${off.bot_link ? `<button id="off-copy-bot" class="btn btn-sm btn-secondary" type="button">Copy Link</button>` : ''}
                </div>
              </div>
              <div class="form-group">
                <label>Mini App Deep Link</label>
                <div class="ref-link-row">
                  <div class="qr-link-box mono">${esc(off.miniapp_link || 'Configure Mini App URL in Bot Settings')}</div>
                  ${off.miniapp_link ? `<button id="off-copy-app" class="btn btn-sm btn-secondary" type="button">Copy Link</button>` : ''}
                </div>
              </div>
            </div>
            <div class="toolbar">
              <input id="off-uid" type="text" value="${esc(off.user_id || '')}" placeholder="Official Referrer Telegram ID">
              <button id="off-save" class="btn btn-secondary" type="button">Update Official Referrer ID</button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">Top 10 Referrers</div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>User</th><th>Confirmed</th><th>Pending</th><th>Total</th><th>Rewards</th><th>Commission</th></tr></thead>
                <tbody>
                  ${d.topReferrers.length === 0 ? `<tr><td colspan="6" class="text-muted">None</td></tr>` : d.topReferrers.map((u) => `
                    <tr class="clickable" data-goto="#/users/${u.id}">
                      <td>${userLabel(u)}</td>
                      <td class="text-green">${u.successful_refs}</td>
                      <td class="text-yellow">${u.pending_refs || 0}</td>
                      <td>${u.total_refs}</td>
                      <td class="text-yellow">${formatCoins(u.reward_units)} 🪙</td>
                      <td class="text-yellow">${formatCoins(u.commission_units)} 🪙</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>`;

        if ($('#off-copy-bot', body)) {
          $('#off-copy-bot', body).addEventListener('click', () => {
            navigator.clipboard?.writeText(off.bot_link);
            toast('Official bot referral link copied');
          });
        }
        if ($('#off-copy-app', body)) {
          $('#off-copy-app', body).addEventListener('click', () => {
            navigator.clipboard?.writeText(off.miniapp_link);
            toast('Official Mini App referral link copied');
          });
        }
        $('#off-save', body).addEventListener('click', async () => {
          try {
            await api('/api/referrals/official-link', {
              method: 'POST',
              body: { user_id: $('#off-uid', body).value.trim() },
            });
            toast('Official referral link updated');
            loadTab();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
        $$('tr[data-goto]', body).forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.goto; }));
      } else if (activeTab === 'relationships') {
        let status = 'all', search = '', page = 1;
        body.innerHTML = `
          <div class="toolbar">
            <input id="rr-search" type="text" placeholder="Search ID or username">
            <select id="rr-status"><option value="all">All</option><option value="completed">Confirmed</option><option value="pending">Pending</option><option value="rejected">Rejected</option></select>
            <button id="rr-go" class="btn btn-secondary" type="button">Filter</button>
          </div>
          <div class="card"><div class="table-wrap"><table>
            <thead><tr><th>Referrer</th><th>Referred User</th><th>Status</th><th>Reason</th><th>Reward</th><th>Commission</th><th>Upline</th><th>Date</th></tr></thead>
            <tbody id="rr-tbody"></tbody>
          </table></div><div id="rr-pager" class="pagination"></div></div>`;
        const loadRel = async () => {
          const d = await api(`/api/referrals/relationships?status=${status}&search=${encodeURIComponent(search)}&page=${page}`);
          $('#rr-tbody', body).innerHTML = d.rows.length === 0 ? `<tr><td colspan="8" class="text-muted">None</td></tr>` : d.rows.map((r) => `
            <tr>
              <td><a href="#/users/${r.referrer_id}">${esc(r.referrer_first_name || '')} ${r.referrer_username ? '@' + esc(r.referrer_username) : r.referrer_id}</a></td>
              <td><a href="#/users/${r.referred_id}">${esc(r.referred_first_name || '')} ${r.referred_username ? '@' + esc(r.referred_username) : r.referred_id}</a></td>
              <td>${statusBadge(r.status)}</td>
              <td class="mono text-muted">${esc(r.rejection_reason || '—')}</td>
              <td class="text-yellow">${formatCoins(r.reward_units)} 🪙</td>
              <td class="text-yellow">${formatCoins(r.commission_units)} 🪙</td>
              <td>${r.upline_id ? `<a href="#/users/${r.upline_id}">${r.upline_username ? '@' + esc(r.upline_username) : r.upline_id}</a>` : '—'}</td>
              <td>${formatDate(r.created_at)}</td>
            </tr>`).join('');
          $('#rr-pager', body).innerHTML = `<span>Page ${d.page} of ${d.totalPages}</span><div class="btn-row"><button id="rr-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="rr-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
          $('#rr-p', body).addEventListener('click', () => { page--; loadRel(); });
          $('#rr-n', body).addEventListener('click', () => { page++; loadRel(); });
        };
        $('#rr-go', body).addEventListener('click', () => { status = $('#rr-status', body).value; search = $('#rr-search', body).value.trim(); page = 1; loadRel(); });
        await loadRel();
      } else if (activeTab === 'diagnostics') {
        let reason = '';
        let event = '';
        body.innerHTML = `
          <div class="toolbar">
            <select id="rd-event">
              <option value="">All events</option>
              <option value="start_received">start_received</option>
              <option value="referral_created_pending">referral_created_pending</option>
              <option value="referral_completed">referral_completed</option>
              <option value="referral_rejected">referral_rejected</option>
            </select>
            <select id="rd-reason">
              <option value="">All reasons</option>
              <option value="existing_user">existing_user</option>
              <option value="self_referral">self_referral</option>
              <option value="payload_invalid">payload_invalid</option>
              <option value="referrer_not_found">referrer_not_found</option>
              <option value="referrer_blocked">referrer_blocked</option>
              <option value="referrer_not_verified">referrer_not_verified</option>
              <option value="cycle_detected">cycle_detected</option>
            </select>
            <button id="rd-go" class="btn btn-secondary" type="button">Filter</button>
          </div>
          <div id="rd-summary" class="btn-row form-group"></div>
          <div class="card"><div class="table-wrap"><table>
            <thead><tr><th>Time</th><th>Event</th><th>Reason</th><th>User</th><th>Referrer</th><th>Code / Payload</th><th>Source</th></tr></thead>
            <tbody id="rd-tbody"></tbody>
          </table></div></div>`;
        const loadDiag = async () => {
          const d = await api(`/api/referrals/diagnostics?reason=${encodeURIComponent(reason)}&event=${encodeURIComponent(event)}&limit=100`);
          $('#rd-summary', body).innerHTML = (d.summary || []).map((s) => `<span class="badge badge-yellow">${esc(s.reason)}: ${s.cnt}</span>`).join('');
          $('#rd-tbody', body).innerHTML = d.rows.length === 0 ? `<tr><td colspan="7">${emptyStateHtml('No diagnostic logs yet', 'Referral attempts and rejections appear here.')}</td></tr>` : d.rows.map((l) => `
            <tr>
              <td>${formatDate(l.created_at)}</td>
              <td class="mono">${esc(l.event)}</td>
              <td class="mono ${l.reason ? 'text-red' : 'text-muted'}">${esc(l.reason || '—')}</td>
              <td>${l.user_id ? `<a href="#/users/${l.user_id}">${l.user_username ? '@' + esc(l.user_username) : l.user_id}</a>` : '—'}</td>
              <td>${l.referrer_id ? `<a href="#/users/${l.referrer_id}">${l.referrer_username ? '@' + esc(l.referrer_username) : l.referrer_id}</a>` : '—'}</td>
              <td class="mono">${esc(l.ref_code || '')} ${l.payload ? '(' + esc(l.payload) + ')' : ''}</td>
              <td><span class="badge badge-muted">${esc(l.source || 'bot')}</span></td>
            </tr>`).join('');
        };
        $('#rd-go', body).addEventListener('click', () => {
          event = $('#rd-event', body).value;
          reason = $('#rd-reason', body).value;
          loadDiag();
        });
        await loadDiag();
      } else if (activeTab === 'tree') {
        body.innerHTML = `
          <div class="toolbar">
            <input id="rt-id" type="text" placeholder="Telegram ID" value="${esc(treeUserId)}">
            <button id="rt-go" class="btn btn-primary" type="button">Load tree</button>
          </div>
          <div id="rt-out"></div>`;
        const renderNodes = (nodes) => {
          if (!nodes || nodes.length === 0) return '';
          return `<ul class="tree-list">${nodes.map((n) => `
            <li class="tree-node">
              <a href="#/users/${n.id}">${esc(n.first_name || '')} ${n.username ? '@' + esc(n.username) : n.id}</a>
              ${statusBadge(n.status)}
              ${renderNodes(n.children)}
            </li>`).join('')}</ul>`;
        };
        const loadTree = async (uid) => {
          if (!uid) return;
          try {
            const d = await api(`/api/referrals/tree/${uid}`);
            $('#rt-out', body).innerHTML = `
              <div class="grid-2">
                <div class="card">
                  <div class="card-title">Upline chain</div>
                  ${d.upline.length === 0 ? '<div class="text-muted">None (organic)</div>' : d.upline.map((u) => `<div>→ <a href="#/users/${u.id}">${esc(u.first_name || '')} ${u.username ? '@' + esc(u.username) : u.id}</a></div>`).join('')}
                </div>
                <div class="card">
                  <div class="card-title">Downline (up to 3 levels)</div>
                  ${d.downline.length === 0 ? '<div class="text-muted">No referrals</div>' : renderNodes(d.downline)}
                </div>
              </div>`;
          } catch (err) {
            $('#rt-out', body).innerHTML = `<div class="alert-banner alert-danger">${esc(err.message)}</div>`;
          }
        };
        $('#rt-go', body).addEventListener('click', () => loadTree($('#rt-id', body).value.trim()));
        if (treeUserId) await loadTree(treeUserId);
      } else if (activeTab === 'rewards' || activeTab === 'commission') {
        const type = activeTab === 'commission' ? 'commission' : 'referral_reward';
        let page = 1;
        body.innerHTML = `<div class="card"><div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Recipient</th><th>Amount</th><th>Source user</th><th>Note</th></tr></thead>
          <tbody id="rl-tbody"></tbody></table></div><div id="rl-pager" class="pagination"></div></div>`;
        const loadLed = async () => {
          const d = await api(`/api/referrals/ledger?type=${type}&page=${page}`);
          $('#rl-tbody', body).innerHTML = d.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">None</td></tr>` : d.rows.map((t) => `
            <tr>
              <td>${formatDate(t.created_at)}</td>
              <td><a href="#/users/${t.user_id}">${userLabel(t)}</a></td>
              <td class="text-green">+${formatCoins(t.amount_units)} 🪙</td>
              <td>${t.source_user_id ? `<a href="#/users/${t.source_user_id}">${t.source_username ? '@' + esc(t.source_username) : t.source_user_id}</a>` : '—'}</td>
              <td>${esc(t.note || '—')}</td>
            </tr>`).join('');
          $('#rl-pager', body).innerHTML = `<span>Page ${d.page} of ${d.totalPages}</span><div class="btn-row"><button id="rl-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="rl-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
          $('#rl-p', body).addEventListener('click', () => { page--; loadLed(); });
          $('#rl-n', body).addEventListener('click', () => { page++; loadLed(); });
        };
        await loadLed();
      } else if (activeTab === 'suspicious') {
        const d = await api('/api/referrals/suspicious');
        body.innerHTML = `<div class="card"><div class="table-wrap"><table>
          <thead><tr><th>User</th><th>Telegram ID</th><th>Flags</th><th>Status</th></tr></thead>
          <tbody>
            ${d.rows.length === 0 ? `<tr><td colspan="4">${emptyStateHtml('Clean network', 'No suspicious referral activity detected.')}</td></tr>` : d.rows.map((r) => `
              <tr class="clickable" data-goto="#/users/${r.user_id}">
                <td>${userLabel(r)}</td>
                <td class="mono">${r.user_id}</td>
                <td class="text-red">${r.reasons.map((x) => esc(x)).join('<br>')}</td>
                <td>${r.is_blocked ? statusBadge('blocked') : statusBadge('active')}</td>
              </tr>`).join('')}
          </tbody></table></div></div>`;
        $$('tr[data-goto]', body).forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.goto; }));
      }
    }

    $$('.tab-btn', root).forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    setTab(activeTab);
  }

  // ── Route: Payments (with Bulk Approve/Reject & CSV Export) ────────────────
  async function renderPayments(root) {
    let tab = 'open';
    let method = 'all';
    let search = '';
    let page = 1;
    const selectedIds = new Set();

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Payments</h1>
        <a id="pay-export-btn" href="/api/export/payments?tab=open" class="btn btn-secondary">Export Filtered CSV</a>
      </div>
      <div class="tabs" id="pay-tabs"></div>
      <div class="toolbar">
        <input id="pay-search" type="text" placeholder="Search #, Telegram ID, username, number, TrxID">
        <select id="pay-method">
          <option value="all">All methods</option>
          <option value="bkash">bKash</option>
          <option value="nagad">Nagad</option>
          <option value="rocket">Rocket</option>
        </select>
        <button id="pay-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div id="pay-bulk-bar" class="bulk-bar hidden">
        <span id="pay-bulk-count">0 selected</span>
        <div class="btn-row">
          <button id="pay-bulk-approve" class="btn btn-sm btn-secondary" type="button">Bulk Approve</button>
          <button id="pay-bulk-reject" class="btn btn-sm btn-danger" type="button">Bulk Reject &amp; Refund</button>
          <button id="pay-bulk-clear" class="btn btn-sm btn-secondary" type="button">Clear</button>
        </div>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th><input id="pay-select-all" class="row-check" type="checkbox" aria-label="Select all"></th>
                <th>#</th><th>User</th><th>bKash / Nagad / Rocket</th><th>Amount</th><th>Coins</th><th>Requested</th><th>Status</th><th>Actions</th>
              </tr>
            </thead>
            <tbody id="pay-tbody"></tbody>
          </table>
        </div>
        <div id="pay-pager" class="pagination"></div>
      </div>
    `;

    const tabNames = [
      ['open', 'Open'],
      ['pending', 'Pending'],
      ['approved', 'Approved'],
      ['paid', 'Paid'],
      ['rejected', 'Rejected'],
      ['cancelled', 'Cancelled'],
      ['all', 'All'],
    ];

    function syncBulkBar() {
      const bar = $('#pay-bulk-bar', root);
      if (selectedIds.size > 0) {
        bar.classList.remove('hidden');
        $('#pay-bulk-count', root).textContent = `${selectedIds.size} selected`;
      } else {
        bar.classList.add('hidden');
      }
    }

    function updateExportHref() {
      $('#pay-export-btn', root).href =
        `/api/export/payments?tab=${encodeURIComponent(tab)}&method=${encodeURIComponent(method)}&search=${encodeURIComponent(search)}`;
    }

    async function load() {
      selectedIds.clear();
      syncBulkBar();
      updateExportHref();
      const selectAllEl = $('#pay-select-all', root);
      if (selectAllEl) selectAllEl.checked = false;

      const d = await api(
        `/api/payments?tab=${tab}&method=${encodeURIComponent(method)}&search=${encodeURIComponent(search)}&page=${page}`
      );
      updateSidebarStatus(undefined, d.counts.open);

      $('#pay-tabs', root).innerHTML = tabNames
        .map(([k, label]) => `<button class="tab-btn ${tab === k ? 'active' : ''}" data-tab="${k}">${label} (${d.counts[k] || 0})</button>`)
        .join('');
      $$('#pay-tabs .tab-btn', root).forEach((b) => {
        b.addEventListener('click', () => { tab = b.dataset.tab; page = 1; load(); });
      });

      const tbody = $('#pay-tbody', root);
      tbody.innerHTML =
        d.rows.length === 0
          ? `<tr><td colspan="9">${emptyStateHtml('No withdrawal requests', 'Matching requests will appear here.')}</td></tr>`
          : d.rows
              .map((w) => {
                const selectable = w.status === 'pending' || w.status === 'approved';
                let actions = '';
                if (w.status === 'pending') {
                  actions = `
                    <button class="btn btn-sm btn-secondary act-approve" data-id="${w.id}" type="button">Approve</button>
                    <button class="btn btn-sm btn-success act-paid" data-id="${w.id}" type="button">Mark paid</button>
                    <button class="btn btn-sm btn-danger act-reject" data-id="${w.id}" type="button">Reject</button>`;
                } else if (w.status === 'approved') {
                  actions = `
                    <button class="btn btn-sm btn-success act-paid" data-id="${w.id}" type="button">Mark paid</button>
                    <button class="btn btn-sm btn-danger act-reject" data-id="${w.id}" type="button">Reject</button>`;
                } else if (w.status === 'paid') {
                  actions = `<button class="btn btn-sm btn-secondary act-ref" data-id="${w.id}" data-ref="${esc(w.payment_ref || '')}" type="button">Edit ref</button>`;
                }
                const meta = [
                  w.payment_ref ? `<div class="mono text-muted">Ref: ${esc(w.payment_ref)}</div>` : '',
                  w.admin_note ? `<div class="text-muted">${esc(w.admin_note)}</div>` : '',
                ].join('');

                const copyVal = w.payment_number || w.upi_id || '';
                return `
                  <tr>
                    <td>${selectable ? `<input class="row-check pay-row-check" type="checkbox" data-id="${w.id}" aria-label="Select #${w.id}">` : ''}</td>
                    <td>#${w.id}</td>
                    <td><a href="#/users/${w.user_id}">${userLabel(w)}</a><div class="mono text-muted">${w.user_id}</div></td>
                    <td>${formatPayAccountHtml(w)} <button class="btn btn-sm btn-secondary copy-pay" data-pay="${esc(copyVal)}" type="button">Copy</button></td>
                    <td><strong>${formatBdt(w.amount_paise)}</strong></td>
                    <td class="text-yellow">${formatCoins(w.coins_units)} 🪙</td>
                    <td>${formatDate(w.created_at)}</td>
                    <td>${statusBadge(w.status)}${meta}</td>
                    <td><div class="btn-row">${actions}</div></td>
                  </tr>`;
              })
              .join('');

      $$('.pay-row-check', tbody).forEach((chk) => {
        chk.addEventListener('change', () => {
          const id = Number(chk.dataset.id);
          if (chk.checked) selectedIds.add(id);
          else selectedIds.delete(id);
          syncBulkBar();
        });
      });

      $$('.copy-pay', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          navigator.clipboard?.writeText(btn.dataset.pay);
          toast('Account number copied');
        });
      });

      $$('.act-approve', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Approve #${btn.dataset.id}`, `
            <div class="form-group"><label for="ap-note">Note (optional)</label><input id="ap-note" type="text"></div>
            <div class="btn-row"><button id="ap-ok" class="btn btn-primary" type="button">Approve</button><button id="ap-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#ap-no', box).addEventListener('click', closeModal);
              $('#ap-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/approve`, { method: 'POST', body: { note: $('#ap-note', box).value } });
                  closeModal(); toast('Approved'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $$('.act-paid', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Mark paid #${btn.dataset.id}`, `
            <div class="form-group"><label for="pd-ref">Transaction ID / TrxID</label><input id="pd-ref" type="text"></div>
            <div class="form-group"><label for="pd-note">Note (optional)</label><input id="pd-note" type="text"></div>
            <div class="btn-row"><button id="pd-ok" class="btn btn-success" type="button">Mark paid</button><button id="pd-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#pd-no', box).addEventListener('click', closeModal);
              $('#pd-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/paid`, { method: 'POST', body: { payment_ref: $('#pd-ref', box).value, note: $('#pd-note', box).value } });
                  closeModal(); toast('Marked paid'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $$('.act-reject', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Reject #${btn.dataset.id}`, `
            <div class="form-group"><label for="rj-reason">Reason</label><input id="rj-reason" type="text" required></div>
            <div id="rj-err" class="form-error hidden"></div>
            <div class="btn-row"><button id="rj-ok" class="btn btn-danger" type="button">Reject &amp; refund</button><button id="rj-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#rj-no', box).addEventListener('click', closeModal);
              $('#rj-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/reject`, { method: 'POST', body: { reason: $('#rj-reason', box).value } });
                  closeModal(); toast('Rejected & refunded'); load();
                } catch (e) {
                  $('#rj-err', box).textContent = e.message;
                  $('#rj-err', box).classList.remove('hidden');
                }
              });
            });
        });
      });

      $$('.act-ref', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(`Edit reference #${btn.dataset.id}`, `
            <div class="form-group"><label for="rf-val">Transaction ID / TrxID</label><input id="rf-val" type="text" value="${esc(btn.dataset.ref)}"></div>
            <div class="btn-row"><button id="rf-ok" class="btn btn-primary" type="button">Save</button><button id="rf-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#rf-no', box).addEventListener('click', closeModal);
              $('#rf-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/payments/${btn.dataset.id}/reference`, { method: 'POST', body: { payment_ref: $('#rf-val', box).value } });
                  closeModal(); toast('Reference updated'); load();
                } catch (e) { toast(e.message, 'error'); }
              });
            });
        });
      });

      $('#pay-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="pay-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="pay-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#pay-p', root).addEventListener('click', () => { page--; load(); });
      $('#pay-n', root).addEventListener('click', () => { page++; load(); });
    }

    $('#pay-select-all', root).addEventListener('change', (e) => {
      const checked = e.target.checked;
      $$('.pay-row-check', root).forEach((chk) => {
        chk.checked = checked;
        const id = Number(chk.dataset.id);
        if (checked) selectedIds.add(id);
        else selectedIds.delete(id);
      });
      syncBulkBar();
    });

    $('#pay-bulk-clear', root).addEventListener('click', () => {
      selectedIds.clear();
      $('#pay-select-all', root).checked = false;
      $$('.pay-row-check', root).forEach((c) => { c.checked = false; });
      syncBulkBar();
    });

    $('#pay-bulk-approve', root).addEventListener('click', () => {
      const ids = Array.from(selectedIds);
      openModal(`Bulk Approve (${ids.length} requests)`, `
        <div class="form-group"><label for="ba-note">Optional Note (applies to all)</label><input id="ba-note" type="text"></div>
        <div class="btn-row"><button id="ba-ok" class="btn btn-primary" type="button">Approve ${ids.length}</button><button id="ba-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
        (box) => {
          $('#ba-no', box).addEventListener('click', closeModal);
          $('#ba-ok', box).addEventListener('click', async () => {
            try {
              const res = await api('/api/payments/bulk-approve', {
                method: 'POST',
                body: { ids, note: $('#ba-note', box).value },
              });
              closeModal();
              toast(`Approved ${res.succeededCount}${res.failedCount ? `, ${res.failedCount} skipped` : ''}`);
              load();
            } catch (err) { toast(err.message, 'error'); }
          });
        });
    });

    $('#pay-bulk-reject', root).addEventListener('click', () => {
      const ids = Array.from(selectedIds);
      openModal(`Bulk Reject & Refund (${ids.length} requests)`, `
        <div class="form-group"><label for="br-reason">Mandatory Rejection Reason</label><input id="br-reason" type="text" required></div>
        <div id="br-err" class="form-error hidden"></div>
        <div class="btn-row"><button id="br-ok" class="btn btn-danger" type="button">Reject &amp; Refund ${ids.length}</button><button id="br-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
        (box) => {
          $('#br-no', box).addEventListener('click', closeModal);
          $('#br-ok', box).addEventListener('click', async () => {
            try {
              const res = await api('/api/payments/bulk-reject', {
                method: 'POST',
                body: { ids, reason: $('#br-reason', box).value },
              });
              closeModal();
              toast(`Rejected ${res.succeededCount}${res.failedCount ? `, ${res.failedCount} skipped` : ''}`);
              load();
            } catch (err) {
              $('#br-err', box).textContent = err.message;
              $('#br-err', box).classList.remove('hidden');
            }
          });
        });
    });

    const triggerPaySearch = () => {
      search = $('#pay-search', root).value.trim();
      method = $('#pay-method', root).value;
      page = 1;
      load();
    };
    $('#pay-go', root).addEventListener('click', triggerPaySearch);
    $('#pay-method', root).addEventListener('change', triggerPaySearch);
    $('#pay-search', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') triggerPaySearch(); });
    await load();
  }

  // ── Route: Broadcast Messaging ─────────────────────────────────────────────
  async function renderBroadcast(root) {
    let pollTimer = null;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Broadcast Messaging</h1>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Compose Message (Telegram HTML)</div>
          <div class="btn-row form-group">
            <button type="button" class="btn btn-sm btn-secondary fmt-btn" data-tag="b"><b>Bold</b></button>
            <button type="button" class="btn btn-sm btn-secondary fmt-btn" data-tag="i"><i>Italic</i></button>
            <button type="button" class="btn btn-sm btn-secondary fmt-btn" data-tag="code">Code</button>
            <button type="button" class="btn btn-sm btn-secondary fmt-btn" data-tag="a">Link</button>
          </div>
          <div class="form-group">
            <label for="bc-msg">Message HTML</label>
            <textarea id="bc-msg" maxlength="4000" placeholder="📢 <b>Announcement!</b>&#10;&#10;Double referral bonus is live for 24 hours!"></textarea>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label for="bc-aud">Target Audience</label>
              <select id="bc-aud">
                <option value="all">All reachable users</option>
                <option value="verified">Verified channel members</option>
                <option value="unverified">Unverified users</option>
                <option value="active7d">Active in last 7 days</option>
                <option value="has_withdrawn">Users with withdrawals</option>
                <option value="min_referrals">Minimum successful referrals</option>
              </select>
            </div>
            <div class="form-group hidden" id="bc-minref-wrap">
              <label for="bc-minref">Minimum Referrals</label>
              <input id="bc-minref" type="number" min="1" step="1" value="3">
            </div>
          </div>
          <div class="btn-row">
            <button id="bc-count-btn" class="btn btn-secondary" type="button">Check Recipient Count</button>
            <button id="bc-test-btn" class="btn btn-secondary" type="button">Send Test to Me</button>
            <button id="bc-send-btn" class="btn btn-primary" type="button">Send Broadcast</button>
          </div>
          <div id="bc-count-out" class="form-hint"></div>
        </div>
        <div class="card">
          <div class="card-title">Live Preview</div>
          <div id="bc-preview" class="tg-preview"></div>
          <div class="form-hint">Supports Telegram HTML: &lt;b&gt;, &lt;i&gt;, &lt;u&gt;, &lt;s&gt;, &lt;code&gt;, &lt;pre&gt;, &lt;a href="https://..."&gt;. Blocked/deleted users are automatically skipped.</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Broadcast History</div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>#</th><th>Audience</th><th>Progress</th><th>Status</th><th>Created</th><th>Action</th></tr></thead>
            <tbody id="bc-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    const ta = $('#bc-msg', root);
    const preview = $('#bc-preview', root);
    const updatePreview = () => renderTelegramPreview(preview, ta.value);
    ta.addEventListener('input', updatePreview);
    updatePreview();

    $$('.fmt-btn', root).forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.dataset.tag;
        const start = ta.selectionStart || 0;
        const end = ta.selectionEnd || 0;
        const sel = ta.value.slice(start, end) || 'text';
        const wrapped = tag === 'a' ? `<a href="https://t.me/">${sel}</a>` : `<${tag}>${sel}</${tag}>`;
        ta.value = ta.value.slice(0, start) + wrapped + ta.value.slice(end);
        ta.focus();
        updatePreview();
      });
    });

    const getAudiencePayload = () => ({
      audience: $('#bc-aud', root).value,
      filter: { min_referrals: Number($('#bc-minref', root).value || 1) },
    });

    $('#bc-aud', root).addEventListener('change', () => {
      $('#bc-minref-wrap', root).classList.toggle('hidden', $('#bc-aud', root).value !== 'min_referrals');
    });

    async function refreshCount() {
      const p = getAudiencePayload();
      const res = await api('/api/broadcasts/preview-count', { method: 'POST', body: p });
      $('#bc-count-out', root).textContent = `Estimated reachable recipients: ${res.count.toLocaleString('en-BD')}`;
      return res.count;
    }

    $('#bc-count-btn', root).addEventListener('click', async () => {
      try { await refreshCount(); } catch (e) { toast(e.message, 'error'); }
    });

    $('#bc-test-btn', root).addEventListener('click', async () => {
      try {
        const res = await api('/api/broadcasts/test', {
          method: 'POST',
          body: { message_html: ta.value },
        });
        toast(`Test message sent to Telegram ID ${res.sentTo}`);
      } catch (e) { toast(e.message, 'error'); }
    });

    $('#bc-send-btn', root).addEventListener('click', async () => {
      const msg = ta.value.trim();
      if (!msg) { toast('Enter a message first', 'error'); return; }
      try {
        const count = await refreshCount();
        if (count === 0) { toast('No matching recipients', 'error'); return; }
        openModal('Confirm Broadcast', `
          <p>You are about to queue a broadcast to <strong>${count.toLocaleString('en-BD')}</strong> user(s) (~25 messages/sec).</p>
          <div class="btn-row">
            <button id="bc-confirm" class="btn btn-primary" type="button">Send Now</button>
            <button id="bc-abort" class="btn btn-secondary" type="button">Cancel</button>
          </div>`, (box) => {
          $('#bc-abort', box).addEventListener('click', closeModal);
          $('#bc-confirm', box).addEventListener('click', async () => {
            try {
              const p = getAudiencePayload();
              await api('/api/broadcasts', {
                method: 'POST',
                body: { message_html: msg, audience: p.audience, filter: p.filter },
              });
              closeModal();
              toast('Broadcast started');
              loadHistory();
            } catch (e) { toast(e.message, 'error'); }
          });
        });
      } catch (e) { toast(e.message, 'error'); }
    });

    async function loadHistory() {
      if (!document.body.contains(root)) {
        if (pollTimer) clearInterval(pollTimer);
        return;
      }
      const d = await api('/api/broadcasts');
      const tbody = $('#bc-tbody', root);
      if (!tbody) return;
      let anyActive = false;

      tbody.innerHTML =
        d.rows.length === 0
          ? `<tr><td colspan="6">${emptyStateHtml('No broadcasts yet', 'Sent announcements will be tracked here.')}</td></tr>`
          : d.rows
              .map((b) => {
                if (b.status === 'queued' || b.status === 'sending') anyActive = true;
                const total = Math.max(1, Number(b.total_targets || 0));
                const done = Number(b.sent_count || 0) + Number(b.failed_count || 0);
                const pct = Math.min(100, Math.round((done / total) * 100));
                return `
                  <tr>
                    <td>#${b.id}</td>
                    <td>${esc(b.audience)}</td>
                    <td>
                      <div>${b.sent_count}/${b.total_targets} sent (${b.blocked_count} blocked)</div>
                      <div class="progress-track"><div class="progress-fill" data-pct="${pct}"></div></div>
                    </td>
                    <td>${statusBadge(b.status)}</td>
                    <td>${formatDate(b.created_at)}</td>
                    <td>${b.status === 'queued' || b.status === 'sending' ? `<button class="btn btn-sm btn-danger bc-cancel" data-id="${b.id}" type="button">Cancel</button>` : ''}</td>
                  </tr>`;
              })
              .join('');

      $$('.progress-fill', tbody).forEach((el) => {
        el.style.setProperty('--prog-w', `${el.dataset.pct || 0}%`);
      });

      $$('.bc-cancel', tbody).forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/broadcasts/${btn.dataset.id}/cancel`, { method: 'POST', body: {} });
            toast('Broadcast cancelled');
            loadHistory();
          } catch (e) { toast(e.message, 'error'); }
        });
      });

      if (anyActive && !pollTimer) {
        pollTimer = setInterval(loadHistory, 2500);
      } else if (!anyActive && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    await loadHistory();
  }

  // ── Route: Promo Events ────────────────────────────────────────────────────
  async function renderPromos(root) {
    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Promo &amp; Bonus Events</h1>
        <button id="pr-add-btn" class="btn btn-primary" type="button">+ New Promo Event</button>
      </div>
      <div id="pr-active-banner"></div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Multiplier</th><th>Starts</th><th>Ends</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="pr-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    function openPromoModal(existing = null) {
      const now = Date.now();
      const defStart = toDatetimeLocalValue(existing ? existing.starts_at : now);
      const defEnd = toDatetimeLocalValue(existing ? existing.ends_at : now + 48 * 3600 * 1000);
      openModal(existing ? `Edit Promo #${existing.id}` : 'Create Promo Event', `
        <div class="form-group"><label for="pr-name">Event Name</label><input id="pr-name" type="text" value="${esc(existing?.name || '')}" placeholder="Eid 2x Referral Bonus" required></div>
        <div class="form-group"><label for="pr-mult">Referral Reward Multiplier (1.0 – 20.0)</label><input id="pr-mult" type="number" step="0.1" min="1" max="20" value="${existing?.multiplier || 2}" required></div>
        <div class="form-grid-2">
          <div class="form-group"><label for="pr-start">Starts At</label><input id="pr-start" type="datetime-local" value="${defStart}" required></div>
          <div class="form-group"><label for="pr-end">Ends At</label><input id="pr-end" type="datetime-local" value="${defEnd}" required></div>
        </div>
        <div class="switch-row">
          <input id="pr-active" type="checkbox" ${!existing || existing.active ? 'checked' : ''}>
          <label for="pr-active">Active</label>
        </div>
        <div id="pr-err" class="form-error hidden"></div>
        <div class="btn-row">
          <button id="pr-save" class="btn btn-primary" type="button">Save</button>
          <button id="pr-cancel" class="btn btn-secondary" type="button">Cancel</button>
        </div>`,
        (box) => {
          $('#pr-cancel', box).addEventListener('click', closeModal);
          $('#pr-save', box).addEventListener('click', async () => {
            try {
              const payload = {
                name: $('#pr-name', box).value.trim(),
                type: 'referral_multiplier',
                multiplier: Number($('#pr-mult', box).value),
                starts_at: new Date($('#pr-start', box).value).getTime(),
                ends_at: new Date($('#pr-end', box).value).getTime(),
                active: $('#pr-active', box).checked,
              };
              if (existing) {
                await api(`/api/promos/${existing.id}`, { method: 'PATCH', body: payload });
              } else {
                await api('/api/promos', { method: 'POST', body: payload });
              }
              closeModal();
              toast(existing ? 'Promo updated' : 'Promo created');
              load();
            } catch (e) {
              $('#pr-err', box).textContent = e.message;
              $('#pr-err', box).classList.remove('hidden');
            }
          });
        });
    }

    async function load() {
      const d = await api('/api/promos');
      $('#pr-active-banner', root).innerHTML = d.activePromo
        ? `<div class="alert-banner alert-promo"><span>Live right now: <strong>${esc(d.activePromo.name)}</strong> (${d.activePromo.multiplier}x referral reward)</span></div>`
        : '';

      const tbody = $('#pr-tbody', root);
      tbody.innerHTML =
        d.rows.length === 0
          ? `<tr><td colspan="6">${emptyStateHtml('No promo events', 'Create a time-limited multiplier event to boost referrals.')}</td></tr>`
          : d.rows
              .map((p) => {
                const isLive = p.active && Date.now() >= p.starts_at && Date.now() <= p.ends_at;
                return `
                  <tr>
                    <td><strong>${esc(p.name)}</strong></td>
                    <td><span class="badge badge-promo">${esc(p.multiplier)}x</span></td>
                    <td>${formatDate(p.starts_at)}</td>
                    <td>${formatDate(p.ends_at)}</td>
                    <td>${isLive ? statusBadge('active') : p.active ? statusBadge('pending') : statusBadge('cancelled')}</td>
                    <td>
                      <div class="btn-row">
                        <button class="btn btn-sm btn-secondary pr-edit" data-id="${p.id}" type="button">Edit</button>
                        <button class="btn btn-sm btn-danger pr-del" data-id="${p.id}" type="button">Delete</button>
                      </div>
                    </td>
                  </tr>`;
              })
              .join('');

      $$('.pr-edit', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = d.rows.find((x) => x.id === Number(btn.dataset.id));
          if (item) openPromoModal(item);
        });
      });

      $$('.pr-del', tbody).forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/promos/${btn.dataset.id}`, { method: 'DELETE' });
            toast('Promo deleted');
            load();
          } catch (e) { toast(e.message, 'error'); }
        });
      });
    }

    $('#pr-add-btn', root).addEventListener('click', () => openPromoModal(null));
    await load();
  }

  // ── Route: Tasks / Missions ────────────────────────────────────────────────
  async function renderTasks(root) {
    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Tasks &amp; Missions</h1>
        <button id="tk-add-btn" class="btn btn-primary" type="button">+ New Task</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Title</th><th>Type</th><th>Reward</th><th>Completions</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="tk-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    function openTaskModal(existing = null) {
      const rewardCoins = existing ? Number((existing.reward_units / COIN_SCALE).toFixed(4)) : 10;
      openModal(existing ? `Edit Task #${existing.id}` : 'Create Task', `
        <div class="form-grid-2">
          <div class="form-group"><label for="tk-title">Title (English)</label><input id="tk-title" type="text" value="${esc(existing?.title || '')}" required></div>
          <div class="form-group"><label for="tk-title-bn">Title (Bangla, optional)</label><input id="tk-title-bn" type="text" value="${esc(existing?.title_bn || '')}"></div>
        </div>
        <div class="form-grid-2">
          <div class="form-group"><label for="tk-desc">Description (English)</label><textarea id="tk-desc" required>${esc(existing?.description || '')}</textarea></div>
          <div class="form-group"><label for="tk-desc-bn">Description (Bangla, optional)</label><textarea id="tk-desc-bn">${esc(existing?.description_bn || '')}</textarea></div>
        </div>
        <div class="form-grid-2">
          <div class="form-group">
            <label for="tk-type">Task Type</label>
            <select id="tk-type">
              <option value="channel" ${existing?.task_type === 'channel' ? 'selected' : ''}>Join Telegram Channel (Verified)</option>
              <option value="link" ${!existing || existing?.task_type === 'link' ? 'selected' : ''}>Visit Link</option>
            </select>
          </div>
          <div class="form-group"><label for="tk-reward">Reward Coins</label><input id="tk-reward" type="number" step="0.0001" min="0.0001" value="${rewardCoins}" required></div>
        </div>
        <div class="form-group"><label for="tk-url">Target URL</label><input id="tk-url" type="url" value="${esc(existing?.target_url || '')}" placeholder="https://t.me/channel_name" required></div>
        <div class="form-grid-2">
          <div class="form-group"><label for="tk-cid">Channel @username or -100 ID (required for channel tasks)</label><input id="tk-cid" type="text" value="${esc(existing?.channel_id || '')}" placeholder="@partner_channel"></div>
          <div class="form-group"><label for="tk-order">Sort Order</label><input id="tk-order" type="number" step="1" value="${existing?.sort_order ?? 0}"></div>
        </div>
        <div class="switch-row">
          <input id="tk-active" type="checkbox" ${!existing || existing.active ? 'checked' : ''}>
          <label for="tk-active">Active</label>
        </div>
        <div id="tk-err" class="form-error hidden"></div>
        <div class="btn-row">
          <button id="tk-save" class="btn btn-primary" type="button">Save Task</button>
          <button id="tk-cancel" class="btn btn-secondary" type="button">Cancel</button>
        </div>`,
        (box) => {
          $('#tk-cancel', box).addEventListener('click', closeModal);
          $('#tk-save', box).addEventListener('click', async () => {
            try {
              const payload = {
                title: $('#tk-title', box).value.trim(),
                title_bn: $('#tk-title-bn', box).value.trim(),
                description: $('#tk-desc', box).value.trim(),
                description_bn: $('#tk-desc-bn', box).value.trim(),
                task_type: $('#tk-type', box).value,
                reward_coins: Number($('#tk-reward', box).value),
                target_url: $('#tk-url', box).value.trim(),
                channel_id: $('#tk-cid', box).value.trim(),
                sort_order: Number($('#tk-order', box).value || 0),
                active: $('#tk-active', box).checked,
              };
              if (existing) {
                await api(`/api/tasks/${existing.id}`, { method: 'PATCH', body: payload });
              } else {
                await api('/api/tasks', { method: 'POST', body: payload });
              }
              closeModal();
              toast(existing ? 'Task updated' : 'Task created');
              load();
            } catch (e) {
              $('#tk-err', box).textContent = e.message;
              $('#tk-err', box).classList.remove('hidden');
            }
          });
        });
    }

    async function load() {
      const d = await api('/api/tasks');
      const tbody = $('#tk-tbody', root);
      tbody.innerHTML =
        d.rows.length === 0
          ? `<tr><td colspan="6">${emptyStateHtml('No tasks created', 'Add channel join or link visit missions for users.')}</td></tr>`
          : d.rows
              .map((t) => `
                <tr>
                  <td><strong>${esc(t.title)}</strong><div class="text-muted">${esc(t.target_url)}</div></td>
                  <td><span class="badge badge-muted">${esc(t.task_type)}</span></td>
                  <td class="text-yellow">${formatCoins(t.reward_units)} 🪙</td>
                  <td>${t.completions_count}</td>
                  <td>${t.active ? statusBadge('active') : statusBadge('cancelled')}</td>
                  <td>
                    <div class="btn-row">
                      <button class="btn btn-sm btn-secondary tk-edit" data-id="${t.id}" type="button">Edit</button>
                      <button class="btn btn-sm btn-danger tk-del" data-id="${t.id}" type="button">Delete</button>
                    </div>
                  </td>
                </tr>`)
              .join('');

      $$('.tk-edit', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = d.rows.find((x) => x.id === Number(btn.dataset.id));
          if (item) openTaskModal(item);
        });
      });

      $$('.tk-del', tbody).forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/tasks/${btn.dataset.id}`, { method: 'DELETE' });
            toast('Task deleted');
            load();
          } catch (e) { toast(e.message, 'error'); }
        });
      });
    }

    $('#tk-add-btn', root).addEventListener('click', () => openTaskModal(null));
    await load();
  }

  // ── Route: Reports ─────────────────────────────────────────────────────────
  async function renderReports(root) {
    let range = '30';
    let group = 'day';
    let from = '';
    let to = '';

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Reports &amp; Analytics</h1>
        <div class="btn-row">
          <a href="/api/export/payments?tab=paid" class="btn btn-secondary">Export Paid CSV</a>
          <a href="/api/export/transactions" class="btn btn-secondary">Export Ledger CSV</a>
        </div>
      </div>
      <div class="toolbar">
        <select id="rp-range">
          <option value="7">Last 7 days</option>
          <option value="30" selected>Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="custom">Custom range</option>
        </select>
        <select id="rp-group">
          <option value="day" selected>Daily</option>
          <option value="month">Monthly</option>
        </select>
        <input id="rp-from" type="date" class="hidden" aria-label="From date">
        <input id="rp-to" type="date" class="hidden" aria-label="To date">
        <button id="rp-go" class="btn btn-primary" type="button">Apply</button>
      </div>
      <div id="rp-out">${skeletonDashboardHtml('Reports & Analytics')}</div>
    `;

    $('#rp-range', root).addEventListener('change', () => {
      const isCustom = $('#rp-range', root).value === 'custom';
      $('#rp-from', root).classList.toggle('hidden', !isCustom);
      $('#rp-to', root).classList.toggle('hidden', !isCustom);
    });

    async function load() {
      const qs = new URLSearchParams({ range, group });
      if (range === 'custom' && from && to) {
        qs.set('from', from);
        qs.set('to', to);
      }
      const d = await api(`/api/reports?${qs.toString()}`);
      const sm = d.summary;

      const growthChart = buildDualChartHtml(d.series, {
        firstKey: 'new_users',
        firstLabel: 'New Users',
        firstClass: 'bar-users',
        secondKey: 'referrals',
        secondLabel: 'Completed Referrals',
        secondClass: 'bar-refs',
        labelKey: 'key',
      });

      const financeChart = buildDualChartHtml(d.series, {
        firstKey: 'coins_issued',
        firstLabel: 'Coins Issued',
        firstClass: 'bar-coins',
        secondKey: 'paid_bdt',
        secondLabel: 'Paid Out (৳)',
        secondClass: 'bar-refs',
        labelKey: 'key',
      });

      $('#rp-out', root).innerHTML = `
        <div class="stats-grid">
          <div class="stat-card"><div class="stat-label">New Users</div><div class="stat-value">${sm.new_users.toLocaleString('en-BD')}</div><div class="stat-sub">${sm.verified_users} verified</div></div>
          <div class="stat-card"><div class="stat-label">Confirmed Referrals</div><div class="stat-value">${sm.referrals.toLocaleString('en-BD')}</div><div class="stat-sub">${esc(d.from)} → ${esc(d.to)}</div></div>
          <div class="stat-card"><div class="stat-label">Coins Issued 🪙</div><div class="stat-value text-yellow">${sm.coins_issued.toLocaleString('en-BD')}</div><div class="stat-sub">${(sm.channel_task_coins || 0).toLocaleString('en-BD')} from channel tasks</div></div>
          <div class="stat-card"><div class="stat-label">Taka Paid Out</div><div class="stat-value text-green">${formatBdt(Math.round(sm.paid_bdt * 100))}</div><div class="stat-sub">Current liability: ${formatBdt(sm.liability_paise)}</div></div>
          <div class="stat-card"><div class="stat-label">Stars Earned ⭐</div><div class="stat-value text-accent">${Number(sm.stars_earned || 0).toLocaleString('en-BD')}</div><div class="stat-sub">~${formatBdt(Math.round(Number(sm.stars_earned || 0) * Number(d.starsToTakaEstimate || 1.8) * 100))} est.</div></div>
        </div>
        <div class="grid-2">
          <div class="card"><div class="card-title">User &amp; Referral Growth</div>${growthChart}</div>
          <div class="card"><div class="card-title">Coins Issued &amp; Payouts (৳)</div>${financeChart}</div>
        </div>
        <div class="card">
          <div class="card-title">Breakdown (${esc(d.group)})</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Period</th><th>New Users</th><th>Verified</th><th>Referrals</th><th>Coins Issued</th><th>Channel Coins</th><th>Stars ⭐</th><th>Paid Out (৳)</th></tr></thead>
              <tbody>
                ${d.series.length === 0 ? `<tr><td colspan="8" class="text-muted">No data in range</td></tr>` : d.series.slice().reverse().map((r) => `
                  <tr>
                    <td class="mono">${esc(r.key)}</td>
                    <td>${r.new_users}</td>
                    <td>${r.verified_users}</td>
                    <td>${r.referrals}</td>
                    <td class="text-yellow">${r.coins_issued.toLocaleString('en-BD')} 🪙</td>
                    <td class="text-yellow">${Number(r.channel_task_coins || 0).toLocaleString('en-BD')} 🪙</td>
                    <td class="text-accent">${Number(r.stars_earned || 0).toLocaleString('en-BD')} ⭐</td>
                    <td class="text-green">${formatBdt(Math.round(r.paid_bdt * 100))}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;

      applyChartBarHeights($('#rp-out', root));
    }

    $('#rp-go', root).addEventListener('click', () => {
      range = $('#rp-range', root).value;
      group = $('#rp-group', root).value;
      from = $('#rp-from', root).value;
      to = $('#rp-to', root).value;
      load();
    });

    await load();
  }

  // ── Route: Bot Settings ────────────────────────────────────────────────────
  async function renderSettings(root) {
    const [data, tfa] = await Promise.all([api('/api/settings'), api('/api/auth/2fa/status')]);
    const s = data.settings;
    const bs = data.botStatus;
    const myIp = data.clientIp || '';
    updateSidebarStatus(bs);
    hasUnsavedChanges = false;

    const statusBadgeHtml =
      bs.status === 'connected'
        ? `<span class="badge badge-green">Connected · @${esc(bs.bot_username || s.bot_username)}</span>`
        : bs.status === 'error'
          ? `<span class="badge badge-red">Not working</span>`
          : `<span class="badge badge-muted">Not connected</span>`;

      const extraChannelsText = (s.extra_required_channels || [])
        .map((c) => [c.invite_url || c.chat_id, c.chat_id, c.label].filter(Boolean).join('|'))
        .join('\n');

      root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Bot Settings</h1>
        ${statusBadgeHtml}
      </div>

      <form id="settings-form">
        <div class="card">
          <div class="card-title">1. Connect your bot &amp; required channels</div>
          <div class="form-grid-2">
            <div class="form-group">
              <label for="s-token">Bot token ${s.has_bot_token ? '(' + esc(s.bot_token_hint) + ')' : ''}</label>
              <input id="s-token" type="password" placeholder="${s.has_bot_token ? 'Leave blank to keep current token' : '123456789:ABC...'}">
            </div>
            <div class="form-group">
              <label for="s-channel">Primary required channel link users must join</label>
              <input id="s-channel" type="text" value="${esc(s.channel_link)}">
            </div>
            <div class="form-group">
              <label for="s-support">Support contact</label>
              <input id="s-support" type="text" value="${esc(s.support_username)}">
            </div>
            <div class="form-group">
              <label>&nbsp;</label>
              <div class="switch-row">
                <input id="s-enabled" type="checkbox" ${s.bot_enabled ? 'checked' : ''}>
                <label for="s-enabled">Bot is on</label>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label for="s-extra-channels">Additional Required Channels (optional, one per line: <span class="mono">@channel</span> or <span class="mono">https://t.me/+invite|-1001234567890|Label</span>)</label>
            <textarea id="s-extra-channels" placeholder="@second_channel&#10;https://t.me/+abc123|-1001234567890|VIP Group">${esc(extraChannelsText)}</textarea>
            <div class="form-hint">Users must join ALL configured channels (primary + additional) before referrals, bonuses, or withdrawals unlock. Bot must be Admin in each channel.</div>
          </div>
          <div class="btn-row">
            <button id="s-start-btn" type="button" class="btn btn-primary">${bs.status === 'connected' ? 'Save & Restart bot' : 'Save & Start bot'}</button>
            <button id="s-test-btn" type="button" class="btn btn-secondary">Test connection</button>
          </div>
          <div id="s-test-out" class="hidden"></div>
        </div>

        <div class="card">
          <div class="card-title">2. Rewards, referrals &amp; withdrawal limits</div>
          <div class="form-grid-3">
            <div class="form-group"><label for="s-reward">Coins per referral</label><input id="s-reward" type="number" step="0.0001" min="0" value="${s.referral_reward}"></div>
            <div class="form-group"><label for="s-comm">Lifetime commission %</label><input id="s-comm" type="number" step="0.01" min="0" max="100" value="${s.commission_percent}"></div>
            <div class="form-group"><label for="s-rate">Coins = ৳1</label><input id="s-rate" type="number" step="0.0001" min="0.0001" value="${s.coins_per_taka ?? s.coins_per_rupee}"></div>
            <div class="form-group"><label for="s-minw">Minimum withdrawal (৳)</label><input id="s-minw" type="number" step="1" min="1" value="${s.min_withdrawal}"></div>
            <div class="form-group"><label for="s-maxw">Maximum withdrawal (৳)</label><input id="s-maxw" type="number" step="1" min="1" value="${s.max_withdrawal}"></div>
            <div class="form-group"><label for="s-daily-limit">Daily limit per user (৳, 0 = off)</label><input id="s-daily-limit" type="number" step="1" min="0" value="${s.daily_withdrawal_limit_per_user ?? 0}"></div>
            <div class="form-group"><label for="s-max-pending">Max open requests per user (0 = unlimited)</label><input id="s-max-pending" type="number" step="1" min="0" value="${s.max_pending_withdrawals_per_user ?? 0}"></div>
            <div class="form-group"><label for="s-def-referrer">Official Admin Referrer ID</label><input id="s-def-referrer" type="text" value="${esc(s.default_referrer_user_id || '')}" placeholder="Auto"></div>
            <div class="form-group">
              <label>&nbsp;</label>
              <div class="switch-row">
                <input id="s-req-ver-ref" type="checkbox" ${s.require_verified_referrer ? 'checked' : ''}>
                <label for="s-req-ver-ref">Require verified referrer</label>
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">3. Daily Bonus &amp; Ranks</div>
          <div class="form-grid-3">
            <div class="form-group"><label for="s-daily-base">Daily check-in base coins</label><input id="s-daily-base" type="number" step="0.0001" min="0" value="${s.daily_bonus_coins}"></div>
            <div class="form-group"><label for="s-daily-streak">Extra coins per streak day (max 6)</label><input id="s-daily-streak" type="number" step="0.0001" min="0" value="${s.daily_streak_bonus_coins}"></div>
            <div></div>
            <div class="form-group"><label for="s-bmin">Bronze min referrals</label><input id="s-bmin" type="number" step="1" min="1" value="${s.rank_bronze_min}"></div>
            <div class="form-group"><label for="s-bbon">Bronze bonus coins</label><input id="s-bbon" type="number" step="0.0001" min="0" value="${s.rank_bronze_bonus}"></div>
            <div></div>
            <div class="form-group"><label for="s-smin">Silver min referrals</label><input id="s-smin" type="number" step="1" min="1" value="${s.rank_silver_min}"></div>
            <div class="form-group"><label for="s-sbon">Silver bonus coins</label><input id="s-sbon" type="number" step="0.0001" min="0" value="${s.rank_silver_bonus}"></div>
            <div></div>
            <div class="form-group"><label for="s-gmin">Gold min referrals</label><input id="s-gmin" type="number" step="1" min="1" value="${s.rank_gold_min}"></div>
            <div class="form-group"><label for="s-gbon">Gold bonus coins</label><input id="s-gbon" type="number" step="0.0001" min="0" value="${s.rank_gold_bonus}"></div>
          </div>
        </div>

        <details class="card">
          <summary>4. Advanced, Mini App &amp; IP Allowlist</summary>
          <div class="form-grid-2">
            <div class="form-group"><label for="s-cid">Primary Channel ID (private channel only)</label><input id="s-cid" type="text" value="${esc(s.channel_id)}"></div>
            <div class="form-group"><label for="s-uname">Bot username</label><input id="s-uname" type="text" value="${esc(s.bot_username)}"></div>
            <div class="form-group">
              <label for="s-mode">Connection mode</label>
              <select id="s-mode">
                <option value="polling" ${s.bot_mode === 'polling' ? 'selected' : ''}>Polling</option>
                <option value="webhook" ${s.bot_mode === 'webhook' ? 'selected' : ''}>Webhook</option>
              </select>
            </div>
            <div class="form-group"><label for="s-webhook">Public URL (webhook only)</label><input id="s-webhook" type="url" value="${esc(s.webhook_url)}"></div>
            <div class="form-group"><label for="s-miniapp">Telegram Mini App URL (https://.../app)</label><input id="s-miniapp" type="url" value="${esc(s.miniapp_url || '')}" placeholder="https://your-domain.com/app"></div>
            <div class="form-group"><label for="s-admintg">Admin Telegram ID (for broadcast test)</label><input id="s-admintg" type="text" value="${esc(s.admin_telegram_id || '')}" placeholder="123456789"></div>
            <div class="form-group"><label for="s-recheck">Recheck channel every N minutes</label><input id="s-recheck" type="number" step="1" min="0" max="1440" value="${s.membership_recheck_minutes}"></div>
            <div class="form-group"><label for="s-burst">Flag referrals per hour above N</label><input id="s-burst" type="number" step="1" min="1" value="${s.suspicious_burst_per_hour}"></div>
          </div>
          <div class="form-group">
            <label for="s-allowlist">Admin IP Allowlist (comma-separated, leave blank to allow all · your current IP: <span class="mono">${esc(myIp)}</span>)</label>
            <input id="s-allowlist" type="text" value="${esc(s.admin_ip_allowlist || '')}" placeholder="e.g. 203.0.113.10, 192.168.1.*">
          </div>
          <div class="switch-row">
            <input id="s-confirm-ip" type="checkbox">
            <label for="s-confirm-ip">Confirm IP allowlist even if my current IP is not listed</label>
          </div>
          <button id="s-reconnect" type="button" class="btn btn-secondary">Reconnect bot</button>
        </details>

        <div class="btn-row form-group">
          <button type="submit" class="btn btn-primary">Save settings</button>
        </div>
      </form>

      <details class="card" ${mustChangePassword ? 'open' : ''}>
        <summary>5. Admin Password &amp; Two-Factor Authentication (2FA)</summary>
        <form id="pw-form" class="form-group">
          <div class="form-grid-2">
            <div class="form-group"><label for="pw-curr">Current password</label><input id="pw-curr" type="password" required></div>
            <div class="form-group"><label for="pw-new">New password (10+ chars, letters &amp; numbers)</label><input id="pw-new" type="password" required></div>
          </div>
          <button type="submit" class="btn btn-primary">Update password</button>
        </form>
        <hr>
        <div class="card-title">Two-Factor Authentication (TOTP) ${tfa.enabled ? '<span class="badge badge-green">Enabled</span>' : '<span class="badge badge-muted">Disabled</span>'}</div>
        <div id="tfa-box">
          ${tfa.enabled ? `
            <p class="text-muted">Backup codes remaining: <strong>${tfa.backupCodesRemaining}</strong></p>
            <div class="btn-row">
              <button id="tfa-regen-btn" class="btn btn-secondary" type="button">Regenerate Backup Codes</button>
              <button id="tfa-disable-btn" class="btn btn-danger" type="button">Disable 2FA</button>
            </div>
          ` : `
            <p class="text-muted">Protect your admin panel with Google Authenticator, Authy, or 1Password.</p>
            <button id="tfa-setup-btn" class="btn btn-primary" type="button">Set Up 2FA</button>
          `}
        </div>
      </details>
    `;

    const form = $('#settings-form', root);
    form.addEventListener('input', () => { hasUnsavedChanges = true; });
    form.addEventListener('change', () => { hasUnsavedChanges = true; });

    function collectPayload(restart = false) {
      const payload = {
        channel_link: $('#s-channel', root).value.trim(),
        channel_id: $('#s-cid', root).value.trim(),
        required_channels: $('#s-extra-channels', root).value,
        support_username: $('#s-support', root).value.trim(),
        bot_enabled: $('#s-enabled', root).checked,
        referral_reward: $('#s-reward', root).value,
        commission_percent: $('#s-comm', root).value,
        coins_per_rupee: $('#s-rate', root).value,
        min_withdrawal: $('#s-minw', root).value,
        max_withdrawal: $('#s-maxw', root).value,
        daily_withdrawal_limit_per_user: $('#s-daily-limit', root).value,
        max_pending_withdrawals_per_user: $('#s-max-pending', root).value,
        default_referrer_user_id: $('#s-def-referrer', root).value.trim(),
        require_verified_referrer: $('#s-req-ver-ref', root).checked,
        daily_bonus_coins: $('#s-daily-base', root).value,
        daily_streak_bonus_coins: $('#s-daily-streak', root).value,
        rank_bronze_min: $('#s-bmin', root).value,
        rank_bronze_bonus: $('#s-bbon', root).value,
        rank_silver_min: $('#s-smin', root).value,
        rank_silver_bonus: $('#s-sbon', root).value,
        rank_gold_min: $('#s-gmin', root).value,
        rank_gold_bonus: $('#s-gbon', root).value,
        bot_username: $('#s-uname', root).value.trim(),
        bot_mode: $('#s-mode', root).value,
        webhook_url: $('#s-webhook', root).value.trim(),
        miniapp_url: $('#s-miniapp', root).value.trim(),
        admin_telegram_id: $('#s-admintg', root).value.trim(),
        membership_recheck_minutes: $('#s-recheck', root).value,
        suspicious_burst_per_hour: $('#s-burst', root).value,
        admin_ip_allowlist: $('#s-allowlist', root).value.trim(),
        confirm_ip_allowlist: $('#s-confirm-ip', root).checked,
        restart,
      };
      const tok = $('#s-token', root).value.trim();
      if (tok) payload.bot_token = tok;
      return payload;
    }

    function showTestOutput(res) {
      const box = $('#s-test-out', root);
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="${res.tokenOk ? 'text-green' : 'text-red'}">${esc(res.tokenMessage)}</div>
        <div class="${res.channelOk ? 'text-green' : 'text-red'}">${esc(res.channelMessage)}</div>
      `;
    }

    async function saveAll(restart) {
      try {
        const res = await api('/api/settings', { method: 'POST', body: collectPayload(restart) });
        hasUnsavedChanges = false;
        toast(restart ? 'Settings saved & bot restarted' : 'Settings saved');
        if (res.testResult) showTestOutput(res.testResult);
        updateSidebarStatus(res.botStatus);
        if (restart) renderSettings(root);
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    form.addEventListener('submit', (e) => { e.preventDefault(); saveAll(false); });
    $('#s-start-btn', root).addEventListener('click', () => saveAll(true));

    $('#s-test-btn', root).addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/test', {
          method: 'POST',
          body: {
            bot_token: $('#s-token', root).value.trim(),
            channel_link: $('#s-channel', root).value.trim(),
            channel_id: $('#s-cid', root).value.trim(),
            required_channels: $('#s-extra-channels', root).value,
          },
        });
        showTestOutput(res);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#s-reconnect', root).addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/reconnect', { method: 'POST', body: {} });
        updateSidebarStatus(res.botStatus);
        toast('Bot reconnected');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#pw-form', root).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/auth/change-password', {
          method: 'POST',
          body: {
            current_password: $('#pw-curr', root).value,
            new_password: $('#pw-new', root).value,
          },
        });
        mustChangePassword = false;
        $('#password-banner').classList.add('hidden');
        toast('Password updated');
        $('#pw-curr', root).value = '';
        $('#pw-new', root).value = '';
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    const setupBtn = $('#tfa-setup-btn', root);
    if (setupBtn) {
      setupBtn.addEventListener('click', async () => {
        try {
          const setup = await api('/api/auth/2fa/setup', { method: 'POST', body: {} });
          openModal('Enable 2FA (Authenticator App)', `
            <p>Add this account to your authenticator app using the secret key or URI below:</p>
            <div class="form-group">
              <label>Manual Secret Key (Base32)</label>
              <div class="qr-link-box mono">${esc(setup.secret)}</div>
            </div>
            <div class="form-group">
              <label>otpauth:// URI</label>
              <div class="qr-link-box mono">${esc(setup.otpauthUri)}</div>
            </div>
            <div class="form-group">
              <label for="tfa-code">Enter 6-digit code to verify</label>
              <input id="tfa-code" type="text" inputmode="numeric" maxlength="6" placeholder="123456">
            </div>
            <div id="tfa-err" class="form-error hidden"></div>
            <div class="btn-row">
              <button id="tfa-verify-ok" class="btn btn-primary" type="button">Verify &amp; Enable</button>
              <button id="tfa-verify-no" class="btn btn-secondary" type="button">Cancel</button>
            </div>`, (box) => {
            $('#tfa-verify-no', box).addEventListener('click', closeModal);
            $('#tfa-verify-ok', box).addEventListener('click', async () => {
              try {
                const res = await api('/api/auth/2fa/enable', {
                  method: 'POST',
                  body: { code: $('#tfa-code', box).value.trim() },
                });
                closeModal();
                openModal('Save Your Backup Codes', `
                  <p>Store these one-time backup codes safely. Each code can only be used once:</p>
                  <div class="backup-codes-grid mono">
                    ${res.backupCodes.map((c) => `<div>${esc(c)}</div>`).join('')}
                  </div>
                  <button id="bcodes-done" class="btn btn-primary btn-full" type="button">I have saved them</button>`,
                  (bBox) => {
                    $('#bcodes-done', bBox).addEventListener('click', () => {
                      closeModal();
                      renderSettings(root);
                    });
                  });
              } catch (err) {
                $('#tfa-err', box).textContent = err.message;
                $('#tfa-err', box).classList.remove('hidden');
              }
            });
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }

    const disableBtn = $('#tfa-disable-btn', root);
    if (disableBtn) {
      disableBtn.addEventListener('click', () => {
        openModal('Disable 2FA', `
          <div class="form-group"><label for="tfa-dis-pw">Confirm Admin Password</label><input id="tfa-dis-pw" type="password"></div>
          <div id="tfa-dis-err" class="form-error hidden"></div>
          <div class="btn-row">
            <button id="tfa-dis-ok" class="btn btn-danger" type="button">Disable 2FA</button>
            <button id="tfa-dis-no" class="btn btn-secondary" type="button">Cancel</button>
          </div>`, (box) => {
          $('#tfa-dis-no', box).addEventListener('click', closeModal);
          $('#tfa-dis-ok', box).addEventListener('click', async () => {
            try {
              await api('/api/auth/2fa/disable', {
                method: 'POST',
                body: { current_password: $('#tfa-dis-pw', box).value },
              });
              closeModal();
              toast('2FA disabled');
              renderSettings(root);
            } catch (err) {
              $('#tfa-dis-err', box).textContent = err.message;
              $('#tfa-dis-err', box).classList.remove('hidden');
            }
          });
        });
      });
    }

    const regenBtn = $('#tfa-regen-btn', root);
    if (regenBtn) {
      regenBtn.addEventListener('click', () => {
        openModal('Regenerate Backup Codes', `
          <div class="form-group"><label for="tfa-reg-pw">Confirm Admin Password</label><input id="tfa-reg-pw" type="password"></div>
          <div id="tfa-reg-err" class="form-error hidden"></div>
          <div class="btn-row">
            <button id="tfa-reg-ok" class="btn btn-primary" type="button">Generate New Codes</button>
            <button id="tfa-reg-no" class="btn btn-secondary" type="button">Cancel</button>
          </div>`, (box) => {
          $('#tfa-reg-no', box).addEventListener('click', closeModal);
          $('#tfa-reg-ok', box).addEventListener('click', async () => {
            try {
              const res = await api('/api/auth/2fa/backup-codes', {
                method: 'POST',
                body: { current_password: $('#tfa-reg-pw', box).value },
              });
              closeModal();
              openModal('New Backup Codes', `
                <p>Previous backup codes are now invalid. Save these securely:</p>
                <div class="backup-codes-grid mono">${res.backupCodes.map((c) => `<div>${esc(c)}</div>`).join('')}</div>
                <button id="reg-done" class="btn btn-primary btn-full" type="button">Done</button>`,
                (bBox) => {
                  $('#reg-done', bBox).addEventListener('click', () => {
                    closeModal();
                    renderSettings(root);
                  });
                });
            } catch (err) {
              $('#tfa-reg-err', box).textContent = err.message;
              $('#tfa-reg-err', box).classList.remove('hidden');
            }
          });
        });
      });
    }
  }

  // ── Route: Help & Bot Content (EN / BN) ────────────────────────────────────
  async function renderContent(root) {
    let lang = 'en';

    const groups = [
      ['Onboarding', [
        ['text_welcome', 'Welcome message'],
        ['text_subscription_instructions', 'Subscription instructions'],
        ['text_not_joined', 'Not-joined message'],
      ]],
      ['Menus, Sharing & Withdrawals', [
        ['text_main_menu', 'Main menu text'],
        ['text_referral_instructions', 'Referral instructions'],
        ['text_share_caption', 'Referral share caption ({ref_link})'],
        ['text_wallet_info', 'Wallet information'],
        ['text_withdrawal_instructions', 'Withdrawal instructions'],
        ['text_withdrawal_daily_limit', 'Daily limit reached ({daily_limit}, {remaining_bdt})'],
        ['text_withdrawal_max_pending', 'Max pending reached ({pending_count}, {max_pending})'],
      ]],
      ['Gamification & Channel Marketplace', [
        ['text_daily_bonus_claimed', 'Daily bonus claimed ({bonus_coins}, {streak}, {longest_streak})'],
        ['text_daily_bonus_already', 'Daily bonus already claimed ({streak}, {longest_streak})'],
        ['text_rank_up', 'Rank up notification ({rank_label}, {referrals}, {bonus_line})'],
        ['text_leaderboard_intro', 'Leaderboard intro'],
        ['text_tasks_intro', 'Tasks & missions intro'],
        ['text_channel_tasks_intro', 'Channel Tasks intro ({reward_coins}, {retention_days})'],
        ['text_promote_intro', 'Promote Channel intro ({stars_per_join}, {min_users}, {max_users})'],
      ]],
      ['Help & Support', [
        ['text_help_intro', 'Help menu intro'],
        ['text_help_how_it_works', 'How it works'],
        ['text_help_how_to_earn', 'How to earn'],
        ['text_help_how_to_refer', 'How to refer'],
        ['text_help_commission', 'Commission explanation'],
        ['text_help_how_to_withdraw', 'How to withdraw'],
        ['text_help_min_withdrawal', 'Minimum withdrawal requirements'],
        ['text_help_contact_support', 'Contact support'],
      ]],
      ['System', [
        ['text_maintenance', 'Maintenance message'],
        ['text_blocked', 'Blocked user message'],
      ]],
    ];

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Bot Messages &amp; Content</h1>
        <button id="cnt-save-top" class="btn btn-primary" type="button">Save all changes</button>
      </div>
      <div class="tabs" id="cnt-lang-tabs">
        <button class="tab-btn active" data-lang="en" type="button">English (en)</button>
        <button class="tab-btn" data-lang="bn" type="button">বাংলা (bn)</button>
      </div>
      <div class="card">
        <div class="mono text-muted">{first_name} {reward} {reward_bdt} {commission} {example_commission} {min_withdrawal} {min_withdrawal_coins} {max_withdrawal} {coins_per_taka} {support} {bot_username} {channel}</div>
      </div>
      <form id="cnt-form"></form>
    `;

    async function loadLang() {
      const data = await api(`/api/content?lang=${lang}`);
      const texts = data.texts;
      $('#cnt-form', root).innerHTML = `
        ${groups.map(([title, fields]) => `
          <div class="card">
            <div class="card-title">${title} (${lang.toUpperCase()})</div>
            ${fields.map(([key, label]) => `
              <div class="form-group">
                <div class="btn-row">
                  <label for="txt-${key}">${label}</label>
                  <button class="btn btn-sm btn-secondary reset-txt" data-key="${key}" type="button">Reset to default</button>
                </div>
                <textarea id="txt-${key}" data-key="${key}" maxlength="3500">${esc(texts[key] || '')}</textarea>
              </div>`).join('')}
          </div>`).join('')}
        <button type="submit" class="btn btn-primary">Save all changes</button>
      `;

      $$('.reset-txt', root).forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const res = await api('/api/content/reset', {
              method: 'POST',
              body: { key: btn.dataset.key, lang },
            });
            $(`#txt-${btn.dataset.key}`, root).value = res.value;
            toast('Reset to default');
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
    }

    async function saveAll() {
      const payload = {};
      $$('textarea[data-key]', root).forEach((ta) => {
        payload[ta.dataset.key] = ta.value;
      });
      try {
        await api('/api/content', { method: 'POST', body: { lang, texts: payload } });
        toast(`Content (${lang.toUpperCase()}) saved`);
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    $$('#cnt-lang-tabs .tab-btn', root).forEach((btn) => {
      btn.addEventListener('click', () => {
        lang = btn.dataset.lang;
        $$('#cnt-lang-tabs .tab-btn', root).forEach((b) => b.classList.toggle('active', b.dataset.lang === lang));
        loadLang();
      });
    });

    $('#cnt-form', root).addEventListener('submit', (e) => { e.preventDefault(); saveAll(); });
    $('#cnt-save-top', root).addEventListener('click', saveAll);

    await loadLang();
  }

  // ── Route: Backup & Restore ────────────────────────────────────────────────
  async function renderBackups(root) {
    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Backup &amp; Restore</h1>
        <button id="bk-create" class="btn btn-primary" type="button">Create backup now</button>
      </div>
      <div class="card">
        <div class="card-title">Restore from .sqlite file</div>
        <div class="toolbar">
          <input id="bk-file" type="file" accept=".sqlite">
          <button id="bk-restore" class="btn btn-danger" type="button">Restore</button>
        </div>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Filename</th><th>Type</th><th>Size</th><th>Created</th><th></th></tr></thead>
            <tbody id="bk-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    async function load() {
      const d = await api('/api/backups');
      $('#bk-tbody', root).innerHTML = d.backups.length === 0 ? `<tr><td colspan="5" class="text-muted">No backups</td></tr>` : d.backups.map((b) => `
        <tr>
          <td class="mono">${esc(b.filename)}</td>
          <td>${esc(b.type)}</td>
          <td>${formatBytes(b.size)}</td>
          <td>${formatDate(b.created_at)}</td>
          <td><a class="btn btn-sm btn-secondary" href="/api/backups/${encodeURIComponent(b.filename)}">Download</a></td>
        </tr>`).join('');
    }

    $('#bk-create', root).addEventListener('click', async () => {
      try {
        await api('/api/backups', { method: 'POST', body: {} });
        toast('Backup created');
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#bk-restore', root).addEventListener('click', async () => {
      const file = $('#bk-file', root).files[0];
      if (!file) { toast('Select a .sqlite file first', 'error'); return; }
      try {
        const buf = await file.arrayBuffer();
        const res = await api('/api/backups/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
          raw: true,
        });
        updateSidebarStatus(res.botStatus);
        toast('Database restored');
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    await load();
  }

  // ── Route: Activity Logs ───────────────────────────────────────────────────
  async function renderLogs(root) {
    let category = 'all';
    let page = 1;
    const cats = [
      ['all', 'All'],
      ['payments', 'Payments'],
      ['wallet', 'Wallet adjustments'],
      ['users', 'Users'],
      ['stars', 'Stars & Campaigns'],
      ['settings', 'Settings'],
      ['content', 'Content'],
      ['logins', 'Logins'],
      ['backups', 'Backups'],
    ];

    root.innerHTML = `
      <div class="page-header"><h1 class="page-title">Activity Logs</h1></div>
      <div class="tabs" id="log-tabs"></div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Details</th><th>IP</th></tr></thead>
            <tbody id="log-tbody"></tbody>
          </table>
        </div>
        <div id="log-pager" class="pagination"></div>
      </div>
    `;

    async function load() {
      $('#log-tabs', root).innerHTML = cats
        .map(([k, label]) => `<button class="tab-btn ${category === k ? 'active' : ''}" data-cat="${k}" type="button">${label}</button>`)
        .join('');
      $$('#log-tabs .tab-btn', root).forEach((b) => {
        b.addEventListener('click', () => { category = b.dataset.cat; page = 1; load(); });
      });

      const d = await api(`/api/logs?category=${category}&page=${page}`);
      $('#log-tbody', root).innerHTML = d.rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No logs</td></tr>` : d.rows.map((l) => `
        <tr>
          <td>${formatDate(l.created_at)}</td>
          <td class="mono">${esc(l.action)}</td>
          <td class="mono">${esc(l.target || '—')}</td>
          <td class="mono">${esc(l.details || '—')}</td>
          <td class="mono">${esc(l.ip || '—')}</td>
        </tr>`).join('');

      $('#log-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="log-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="log-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#log-p', root).addEventListener('click', () => { page--; load(); });
      $('#log-n', root).addEventListener('click', () => { page++; load(); });
    }

    await load();
  }

  // ── Route: Promoted Campaigns ──────────────────────────────────────────────
  async function renderCampaigns(root) {
    let status = '';
    let search = '';
    let page = 1;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Promoted Channel Campaigns</h1>
        <a href="#/stars-settings" class="btn btn-secondary">Stars Pricing Settings</a>
      </div>
      <div class="tabs" id="cmp-tabs">
        <button class="tab-btn active" data-st="" type="button">All</button>
        <button class="tab-btn" data-st="pending_review" type="button">Pending Review</button>
        <button class="tab-btn" data-st="active" type="button">Active</button>
        <button class="tab-btn" data-st="paused" type="button">Paused</button>
        <button class="tab-btn" data-st="completed" type="button">Completed</button>
        <button class="tab-btn" data-st="flagged" type="button">Flagged</button>
        <button class="tab-btn" data-st="rejected" type="button">Rejected</button>
        <button class="tab-btn" data-st="cancelled" type="button">Cancelled</button>
      </div>
      <div class="toolbar">
        <input id="cmp-search" type="text" placeholder="Search channel, order ID, owner ID">
        <button id="cmp-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>#</th><th>Channel</th><th>Owner</th><th>Joins Progress</th><th>Stars Paid</th><th>Reward/Join</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody id="cmp-tbody"></tbody>
          </table>
        </div>
        <div id="cmp-pager" class="pagination"></div>
      </div>
    `;

    function openJoinsModal(campaignId) {
      openModal(`Campaign #${campaignId} · Join History`, `<div class="text-muted">Loading joins...</div>`, async (box) => {
        const modalBox = box.closest('.modal-box');
        if (modalBox) modalBox.classList.add('modal-wide');
        try {
          const d = await api(`/api/campaigns/${campaignId}/joins`);
          box.innerHTML = `
            <p class="text-muted">${esc(d.campaign.channel_title || d.campaign.channel_username || d.campaign.channel_id)} · ${d.campaign.delivered_joins}/${d.campaign.target_joins} delivered (${d.total} total join rows)</p>
            <div class="table-wrap">
              <table>
                <thead><tr><th>User</th><th>Reward</th><th>Status</th><th>Verified</th><th>Note</th><th>Action</th></tr></thead>
                <tbody>
                  ${d.rows.length === 0 ? `<tr><td colspan="6" class="text-muted">No joins yet</td></tr>` : d.rows.map((j) => `
                    <tr>
                      <td><a href="#/users/${j.user_id}">${userLabel(j)}</a> ${j.is_flagged ? statusBadge('flagged') : ''}</td>
                      <td class="text-yellow">${formatCoins(j.reward_units)} 🪙</td>
                      <td>${statusBadge(j.status)}</td>
                      <td>${formatDate(j.verified_at)}</td>
                      <td class="text-muted">${esc(j.note || '—')}</td>
                      <td>${j.status === 'joined' ? `<button class="btn btn-sm btn-danger cmp-rev-join" data-jid="${j.id}" type="button">Reverse &amp; Free Slot</button>` : '—'}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>`;
          $$('.cmp-rev-join', box).forEach((btn) => {
            btn.addEventListener('click', async () => {
              try {
                await api(`/api/campaigns/joins/${btn.dataset.jid}/reverse`, {
                  method: 'POST',
                  body: { reason: 'Reversed by administrator from Campaign Joins' },
                });
                toast('Join reversed & replacement slot freed');
                openJoinsModal(campaignId);
                load();
              } catch (err) {
                toast(err.message, 'error');
              }
            });
          });
        } catch (err) {
          box.innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
        }
      });
    }

    async function runCampaignAction(id, action, reason = '') {
      try {
        await api(`/api/campaigns/${id}/action`, {
          method: 'POST',
          body: { action, reason },
        });
        toast(`Campaign #${id}: ${action}`);
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    async function load() {
      const d = await api(
        `/api/campaigns?status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}&page=${page}`
      );
      const tbody = $('#cmp-tbody', root);
      tbody.innerHTML = d.rows.length === 0
        ? `<tr><td colspan="8">${emptyStateHtml('No campaigns found', 'Channel promotion campaigns paid with Stars appear here.')}</td></tr>`
        : d.rows.map((c) => {
            const pct = Math.min(100, Math.round((Number(c.delivered_joins || 0) / Math.max(1, Number(c.target_joins || 1))) * 100));
            const btns = [`<button class="btn btn-sm btn-secondary cmp-joins" data-id="${c.id}" type="button">Joins</button>`];
            if (c.status === 'pending_review') {
              btns.push(`<button class="btn btn-sm btn-success cmp-act" data-id="${c.id}" data-act="approve" type="button">Approve</button>`);
              btns.push(`<button class="btn btn-sm btn-danger cmp-act-reason" data-id="${c.id}" data-act="reject" type="button">Reject</button>`);
            } else if (c.status === 'active') {
              btns.push(`<button class="btn btn-sm btn-secondary cmp-act" data-id="${c.id}" data-act="pause" type="button">Pause</button>`);
              btns.push(`<button class="btn btn-sm btn-danger cmp-act-reason" data-id="${c.id}" data-act="flag" type="button">Flag</button>`);
              btns.push(`<button class="btn btn-sm btn-danger cmp-act-reason" data-id="${c.id}" data-act="cancel" type="button">Cancel</button>`);
            } else if (c.status === 'paused' || c.status === 'flagged') {
              btns.push(`<button class="btn btn-sm btn-success cmp-act" data-id="${c.id}" data-act="resume" type="button">Resume</button>`);
              btns.push(`<button class="btn btn-sm btn-danger cmp-act-reason" data-id="${c.id}" data-act="cancel" type="button">Cancel</button>`);
            }
            return `
              <tr>
                <td>#${c.id}<div class="mono text-muted">${esc(c.order_id || '')}</div></td>
                <td>
                  <strong>${esc(c.channel_title || c.channel_username || c.channel_id)}</strong>
                  <div class="mono text-muted">${esc(c.channel_username || c.channel_id)}</div>
                </td>
                <td><a href="#/users/${c.owner_user_id}">${esc(c.owner_first_name || '')} ${c.owner_username ? '@' + esc(c.owner_username) : c.owner_user_id}</a></td>
                <td>
                  <div><strong>${c.delivered_joins}</strong> / ${c.target_joins} <span class="text-muted">(${c.left_count || 0} left · ${c.replacement_slots || 0} repl.)</span></div>
                  <div class="progress-track"><div class="progress-fill" data-pct="${pct}"></div></div>
                </td>
                <td class="text-accent">${c.stars_paid} ⭐</td>
                <td class="text-yellow">${formatCoins(c.reward_units_per_join)} 🪙</td>
                <td>${statusBadge(c.status)}${c.flagged_reason ? `<div class="text-red">${esc(c.flagged_reason)}</div>` : ''}</td>
                <td><div class="btn-row">${btns.join('')}</div></td>
              </tr>`;
          }).join('');

      $$('.progress-fill', tbody).forEach((el) => {
        el.style.setProperty('--prog-w', `${el.dataset.pct || 0}%`);
      });
      $$('.cmp-joins', tbody).forEach((btn) => {
        btn.addEventListener('click', () => openJoinsModal(Number(btn.dataset.id)));
      });
      $$('.cmp-act', tbody).forEach((btn) => {
        btn.addEventListener('click', () => runCampaignAction(Number(btn.dataset.id), btn.dataset.act));
      });
      $$('.cmp-act-reason', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          const act = btn.dataset.act;
          openModal(`${act.toUpperCase()} Campaign #${btn.dataset.id}`, `
            <div class="form-group"><label for="cmp-r">Reason / Note</label><input id="cmp-r" type="text" placeholder="Optional note"></div>
            <div class="btn-row"><button id="cmp-ok" class="btn btn-danger" type="button">Confirm</button><button id="cmp-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#cmp-no', box).addEventListener('click', closeModal);
              $('#cmp-ok', box).addEventListener('click', async () => {
                closeModal();
                await runCampaignAction(Number(btn.dataset.id), act, $('#cmp-r', box).value.trim());
              });
            });
        });
      });

      $('#cmp-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="cmp-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="cmp-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#cmp-p', root).addEventListener('click', () => { page--; load(); });
      $('#cmp-n', root).addEventListener('click', () => { page++; load(); });
    }

    $$('#cmp-tabs .tab-btn', root).forEach((btn) => {
      btn.addEventListener('click', () => {
        status = btn.dataset.st;
        page = 1;
        $$('#cmp-tabs .tab-btn', root).forEach((b) => b.classList.toggle('active', b.dataset.st === status));
        load();
      });
    });
    $('#cmp-go', root).addEventListener('click', () => { search = $('#cmp-search', root).value.trim(); page = 1; load(); });
    $('#cmp-search', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { search = $('#cmp-search', root).value.trim(); page = 1; load(); } });
    await load();
  }

  // ── Route: Stars Orders ────────────────────────────────────────────────────
  async function renderStarsOrders(root) {
    let status = '';
    let search = '';
    let page = 1;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Telegram Stars Orders</h1>
        <a href="/api/export/stars-orders" class="btn btn-secondary">Export Stars CSV</a>
      </div>
      <div class="tabs" id="so-tabs">
        <button class="tab-btn active" data-st="" type="button">All</button>
        <button class="tab-btn" data-st="paid" type="button">Paid</button>
        <button class="tab-btn" data-st="paid_needs_attention" type="button">Needs Attention</button>
        <button class="tab-btn" data-st="created" type="button">Unpaid / Created</button>
        <button class="tab-btn" data-st="refunded" type="button">Refunded</button>
      </div>
      <div class="toolbar">
        <input id="so-search" type="text" placeholder="Search order ID, channel, charge ID, owner ID">
        <button id="so-go" class="btn btn-secondary" type="button">Search</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Order ID</th><th>Owner</th><th>Channel</th><th>Stars</th><th>Delivered</th><th>Charge ID</th><th>Status</th><th>Date</th><th>Action</th></tr>
            </thead>
            <tbody id="so-tbody"></tbody>
          </table>
        </div>
        <div id="so-pager" class="pagination"></div>
      </div>
    `;

    async function load() {
      const d = await api(
        `/api/stars/orders?status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}&page=${page}`
      );
      const tbody = $('#so-tbody', root);
      tbody.innerHTML = d.rows.length === 0
        ? `<tr><td colspan="9">${emptyStateHtml('No Stars orders yet', 'Orders from Telegram Stars invoices appear here.')}</td></tr>`
        : d.rows.map((o) => {
            const canRefund = (o.status === 'paid' || o.status === 'paid_needs_attention') && Number(o.delivered_joins || 0) === 0;
            return `
              <tr>
                <td class="mono">${esc(o.order_id)}</td>
                <td><a href="#/users/${o.owner_user_id}">${esc(o.owner_first_name || '')} ${o.owner_username ? '@' + esc(o.owner_username) : o.owner_user_id}</a></td>
                <td>${esc(o.channel_username || o.channel_id)}</td>
                <td class="text-accent"><strong>${o.stars_amount} ⭐</strong></td>
                <td>${o.delivered_joins || 0} / ${o.target_joins}</td>
                <td class="mono text-muted">${esc(o.telegram_payment_charge_id || '—')}</td>
                <td>${statusBadge(o.status)}${o.error_note ? `<div class="text-red">${esc(o.error_note)}</div>` : ''}</td>
                <td>${formatDate(o.paid_at || o.created_at)}</td>
                <td>${canRefund ? `<button class="btn btn-sm btn-danger so-refund" data-oid="${esc(o.order_id)}" data-stars="${o.stars_amount}" type="button">Refund Stars</button>` : '—'}</td>
              </tr>`;
          }).join('');

      $$('.so-refund', tbody).forEach((btn) => {
        btn.addEventListener('click', () => {
          const oid = btn.dataset.oid;
          openModal(`Refund Stars Order ${oid}`, `
            <p>Refund <strong>${btn.dataset.stars} ⭐</strong> via Telegram <code>refundStarPayment</code>? Only allowed when 0 joins have been delivered.</p>
            <div class="form-group"><label for="so-ref-reason">Reason</label><input id="so-ref-reason" type="text" value="Admin 0-join refund"></div>
            <div id="so-ref-err" class="form-error hidden"></div>
            <div class="btn-row"><button id="so-ref-ok" class="btn btn-danger" type="button">Confirm Refund</button><button id="so-ref-no" class="btn btn-secondary" type="button">Cancel</button></div>`,
            (box) => {
              $('#so-ref-no', box).addEventListener('click', closeModal);
              $('#so-ref-ok', box).addEventListener('click', async () => {
                try {
                  await api(`/api/stars/orders/${encodeURIComponent(oid)}/refund`, {
                    method: 'POST',
                    body: { reason: $('#so-ref-reason', box).value.trim() },
                  });
                  closeModal();
                  toast('Stars order refunded');
                  load();
                } catch (err) {
                  $('#so-ref-err', box).textContent = err.message;
                  $('#so-ref-err', box).classList.remove('hidden');
                }
              });
            });
        });
      });

      $('#so-pager', root).innerHTML = `<span>Page ${d.page} of ${d.totalPages} (${d.total})</span><div class="btn-row"><button id="so-p" class="btn btn-sm btn-secondary" ${d.page <= 1 ? 'disabled' : ''}>Prev</button><button id="so-n" class="btn btn-sm btn-secondary" ${d.page >= d.totalPages ? 'disabled' : ''}>Next</button></div>`;
      $('#so-p', root).addEventListener('click', () => { page--; load(); });
      $('#so-n', root).addEventListener('click', () => { page++; load(); });
    }

    $$('#so-tabs .tab-btn', root).forEach((btn) => {
      btn.addEventListener('click', () => {
        status = btn.dataset.st;
        page = 1;
        $$('#so-tabs .tab-btn', root).forEach((b) => b.classList.toggle('active', b.dataset.st === status));
        load();
      });
    });
    $('#so-go', root).addEventListener('click', () => { search = $('#so-search', root).value.trim(); page = 1; load(); });
    $('#so-search', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { search = $('#so-search', root).value.trim(); page = 1; load(); } });
    await load();
  }

  // ── Route: Stars Settings ──────────────────────────────────────────────────
  async function renderStarsSettings(root) {
    const d = await api('/api/stars/settings');
    const s = d.settings;

    root.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Telegram Stars Promotion Settings</h1>
        <a href="#/campaigns" class="btn btn-secondary">View Campaigns</a>
      </div>
      <form id="ss-form">
        <div class="card">
          <div class="card-title">Pricing, Rewards &amp; Limits</div>
          <div class="switch-row">
            <input id="ss-enabled" type="checkbox" ${s.stars_enabled ? 'checked' : ''}>
            <label for="ss-enabled">Enable Telegram Stars Channel Promotion Marketplace</label>
          </div>
          <div class="form-grid-3">
            <div class="form-group"><label for="ss-spj">Stars per join (⭐)</label><input id="ss-spj" type="number" step="0.01" min="0.01" value="${s.stars_per_join}"></div>
            <div class="form-group"><label for="ss-rcpj">User reward coins per join (🪙)</label><input id="ss-rcpj" type="number" step="0.0001" min="0" value="${s.reward_coins_per_join}"></div>
            <div class="form-group"><label for="ss-rate-bdt">Est. BDT value per 1 Star (৳)</label><input id="ss-rate-bdt" type="number" step="0.01" min="0.01" value="${s.stars_to_taka_estimate}"></div>
            <div class="form-group"><label for="ss-minu">Minimum joins per campaign</label><input id="ss-minu" type="number" step="1" min="1" value="${s.min_users}"></div>
            <div class="form-group"><label for="ss-maxu">Maximum joins per campaign</label><input id="ss-maxu" type="number" step="1" min="1" value="${s.max_users}"></div>
            <div class="form-group"><label for="ss-ret">Retention hold check (days, 0 = off)</label><input id="ss-ret" type="number" step="1" min="0" max="90" value="${s.retention_days}"></div>
            <div class="form-group"><label for="ss-cap">Daily channel task cap per user (0 = off)</label><input id="ss-cap" type="number" step="1" min="0" max="500" value="${s.daily_channel_task_cap}"></div>
            <div class="form-group">
              <label>&nbsp;</label>
              <div class="switch-row">
                <input id="ss-approve" type="checkbox" ${s.require_campaign_approval ? 'checked' : ''}>
                <label for="ss-approve">Require admin approval after Stars payment</label>
              </div>
            </div>
          </div>
          <div id="ss-margin-hint" class="alert-banner alert-promo"></div>
          <div class="form-group">
            <label for="ss-pkgs">Preset Packages JSON (array of {"joins": number, "discount_pct": number})</label>
            <textarea id="ss-pkgs">${esc(JSON.stringify(s.stars_packages || [], null, 2))}</textarea>
          </div>
          <button type="submit" class="btn btn-primary">Save Stars Settings</button>
        </div>
      </form>
    `;

    function updateMarginHint() {
      const spj = Number($('#ss-spj', root).value || 0);
      const rcpj = Number($('#ss-rcpj', root).value || 0);
      const starBdt = Number($('#ss-rate-bdt', root).value || 1.8);
      const coinsPerTaka = Number(s.coins_per_taka || s.coins_per_rupee || 100);
      const revBdt = spj * starBdt;
      const costBdt = rcpj / Math.max(1, coinsPerTaka);
      const netBdt = revBdt - costBdt;
      const marginPct = revBdt > 0 ? Math.round((netBdt / revBdt) * 100) : 0;
      $('#ss-margin-hint', root).textContent = `Est. economics per join: Revenue ${spj} ⭐ (~৳${revBdt.toFixed(2)}) − User Payout ${rcpj} 🪙 (~৳${costBdt.toFixed(2)}) = Net ৳${netBdt.toFixed(2)} (${marginPct}% margin)`;
    }

    ['#ss-spj', '#ss-rcpj', '#ss-rate-bdt'].forEach((id) => {
      $(id, root).addEventListener('input', updateMarginHint);
    });
    updateMarginHint();

    $('#ss-form', root).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/stars/settings', {
          method: 'POST',
          body: {
            stars_enabled: $('#ss-enabled', root).checked,
            stars_per_join: Number($('#ss-spj', root).value),
            reward_coins_per_join: Number($('#ss-rcpj', root).value),
            stars_to_taka_estimate: Number($('#ss-rate-bdt', root).value),
            min_users: Number($('#ss-minu', root).value),
            max_users: Number($('#ss-maxu', root).value),
            retention_days: Number($('#ss-ret', root).value),
            daily_channel_task_cap: Number($('#ss-cap', root).value),
            require_campaign_approval: $('#ss-approve', root).checked,
            stars_packages: $('#ss-pkgs', root).value,
          },
        });
        toast('Stars marketplace settings saved');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // ── Router ─────────────────────────────────────────────────────────────────
  async function renderRoute() {
    const hash = location.hash || '#/dashboard';
    const path = hash.replace(/^#\/?/, '').split('?')[0];
    const parts = path.split('/').filter(Boolean);
    const route = parts[0] || 'dashboard';

    $$('.nav-item').forEach((a) => {
      a.classList.toggle('active', a.dataset.route === route);
    });

    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.add('hidden');

    const root = $('#page-root');
    try {
      if (route === 'dashboard') await renderDashboard(root);
      else if (route === 'users' && parts[1]) await renderUserProfile(root, parts[1]);
      else if (route === 'users') await renderUsers(root);
      else if (route === 'referrals') await renderReferrals(root);
      else if (route === 'payments') await renderPayments(root);
      else if (route === 'broadcast') await renderBroadcast(root);
      else if (route === 'promos') await renderPromos(root);
      else if (route === 'tasks') await renderTasks(root);
      else if (route === 'campaigns') await renderCampaigns(root);
      else if (route === 'stars-orders') await renderStarsOrders(root);
      else if (route === 'stars-settings') await renderStarsSettings(root);
      else if (route === 'reports') await renderReports(root);
      else if (route === 'settings') await renderSettings(root);
      else if (route === 'content') await renderContent(root);
      else if (route === 'backups') await renderBackups(root);
      else if (route === 'logs') await renderLogs(root);
      else await renderDashboard(root);
    } catch (err) {
      root.innerHTML = `<div class="alert-banner alert-danger">${esc(err.message)}</div>`;
    }
  }

  // ── Init & Global Events ───────────────────────────────────────────────────
  window.addEventListener('beforeunload', (e) => {
    if (hasUnsavedChanges) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  window.addEventListener('hashchange', () => {
    if (hasUnsavedChanges) {
      hasUnsavedChanges = false;
    }
    renderRoute();
  });

  $$('.theme-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', toggleTheme);
  });

  $('#menu-toggle').addEventListener('click', () => {
    $('#sidebar').classList.toggle('open');
    $('#sidebar-backdrop').classList.toggle('hidden');
  });
  $('#sidebar-backdrop').addEventListener('click', () => {
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.add('hidden');
  });

  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('#modal-overlay')) closeModal();
  });

  $('#login-back-btn').addEventListener('click', () => setLoginStep('password'));

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#login-error');
    errEl.classList.add('hidden');
    try {
      let res;
      if (pending2faMode) {
        res = await api('/api/auth/login-2fa', {
          method: 'POST',
          body: { code: $('#login-totp').value.trim() },
        });
      } else {
        res = await api('/api/auth/login', {
          method: 'POST',
          body: { password: $('#login-password').value },
        });
        if (res.requires2fa) {
          setLoginStep('2fa');
          return;
        }
      }
      csrfToken = res.csrfToken;
      mustChangePassword = res.mustChangePassword;
      const status = await api('/api/auth/status');
      updateSidebarStatus(status.botStatus, status.openPaymentsCount);
      showApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#logout-btn').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } catch (_) {
      // ignore
    }
    csrfToken = '';
    showLogin();
  });

  (async function boot() {
    try {
      const status = await api('/api/auth/status');
      if (status.authenticated) {
        csrfToken = status.csrfToken;
        mustChangePassword = status.mustChangePassword;
        updateSidebarStatus(status.botStatus, status.openPaymentsCount);
        showApp();
      } else {
        showLogin(Boolean(status.pending2fa));
      }
    } catch (_) {
      showLogin();
    }
  })();
})();
