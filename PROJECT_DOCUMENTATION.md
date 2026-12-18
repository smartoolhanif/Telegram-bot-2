# PROJECT_DOCUMENTATION.md

> **Complete Technical Handover & Architecture Guide**
> Project: `telegram-refer-earn-bot` (Telegram Refer & Earn Bot with Configurable Admin Panel)
> Runtime: Node.js (`>=18.17.0`, running on Node 22) · Express 5 · Telegraf 4 · SQLite (`better-sqlite3`) · Vanilla HTML/CSS/JS SPA
> Currency & Payouts: **Bangladesh Taka (`৳` / BDT / Poisha)** · **bKash**, **Nagad** & **Rocket** (with legacy `upi_id` schema compatibility)

---

## 1. Project Overview

### 1.1 Purpose & Core Features

This application is a **Telegram Refer & Earn bot**, **Telegram Mini App (`/app`)**, and **web-based Admin Control Panel**. It enables Telegram users to earn digital coins for referring friends (after mandatory Telegram channel verification), claim daily check-in streak rewards, complete tasks/missions, climb ranks & leaderboards, receive single-level lifetime commissions on their direct referrals' earnings, and request cash withdrawals via **bKash**, **Nagad**, or **Rocket** denominated in **Bangladesh Taka (`৳` / BDT)**.

Key implemented capabilities:

- **Telegram Bot (`bot/`)**:
  - Bilingual **English (`en`) & Bangla (`bn`)** interface with an inline `🌐 বাংলা / English` switcher and `/lang` command, backed by dual-language admin-editable templates.
  - Inline-keyboard interactive navigation (`Refer & Earn`, `Wallet`, `Payment Request`, `Daily Bonus`, `Tasks`, `Leaderboard`, `My Referrals`, `Help & Support`, `Language`, plus optional `📱 Open App` Mini App WebApp button when `miniapp_url` is configured).
  - Deep-link referral attribution (`/start r<code>`, `/start ref_<code>`, `/start <code>`) extracted reliably via `extractStartPayloadFromContext(ctx)` inside `bot.use()`, with self-referral, cycle prevention, official admin referrer support (`ensureOfficialReferrerUser`), and structured diagnostics (`referral_logs`).
  - Strict multi-channel subscription gate (`services/channelCheck.js`) verifying **ALL** configured channels/groups (`channel_username` + `required_channels_json`) via `getChatMember` with explicit error surfacing (`channel_warnings`), configurable recheck intervals (`membership_recheck_minutes`), and enforcement across referrals, daily bonus, tasks, channel tasks, and withdrawals.
  - Reward distribution on verified onboarding: configurable direct referral reward (`referral_reward`) multiplied by any active promo event (`promo_events`), single-level lifetime commission (`commission_percent`), and automatic Rank-Up (`Bronze`, `Silver`, `Gold`) bonus payouts.
  - Gamification: UTC+6 (Bangladesh Standard Time) **Daily Bonus Check-In** with streak growth (`daily_claims`), 60s-cached **Monthly / All-Time Leaderboard**, **Tasks & Missions** (`channel` membership verified or `link` tasks), **Promoted Channel Tasks** (paid in coins via Stars marketplace), and **My Referrals** (showing Confirmed vs Pending) + **Transaction History**.
  - **Telegram Stars (`XTR`) Channel Promotion Marketplace** (`services/stars.js`): channel owners pay Telegram Stars (`currency: 'XTR'`, `provider_token: ''`) via `replyWithInvoice` or Mini App `createInvoiceLink` + `openInvoice` to get verified joins for public channels/supergroups; users earn coins per verified join with atomic caps, 1 reward per user per channel ever, daily caps, background 15-minute retention clawbacks + debt/flagging, and 0-join `refundStarPayment` support.
  - Two-step **bKash / Nagad / Rocket** payment method setup and Bangladeshi 11-digit mobile number validation (`01[3-9]\d{8}`, normalizing `+880`/`880` prefixes).
  - Withdrawal workflow with preset Taka tiers, max withdrawal, custom whole-Taka entry, 10-minute confirmation token, daily Taka & max-pending limits, coin reservation on submit, user cancellation while `pending`, and withdrawal history.

- **Telegram Mini App (`public/miniapp/` + `miniapp/routes.js`)**:
  - Served at `/app` with isolated API at `/api/miniapp/*` using official self-hosted `telegram-web-app.js` under strict `script-src 'self'; style-src 'self'` CSP.
  - Authenticated strictly via `Authorization: tma <initData>` HMAC-SHA256 verification (`WebAppData` key) with 24-hour `auth_date` window and per-user rate limiting.
  - Mobile-first bottom-tab SPA (`Home`, `Earn`, `Promote`, `Wallet`, `History`) with Telegram theme variable integration, `BackButton`, `HapticFeedback`, multi-channel gate + error banners, daily check-in, promoted channel tasks, Stars invoice promotion & campaign management, leaderboard, Confirmed vs Pending referrals, bKash/Nagad/Rocket setup, withdrawals, and `EN / বাংলা` toggle.

- **Web Admin Panel (`public/` + `admin/`)**:
  - Password + optional **RFC 6238 TOTP 2FA** (with single-use backup codes & CLI reset `scripts/reset-2fa.js`) and optional **IP Allowlist** (`admin_ip_allowlist`).
  - Modern design-token CSS UI with **Dark / Light mode** toggle (`localStorage` + `prefers-color-scheme`), mobile slide-in drawer, accessible focus-trapped modals, skeleton loaders, and SVG empty states.
  - **Dashboard**: Active promo banner, channel verification warning banners (`channel_warnings`), `paid_needs_attention` Stars alert, KPI cards (including Stars earned & active campaigns), 14-day interactive bar chart, awaiting-action withdrawals table, newest-users table.
  - **Users & User Profile**: Search/filter pagination (`all`, `active7d`, `verified`, `unverified`, `flagged`, `blocked`), copyable referral link, `is_flagged` & `debt_units` alerts, CSV export, admin notes & tags, ledger consistency verification, manual coin adjustments, block/unblock user.
  - **Referrals**: Official Admin Referral Link card (backed by a real verified user), Overview & Top 10 referrers (Confirmed + Pending), Relationships (with rejection reasons & CSV export), Referral Tree, Rewards, Commissions, Suspicious Activity, and **Diagnostics & Logs** (`referral_logs`).
  - **Payments**: Tabbed withdrawal queue, search, filtered CSV export, single & **Bulk Approve** / **Bulk Reject & Refund** actions, `Mark paid` (`TrxID`), `Edit ref`, plus Telegram push notifications.
  - **Stars Marketplace (`#/campaigns`, `#/stars-orders`, `#/stars-settings`)**: Approve/reject/pause/resume/cancel/flag promoted channel campaigns, inspect & manually reverse campaign joins, inspect Stars orders & issue 0-join `refundStarPayment` refunds, export `stars-orders` CSV, and configure Stars pricing, package tiers, daily caps & retention days.
  - **Broadcast (`#/broadcast`)**: Audience-targeted (`all`, `verified`, `unverified`, `active7d`, `has_withdrawn`, `min_referrals`) throttled (~25 msg/s) Telegram broadcasts with 429 retry, `bot_blocked` tracking, and test-send to Admin Telegram ID.
  - **Promo Events (`#/promos`)**: Scheduled referral multiplier campaigns (`1.5x`, `2x`, etc.).
  - **Tasks (`#/tasks`)**: Create/edit/toggle/delete bilingual `channel` and `link` tasks with completion tracking.
  - **Reports (`#/reports`)**: 7/30/90-day & custom date-range financial/growth analytics (including Stars earned & channel task coins) + CSV exports.
  - **Bot Settings**: Encrypted bot token, primary + multi-channel required list (`required_channels_json`), default referrer & verified-referrer gate, Mini App URL, limits (`daily_withdrawal_limit_per_user`, `max_pending_withdrawals_per_user`), daily bonus & rank configs, IP allowlist, TOTP 2FA setup, password change.
  - **Help Content**: Dual-language (**English & Bangla**) live editor for all 27 bot message templates with per-field reset.
  - **Backup & Restore**: Manual & auto `.sqlite` hot backups, download, and validated restore (preserving backward compatibility with legacy backups).
  - **Activity Logs**: Filterable immutable audit trail across all categories (including `stars`).

### 1.2 Technologies, Frameworks & Libraries

| Layer | Technology / Package | Version | Purpose |
|---|---|---|---|
| Runtime | Node.js | `>=18.17.0` (tested on `v22.24.0`) | CommonJS (`'use strict'`) server runtime |
| HTTP Server | `express` | `^5.1.0` | REST API, static hosting, webhook endpoint |
| Sessions | `express-session` | `^1.18.1` | Cookie-based admin sessions via custom `SQLiteSessionStore` |
| Auth Hashing | `bcryptjs` | `^2.4.3` | Pure-JS bcrypt password hashing (cost 12) |
| Database | `better-sqlite3` | `^11.0.0` | Synchronous embedded SQLite3 with WAL mode & `BEGIN IMMEDIATE` transactions |
| Telegram SDK | `telegraf` | `^4.16.3` | Telegram Bot API client (polling & webhook) |
| Frontend | Vanilla HTML5 / CSS3 / ES6+ IIFE | N/A | Zero-build hash-routed SPA in `public/` |
| Cryptography | Node built-in `crypto` | Built-in | AES-256-GCM secret encryption, CSPRNG tokens & keys |

### 1.3 Overall Application Architecture

The application runs as a **single Node.js process** (`server.js`) hosting both the Express HTTP server (serving the admin SPA + `/api/*` + `/telegram/webhook` + `/healthz`) and the `BotManager` (running Telegraf polling or webhook handling) against a single shared SQLite database (`data/bot.sqlite`).

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         Single Node.js Process                          │
│                             (server.js)                                 │
│                                                                         │
│  ┌──────────────────────────────┐    ┌───────────────────────────────┐  │
│  │     Express 5 HTTP Server    │    │          BotManager           │  │
│  │  (0.0.0.0:3000)              │    │         (bot/index.js)        │  │
│  │                              │    │                               │  │
│  │  • GET  / (public/ SPA)      │    │  • Polling (telegraf.launch)  │  │
│  │  • GET  /healthz             │    │  • Webhook (/telegram/webhook)│  │
│  │  • POST /telegram/webhook ───┼───►│  • bot/handlers.js            │  │
│  │  • /api/* (admin/routes.js)  │◄───┼──• notifyUser()               │  │
│  │    └─ admin/auth.js          │    │  • bot/referral.js            │  │
│  └──────────────┬───────────────┘    └───────────────┬───────────────┘  │
│                 │                                    │                  │
│                 ▼                                    ▼                  │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                     Shared Domain Services                        │  │
│  │  services/settings.js · services/money.js · services/ledger.js    │  │
│  │  services/withdrawals.js · services/secrets.js · services/audit.js│  │
│  │  services/backup.js                                               │  │
│  └──────────────────────────────┬────────────────────────────────────┘  │
│                                 │                                       │
│                                 ▼                                       │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │               SQLite Database (database/db.js)                    │  │
│  │   data/bot.sqlite (WAL mode, FK ON, BEGIN IMMEDIATE, triggers)    │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Complete Folder & File Structure

```
/
├── .env.example                 # Environment variable template (PORT=3000)
├── .gitignore                   # Ignores node_modules/, data/, .DS_Store, *.log
├── README.md                    # Original repository documentation (note: pre-BDT update)
├── MINIAPP_SETUP.md             # Telegram Mini App & BotFather Menu Button setup guide
├── package.json                 # npm manifest, scripts (dev, start, build, lint, test, reset-password, reset-2fa)
├── railway.json                 # Railway deployment config (startCommand, /healthz)
├── server.js                    # MAIN ENTRY POINT: initializes DB, seeds defaults, Express, Mini App, BotManager, cron timers
├── admin/
│   ├── auth.js                  # Admin password + TOTP 2FA, IP allowlist, rate limiting, SQLiteSessionStore, CSRF middleware
│   └── routes.js                # Express router for all /api/* admin endpoints (incl. broadcasts, exports, promos, tasks, reports)
├── miniapp/
│   └── routes.js                # Isolated Express router for /api/miniapp/* with HMAC-SHA256 Telegram initData verification
├── bot/
│   ├── index.js                 # BotManager class (polling lock, webhook handler, retries, testConnection)
│   ├── handlers.js              # Telegraf middleware, /start, /lang, callback_query, text handlers, bilingual EN/BN screens
│   ├── keyboards.js             # Bilingual inline keyboard builders + Rocket + Mini App web_app button
│   └── referral.js              # Referral code generation, cycle detection, promo-multiplied rewards, rank-up trigger
├── config/
│   └── defaults.json            # Default settings & 25 EN + 25 BN HTML bot message templates
├── database/
│   ├── db.js                    # better-sqlite3 singleton, ensureDataDir, WAL/FK pragmas, safe column/table migrations, runImmediate
│   └── schema.sql               # Full DDL: 14 tables (+ sqlite_sequence), indexes, and 2 immutability triggers on transactions
├── public/
│   ├── index.html               # Admin SPA shell (login + 2FA view, sidebar, dark/light toggle, accessible modal container)
│   ├── css/
│   │   └── style.css            # Design-token CSS theme (light & dark mode), responsive mobile drawer, gradient KPI cards, charts
│   ├── js/
│   │   └── app.js               # Admin SPA (hash router, API client, 13 route views, bulk actions, CSV exports, TOTP QR/setup)
│   └── miniapp/
│       ├── index.html           # Telegram Mini App shell (/app)
│       ├── style.css            # Mini App CSS using --tg-theme-* variables
│       ├── app.js               # Mini App client SPA (Home, Earn, Wallet, History, Telegram SDK integration)
│       └── telegram-web-app.js  # Self-hosted official Telegram WebApp SDK (CSP script-src 'self')
├── scripts/
│   ├── reset-password.js        # CLI utility to reset admin password and clear all sessions
│   ├── reset-2fa.js             # CLI utility (`npm run reset-2fa`) to disable 2FA and clear backup codes
│   └── test-logic.js            # 35 assertion tests covering money, crypto, referrals, ledger, payouts, promos, tasks, TOTP, Mini App
├── services/
│   ├── audit.js                 # Admin audit log writer (logAdminAction) and paginated reader (getAdminLogs)
│   ├── backup.js                # SQLite hot backup, daily auto-backup rotation, validation, and restore
│   ├── broadcast.js             # Throttled (~25 msg/s) broadcast engine with audience targeting & bot_blocked tracking
│   ├── channelCheck.js          # Strict multi-channel getChatMember verifier, explicit error explainer, reward/withdrawal gate
│   ├── gamification.js          # Daily bonus check-in (UTC+6), 60s cached leaderboard, ranks/badges, tasks & missions
│   ├── ledger.js                # Immutable transaction ledger, wallet management, balance consistency check
│   ├── money.js                 # Fixed-point coin units (10,000x), Taka/Poisha math, BDT (৳) & en-BD formatters
│   ├── promos.js                # Promo multiplier events CRUD & active promo lookup
│   ├── secrets.js               # AES-256-GCM encryption/decryption using data/secret.key, session key, token masking
│   ├── settings.js              # Settings/EN+BN texts cache, multi-channel parsing, Stars pricing config, template rendering
│   ├── stars.js                 # Telegram Stars (XTR) channel promotion marketplace, checkout, retention clawbacks & refunds
│   ├── totp.js                  # RFC 6238 SHA-1 TOTP generator/verifier + salted SHA-256 backup codes
│   └── withdrawals.js           # bKash/Nagad/Rocket validation, UTC+6 daily & max-pending limits, single & bulk state transitions
├── docs/                        # Static visual assets & screenshots referenced by README.md (not served by app)
│   ├── screenshots/             # 9 PNG screenshots (pre-BDT/bKash UI)
│   └── visuals/                 # 7 SVG diagrams (pre-BDT/bKash UI)
└── data/                        # Runtime-created git-ignored directory (not in repo initially)
    ├── .htaccess                # Apache deny-all safeguard
    ├── bot.sqlite               # Main SQLite database (+ -wal / -shm)
    ├── secret.key               # 32-byte hex AES-256-GCM master key (0600)
    ├── session.key              # 32-byte hex express-session signing key (0600)
    ├── INITIAL_ADMIN_PASSWORD.txt # Created on first boot until password is changed
    ├── polling.lock             # Active polling process lock { pid, updatedAt }
    └── backups/                 # Manual, auto-, and manual-prerestore- .sqlite snapshots
```

### Entry Points & Configuration Files

- **Web/Bot Server Entry Point**: `/server.js` (`npm run dev` / `npm start`)
- **CLI Entry Points**: `/scripts/test-logic.js` (`npm test`), `/scripts/reset-password.js` (`npm run reset-password "<password>"`)
- **Configuration Files**: `/package.json`, `/config/defaults.json`, `/.env.example`, `/railway.json`

---

## 3. Frontend Documentation

The frontend (`public/`) is a zero-build, framework-free Single Page Application (SPA) served as static files by Express.

### 3.1 HTML Shell (`/public/index.html`)

- `#toast-container`: Fixed top-right notification stack.
- `#login-view` (`class="login-view hidden"`): Centered card (`#login-form`) with `#login-password`, `#login-error`, and submit button (`Sign in`).
- `#app-shell` (`class="app-shell hidden"`):
  - `.mobile-topbar`: Mobile header (`<=860px`) with `#menu-toggle`, brand text `Admin`, and `#mobile-bot-dot` connection indicator.
  - `#sidebar-backdrop`: Dark overlay when mobile drawer is open.
  - `#sidebar`: Fixed `224px` left navigation with 8 links (`#/dashboard`, `#/users`, `#/referrals`, `#/payments` with `#nav-payments-badge`, `#/settings`, `#/content`, `#/backups`, `#/logs`), footer status pill `#sidebar-bot-status`, and `#logout-btn`.
  - `main.main-content`:
    - `#password-banner`: Warning alert shown whenever `mustChangePassword === true` linking to `#/settings`.
    - `#page-root`: Dynamic target container overwritten by route renderers.
- `#modal-overlay`: Global modal container (`#modal-title`, `#modal-close`, `#modal-body`).

### 3.2 Routing & Navigation (`/public/js/app.js`)

Hash-based client-side routing (`window.addEventListener('hashchange', ...)` and `renderRoute()`):

| Hash Route | Renderer Function | Description |
|---|---|---|
| `#/dashboard` (default) | `renderDashboard(root)` | Promo banner, channel warnings, Stars paid-needs-attention alert, KPI cards, 14-day chart, awaiting payments & newest users |
| `#/users` | `renderUsers(root)` | Paginated user table with search, status filter (`flagged` included), CSV export, quick edit-coins modal |
| `#/users/:id` | `renderUserProfile(root, userId)` | User profile, copyable referral link, flag/debt alerts, admin notes & tags, ledger check, referral & withdrawal history |
| `#/referrals` (supports `?tree=<id>`) | `renderReferrals(root)` | Official Admin Referral Link card, Overview, Relationships (+ rejection reason & CSV), Tree, Rewards, Commissions, Suspicious, Diagnostics & Logs |
| `#/payments` | `renderPayments(root)` | 7 tabs, search, CSV export, bulk approve/reject, single approve/paid/reject/edit ref |
| `#/campaigns` | `renderCampaigns(root)` | Stars promoted channel campaigns list, approve/reject/pause/resume/cancel/flag actions, join inspection & reversal |
| `#/stars-orders` | `renderStarsOrders(root)` | Stars (`XTR`) orders table, `paid_needs_attention` diagnostics, CSV export, 0-join Telegram Stars refund |
| `#/stars-settings` | `renderStarsSettings(root)` | Enable/disable Stars promo, `stars_per_join`, `reward_coins_per_join`, min/max joins, discount tiers, caps & retention |
| `#/broadcast` | `renderBroadcast(root)` | Audience-targeted broadcast composer, HTML formatting, test-send, live progress history |
| `#/promos` | `renderPromos(root)` | Referral multiplier promo events manager |
| `#/tasks` | `renderTasks(root)` | Bilingual (`en`/`bn`) channel & link missions manager |
| `#/reports` | `renderReports(root)` | Date-range & daily/monthly growth/payout/Stars reports + CSV exports |
| `#/settings` | `renderSettings(root)` | Bot connection, multi-channel required list, default referrer, Mini App URL, limits, daily bonus & ranks, IP allowlist, 2FA, password |
| `#/content` | `renderContent(root)` | Bilingual (`en` / `bn` switcher) editor for 27 bot HTML templates |
| `#/backups` | `renderBackups(root)` | Create backup, restore `.sqlite` upload, download backup files |
| `#/logs` | `renderLogs(root)` | Category-filtered paginated audit logs (incl. `stars`) |

### 3.3 State Management & API Client

All client state lives in closure variables inside the IIFE in `/public/js/app.js`:
- `csrfToken` (`string`): Populated from `GET /api/auth/status` or `POST /api/auth/login`; attached as `X-CSRF-Token` header on all non-`GET` requests.
- `mustChangePassword` (`boolean`): Controls visibility of `#password-banner` and auto-opens the password `<details>` panel on `#/settings`.
- `hasUnsavedChanges` (`boolean`): Set on `input`/`change` inside `#settings-form`; triggers `beforeunload` confirmation prompt; cleared on save or hash change.
- `statusPollTimer` (`number | null`): Polls `GET /api/auth/status` every `30000ms` while authenticated to refresh `#sidebar-bot-status`, `#mobile-bot-dot`, and `#nav-payments-badge`.

`api(url, options)` wraps `fetch`:
- Serializes JSON bodies unless `options.raw === true` (used by `.sqlite` binary restore).
- Redirects to `showLogin()` on HTTP `401` (except `/api/auth/login`).
- Throws `Error(data.error || ...)` on non-2xx responses.

### 3.4 UI Interactions, Modals & Formatting Helpers

- **Formatting (`public/js/app.js`)**:
  - `formatCoins(units)`: Divides by `10000` (`COIN_SCALE`), formats up to 4 decimals with `en-BD` grouping.
  - `formatBdt(poisha)`: Converts poisha (`1/100` Taka) to `৳` string with `en-BD` grouping (0 decimals if whole Taka, 2 decimals otherwise).
  - `unitsToBdt(units, coinsPerTaka)`: Floors poisha conversion and returns `formatBdt(poisha)`.
  - `formatPayMethod(method)`: Maps `'bkash'` -> `'bKash'`, `'nagad'` -> `'Nagad'`.
  - `formatPayAccountHtml(row)`: Renders colored method badge (`badge-red` for bKash, `badge-yellow` for Nagad) + monospace `payment_number` (falls back to `upi_id`).
  - `esc(str)`: HTML-escapes `&`, `<`, `>`, `"`, `'` before all `innerHTML` interpolations.
- **Modals**:
  - `openEditCoinsModal(userId, currentBalanceUnits, onDone)`: Add / deduct / set coin balance with required reason.
  - Block User modal on `renderUserProfile`: Optional block reason.
  - Payment modals on `renderPayments`: Approve (optional note), Mark Paid (`TrxID` + optional note), Reject & Refund (required reason), Edit Reference (`TrxID`).
- **Bar Chart (`renderDashboard`)**: Pure CSS flexbox vertical bars (`.bar-users`, `.bar-refs`) whose `height` percentage is computed client-side from `maxVal` and applied via `el.style.height` after render (so CSP `style-src 'self'` is respected—no inline `style=""` attributes).

### 3.5 CSS, Themes & Responsive Design (`/public/css/style.css`)

- **Theme**: Clean monochrome light palette using CSS custom properties (`--bg: #ffffff`, `--text: #0a0a0a`, `--muted: #6b6b6b`, `--border: #e6e6e6`, `--surface: #fafafa`, `--green: #15803d`, `--red: #b91c1c`, `--yellow: #ca8a04`).
- **Responsive Breakpoints**:
  - `<= 860px`: Reveals `.mobile-topbar`, hides `.sidebar` off-canvas (`translateX(-100%)`) toggled by `.sidebar.open` + `#sidebar-backdrop`, shifts `.main-content` to full width with top padding, collapses `.stats-grid` to 2 columns and `.grid-2` / `.grid-3` / `.form-grid-2` to 1 column.
  - `<= 480px`: Tightens `.stats-grid` gap to `8px`.

---

## 4. Backend Documentation

### 4.1 Execution Flow (`/server.js`)

1. `initDb()` initializes SQLite (`data/bot.sqlite`), applies `database/schema.sql`, and runs idempotent column migrations (`payment_method`, `payment_number`).
2. `seedDefaults()` inserts default settings/texts from `config/defaults.json` and migrates any unedited legacy INR/UPI default texts to BDT/bKash/Nagad.
3. `ensureAdminExists()` checks `admins` count; if `0`, generates a 14-char CSPRNG password, hashes with `bcryptjs` (cost 12), inserts admin row, and writes `data/INITIAL_ADMIN_PASSWORD.txt`.
4. Instantiates `new BotManager()` and `express()`.
5. Configures `app.set('trust proxy', 1)` and `app.disable('x-powered-by')`.
6. Registers security headers middleware (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`). Note: `X-Frame-Options: DENY` and `frame-ancestors 'none'` were removed to permit preview iframe embedding.
7. Registers `express.json({ limit: '5mb' })` and `createSessionMiddleware()`.
8. Mounts `/healthz`, `POST /telegram/webhook`, `/api` (`createAdminRouter(botManager)`), static `public/`, and SPA fallback `app.get(/.*/, ...)`.
9. Starts hourly maintenance timer (`cleanupExpiredSessions()`, `runAutoBackupIfNeeded()`) and a 5-second startup auto-backup check (both `.unref()`ed).
10. Binds HTTP server to `0.0.0.0` on `Number(process.env.PORT) || 3000`, then calls `botManager.startIfConfigured()`.
11. Handles `SIGTERM` / `SIGINT` with graceful shutdown (10s forced exit fallback, closes HTTP server, stops bot, checkpoints & closes SQLite).

### 4.2 API Endpoints Reference (`/admin/routes.js`)

All `/api/*` routes except `GET /api/auth/status` and `POST /api/auth/login` are protected by `requireAdminAuth` (requires valid session + same-origin check + `X-CSRF-Token` header for `POST`/`PUT`/`PATCH`/`DELETE`).

#### Public / Auth Endpoints

| Method & Path | Auth | Request Input | Response Structure |
|---|---|---|---|
| `GET /healthz` | None | — | `{ ok: true, uptime_sec, bot: BotStatus }` |
| `POST /telegram/webhook` | `X-Telegram-Bot-Api-Secret-Token` | Telegram Update JSON | `'OK'` (200) / `'Forbidden'` (403) / `'Bot not configured'` (503) |
| `GET /api/auth/status` | Optional | — | Unauthed: `{ authenticated: false, botStatus }`. Authed: `{ authenticated: true, csrfToken, mustChangePassword, botStatus, openPaymentsCount }` |
| `POST /api/auth/login` | Rate-limited | `{ password }` | `{ ok: true, csrfToken, mustChangePassword }` or 401/429 `{ error }` |
| `POST /api/auth/logout` | Session + CSRF | `{}` | `{ ok: true }` (clears cookie `tgbot_admin_sid`) |
| `POST /api/auth/change-password` | Session + CSRF | `{ current_password, new_password }` | `{ ok: true }` or 400 `{ error }` |
| `POST /api/auth/login-2fa` | Pending 2FA Session | `{ code }` | `{ ok: true, csrfToken, mustChangePassword }` |
| `GET /api/auth/2fa/status` | Session | — | `{ enabled, backupCodesRemaining }` |
| `POST /api/auth/2fa/setup` | Session + CSRF | `{}` | `{ secret, otpauthUri }` |
| `POST /api/auth/2fa/verify` | Session + CSRF | `{ code }` | `{ ok: true, backupCodes: [...] }` |
| `POST /api/auth/2fa/disable` | Session + CSRF | `{ password, code? }` | `{ ok: true }` |

#### Extended Admin Feature Endpoints (`/admin/routes.js`)

- **Users & Notes**: `POST /api/users/:id/meta` (`{ admin_note, tags }`)
- **Referrals & Diagnostics**: `GET /api/referrals/official-link`, `POST /api/referrals/official-link` (`{ user_id? }`), `GET /api/referrals/diagnostics?reason=&event=&limit=`
- **Bulk Payments**: `POST /api/payments/bulk-approve` (`{ ids, note? }`), `POST /api/payments/bulk-reject` (`{ ids, reason }`)
- **Stars & Promoted Campaigns**: `GET /api/stars/settings`, `POST /api/stars/settings`, `GET /api/campaigns`, `POST /api/campaigns/:id/action` (`{ action, reason? }`), `GET /api/campaigns/:id/joins`, `POST /api/campaigns/joins/:joinId/reverse` (`{ reason? }`), `GET /api/stars/orders`, `POST /api/stars/orders/:orderId/refund` (`{ reason? }`)
- **CSV Exports** (UTF-8 BOM + formula-injection neutralized + audit logged): `GET /api/export/users`, `GET /api/export/payments`, `GET /api/export/transactions`, `GET /api/export/referrals`, `GET /api/export/stars-orders`
- **Broadcasts**: `GET /api/broadcast/audience-count`, `GET /api/broadcast/history`, `POST /api/broadcast/test`, `POST /api/broadcast/send`, `POST /api/broadcast/:id/cancel`
- **Promo Events**: `GET /api/promos`, `POST /api/promos`, `PATCH /api/promos/:id`, `DELETE /api/promos/:id`
- **Tasks**: `GET /api/tasks`, `POST /api/tasks`, `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id`
- **Reports**: `GET /api/reports?range=(7|30|90|custom)&granularity=(daily|monthly)&from=&to=`
- **Bilingual Content**: `GET /api/content?lang=(en|bn)`, `POST /api/content` (`{ lang, texts }`), `POST /api/content/reset` (`{ key, lang }`)

#### Telegram Mini App Endpoints (`/api/miniapp/*` in `/miniapp/routes.js`)

Protected exclusively by `Authorization: tma <initData>` HMAC-SHA256 verification and per-user rate limits (never admin cookies):
- `GET /api/miniapp/me`, `POST /api/miniapp/recheck-channel`, `POST /api/miniapp/language`, `POST /api/miniapp/daily-checkin`, `GET /api/miniapp/leaderboard`, `GET /api/miniapp/tasks`, `POST /api/miniapp/tasks/:id/claim`, `GET /api/miniapp/channel-tasks`, `POST /api/miniapp/channel-tasks/:id/verify`, `GET /api/miniapp/promote/config`, `POST /api/miniapp/promote/verify-channel`, `POST /api/miniapp/promote/create-invoice`, `GET /api/miniapp/promote/my-campaigns`, `POST /api/miniapp/promote/campaigns/:id/toggle`, `GET /api/miniapp/referrals`, `GET /api/miniapp/transactions`, `GET /api/miniapp/withdrawals`, `POST /api/miniapp/payment-account`, `POST /api/miniapp/withdrawals`, `POST /api/miniapp/withdrawals/:id/cancel`.

### 4.3 Fraud / Suspicious Activity Heuristics (`GET /api/referrals/suspicious`)

The endpoint flags referrers matching any of 6 rules:
1. More than `suspicious_burst_per_hour` (default 15) referrals in the last 1 hour.
2. More than `suspicious_burst_per_hour * 4` referrals in the last 24 hours.
3. `>= 10` total referrals and `>= 70%` never verified channel membership (`is_verified = 0`).
4. `>= 10` total referrals and `>= 80%` have no Telegram username.
5. `>= 3` referred accounts are blocked (`is_blocked = 1`).
6. `>= 5` referral sign-ups occurring `< 10` seconds apart within the last 7 days.

---

## 5. Function & Code Reference

### 5.1 Database & Core (`database/db.js`)

| Symbol | Parameters | Returns | Called By | Notes / Side Effects |
|---|---|---|---|---|
| `ensureDataDir()` | None | `void` | `initDb`, `ensureAdminExists`, `getOrCreateKey`, `BotManager`, `backup.js` | Creates `data/`, `data/.htaccess`, `data/backups/` |
| `initDb(customPath?)` | `customPath?: string` | `Database` | `server.js`, `getDb`, `restoreFromBuffer`, `scripts/*` | Opens SQLite, sets WAL/FK/busy_timeout=5000, executes `schema.sql`, adds `payment_method`/`payment_number` if missing |
| `getDb()` | None | `Database` | All services, routes, bot handlers | Lazy-initializes singleton if null |
| `closeDb()` | None | `void` | `server.js` shutdown, `restoreFromBuffer`, `scripts/*` | Runs `PRAGMA wal_checkpoint(TRUNCATE)` and closes DB |
| `runImmediate(fn)` | `fn: (db) => T` | `T` | `ledger.js`, `withdrawals.js`, `referral.js`, `settings.js`, `routes.js` | Executes `fn` in `BEGIN IMMEDIATE` transaction (nests directly if `db.inTransaction`) |

### 5.2 Money & Precision (`services/money.js`)

| Symbol | Parameters | Returns | Called By | Notes |
|---|---|---|---|---|
| `coinsToUnits(coins)` | `coins: number\|string` | `number` (int) | `settings.js`, `ledger.js`, `referral.js`, `handlers.js` | Multiplies by `COIN_SCALE` (`10000`) and rounds |
| `unitsToCoins(units)` | `units: number` | `number` | `money.js`, `test-logic.js` | Divides by `10000` |
| `formatBdNumber(num, maxDecimals=4)` | `num`, `maxDecimals` | `string` | `formatCoins` | Formats with `en-BD` locale grouping |
| `formatCoins(units)` | `units: number` | `string` | `settings.js`, `ledger.js`, `withdrawals.js`, `handlers.js`, `routes.js` | Converts units to formatted coin string |
| `unitsToPoisha(units, coinsPerTaka)` | `units`, `coinsPerTaka` | `number` (int) | `settings.js`, `handlers.js`, `routes.js` | Floors `(coins / rate) * 100` to integer poisha |
| `poishaToUnits(poisha, coinsPerTaka)` | `poisha`, `coinsPerTaka` | `number` (int) | `takaToUnits` | Rounds `(poisha / 100) * rate * 10000` |
| `takaToUnits(taka, coinsPerTaka)` | `taka`, `coinsPerTaka` | `number` (int) | `withdrawals.js`, `handlers.js` | Converts whole/decimal Taka to coin units |
| `formatBdt(poisha)` | `poisha: number` | `string` | `settings.js`, `withdrawals.js`, `handlers.js`, `routes.js` | Returns `৳...` with `en-BD` grouping |
| `calculateCommissionUnits(rewardUnits, commissionPercent)` | `rewardUnits`, `commissionPercent` | `number` (int) | `settings.js`, `referral.js` | Integer basis-points math (`floor((rewardUnits * round(pct * 100)) / 10000)`) |
| *Legacy Aliases* | — | — | Backwards compatibility | `formatIndianNumber`, `unitsToPaise`, `paiseToUnits`, `rupeesToUnits`, `paiseToRupees`, `formatInr` |

### 5.3 Secrets (`services/secrets.js`)

| Symbol | Parameters | Returns | Called By | Notes / Side Effects |
|---|---|---|---|---|
| `getMasterKey()` | None | `Buffer` (32 bytes) | `encryptSecret`, `decryptSecret` | Reads/creates `data/secret.key` (`0600`) |
| `getSessionSecret()` | None | `string` (64-char hex) | `admin/auth.js` | Reads/creates `data/session.key` (`0600`) |
| `encryptSecret(plaintext)` | `plaintext` | `string` (`iv:tag:ct` hex) | `settings.js` | AES-256-GCM with random 12-byte IV |
| `decryptSecret(ciphertext)` | `ciphertext` | `string` | `settings.js` | Returns `''` on invalid format/auth failure |
| `maskToken(token)` | `token: string` | `string` | `settings.js` | Keeps bot ID prefix + `:••••` + last 4 chars |

### 5.4 Settings & Templates (`services/settings.js`)

| Symbol | Parameters | Returns | Called By | Notes / Side Effects |
|---|---|---|---|---|
| `seedDefaults()` | None | `void` | `server.js`, `test-logic.js` | Inserts defaults, generates `webhook_secret`, migrates legacy INR/UPI texts |
| `getAllRawSettings()` | None | `Record<string, string>` | `getSetting`, `getSafeSettingsForClient`, `renderTemplate` | Uses in-memory `settingsCache`; decrypts secret keys |
| `invalidateSettingsCache()` | None | `void` | `seedDefaults`, `saveSettings`, `backup.js` | Clears cached settings map |
| `parseChannelLink(rawLink, manualChannelId='')` | `rawLink`, `manualChannelId` | `{ channel_username, channel_invite_url }` | `validateAndNormalizeSettings` | Parses `@name`, `t.me/name`, `t.me/+invite` + `-100...` ID |
| `validateAndNormalizeSettings(payload)` | `payload: object` | `object` (validated updates) | `admin/routes.js` | Validates token regex, mode, HTTPS webhook URL, channel, support, rates, limits |
| `saveSettings(updates)` | `updates: object` | `void` | `admin/routes.js`, `bot/index.js`, `saveTexts` | Encrypts `bot_token`/`webhook_secret` and upserts `bot_settings` |
| `getSafeSettingsForClient()` | None | `object` | `admin/routes.js` | Exposes `has_bot_token` + `bot_token_hint` (never raw `bot_token` or `webhook_secret`) |
| `renderTemplate(key, extraVars={})` | `key`, `extraVars` | `string` (HTML) | `bot/handlers.js` | Escapes `first_name`; substitutes `{reward}`, `{reward_bdt}`, `{reward_inr}`, `{coins_per_taka}`, `{coins_per_rupee}`, etc. |

### 5.5 Ledger & Wallets (`services/ledger.js`)

| Symbol | Parameters | Returns | Called By | Notes / Side Effects |
|---|---|---|---|---|
| `ensureWallet(userId, now?)` | `userId`, `now` | `void` | `applyLedgerEntry`, `getWallet`, `registerOrTouchUser`, `createWithdrawalRequest`, `markWithdrawalPaid` | `INSERT OR IGNORE INTO wallets` |
| `getWallet(userId)` | `userId` | `WalletRow` | `bot/handlers.js`, `test-logic.js` | Ensures wallet exists and fetches row |
| `verifyLedgerConsistency(userId)` | `userId` | `{ consistent, balance_units, ledger_sum_units }` | `admin/routes.js`, `test-logic.js` | Compares `wallets.balance_units` against `SUM(transactions.amount_units)` |
| `applyLedgerEntry(opts)` | `{ userId, type, amountUnits, reservedDeltaUnits?, earnedDeltaUnits?, commissionDeltaUnits?, withdrawnDeltaUnits?, refType?, refId?, sourceUserId?, note? }` | `{ transactionId, balance_units, reserved_units }` | `referral.js`, `withdrawals.js`, `adminAdjustBalance` | Atomic wallet update + immutable `transactions` insert inside `runImmediate` |
| `adminAdjustBalance(opts)` | `{ userId, action, coins, reason, ip? }` | `{ type, delta_units, balance_units, transactionId }` | `admin/routes.js`, `test-logic.js` | Supports `'add'`, `'deduct'`, `'set'`; prevents `< 0` balance; logs audit action |
| `getUserTransactions(userId, opts)` | `userId`, `{ limit, offset }` | `{ rows, total }` | `admin/routes.js` | Paginated transactions joined with `source_user_id` metadata |

### 5.6 Withdrawals & bKash/Nagad (`services/withdrawals.js`)

| Symbol | Parameters | Returns | Called By | Notes / Side Effects |
|---|---|---|---|---|
| `normalizePaymentMethod(raw)` | `raw: string` | `{ valid, method?, label?, error? }` | `bot/handlers.js`, `test-logic.js` | Accepts `'bkash'` / `'nagad'` (case-insensitive) |
| `validatePaymentNumber(raw)` | `raw: string` | `{ valid, number?, error? }` | `bot/handlers.js`, `test-logic.js` | Strips spaces/dashes/`+880`/`880`; enforces `/^01[3-9]\d{8}$/` |
| `maskPaymentNumber(number)` | `number: string` | `string` | `formatPaymentAccount`, `test-logic.js` | Masks middle digits: `017••••5678` |
| `formatPaymentAccount(method, number, opts)` | `method`, `number`, `{ masked }` | `string` | `bot/handlers.js`, `admin/routes.js` | Formats e.g. `bKash · 017••••5678` |
| `createWithdrawalRequest(opts)` | `{ userId, amountTaka, amountRupees? }` | `WithdrawalRow` | `bot/handlers.js`, `test-logic.js` | Checks block status, saved payment account, limits, balance; inserts `withdrawals` & appends `withdrawal_reserve` |
| `cancelWithdrawalByUser(opts)` | `{ userId, withdrawalId }` | `WithdrawalRow` | `bot/handlers.js`, `test-logic.js` | Cancels `pending` withdrawal owned by user; appends `withdrawal_refund` |
| `approveWithdrawal(opts)` | `{ withdrawalId, note?, ip? }` | `WithdrawalRow` | `admin/routes.js`, `test-logic.js` | Transitions `pending -> approved` + audit log |
| `markWithdrawalPaid(opts)` | `{ withdrawalId, paymentRef?, note?, ip? }` | `WithdrawalRow` | `admin/routes.js`, `test-logic.js` | Transitions `pending/approved -> paid`, decrements `reserved_units`, increments `total_withdrawn_units` + audit log |
| `rejectWithdrawal(opts)` | `{ withdrawalId, reason, ip? }` | `WithdrawalRow` | `admin/routes.js`, `test-logic.js` | Rejects `pending/approved`, requires non-empty reason, appends `withdrawal_refund` + audit log |
| `updateWithdrawalRef(opts)` | `{ withdrawalId, paymentRef, note?, ip? }` | `WithdrawalRow` | `admin/routes.js` | Edits `payment_ref`/`admin_note` on `paid` withdrawals |

### 5.7 Audit & Backup (`services/audit.js`, `services/backup.js`)

- `logAdminAction({ action, category, target, details, ip })` (`services/audit.js`): Inserts row into `admin_logs`.
- `getAdminLogs({ category, limit, offset })` (`services/audit.js`): Queries `admin_logs` ordered newest-first.
- `createBackup({ prefix, log, ip })` (`services/backup.js`): Calls `await db.backup(destPath)` to `data/backups/<prefix>-YYYYMMDD-HHMMSS.sqlite`.
- `listBackups()` (`services/backup.js`): Scans `data/backups/*.sqlite`, classifies `auto` / `prerestore` / `manual`.
- `validateSqliteBuffer(buffer)` (`services/backup.js`): Checks `'SQLite format 3\0'` header, writes temp file, runs `PRAGMA integrity_check`, verifies all 9 `REQUIRED_TABLES`.
- `restoreFromBuffer(buffer, { botManager, ip })` (`services/backup.js`): Validates buffer, takes `manual-prerestore` safety backup, stops bot, closes DB, deletes `-wal`/`-shm`, overwrites `data/bot.sqlite`, re-initializes DB, invalidates settings cache, logs action, restarts bot.
- `runAutoBackupIfNeeded()` (`services/backup.js`): Creates `auto-` backup if latest is `>= 24h` old and deletes auto-backups beyond the newest 14.

### 5.8 Bot Engine (`bot/index.js`, `bot/handlers.js`, `bot/referral.js`, `bot/keyboards.js`)

- `BotManager` (`bot/index.js`):
  - `acquirePollingLock()` / `releasePollingLock()`: Prevents multiple worker processes from polling Telegram concurrently via `data/polling.lock` (heartbeat every 10s, stale after 35s).
  - `startIfConfigured()`: Reads encrypted `bot_token`; sets up Telegraf in `webhook` (`setWebhook` with `secret_token`) or `polling` (`deleteWebhook` + `bot.launch`) mode; retries with exponential backoff (5s up to 5m) except on HTTP 401.
  - `handleWebhookUpdate(req, res)`: Validates `X-Telegram-Bot-Api-Secret-Token`, lazy-starts bot if needed, dispatches `bot.handleUpdate(req.body)`.
  - `testConnection({ tokenOverride, channelOverride })`: Verifies `getMe()` and `getChatMember(channelId, me.id)` for `administrator`/`creator` status.
- `registerBotHandlers(bot, botManager)` (`bot/handlers.js`):
  - Private chat guard (`ctx.chat.type === 'private'`), calls `registerOrTouchUser`, checks `bot_enabled` maintenance and `user.is_blocked`.
  - `bot.start`: Sends `text_welcome`, forces channel check, calls `completeOnboardingAndReward`, sends referral notifications (`handleRewardNotifications`), shows main menu.
  - `bot.on('callback_query')`: Regex-validates callback data (`/^[a-z0-9:_-]{1,40}$/`), handles `recheck`, `menu:*`, `wallet:payment`, `paymethod:(bkash|nagad)`, `wallet:rates`, `w:*`, `help:*`, `cancel:*`.
  - `bot.on('text')`: Handles `awaiting_payment_number` (bKash/Nagad 11-digit phone input) and `awaiting_custom_amount` (Taka amount), or falls back to Main Menu.
- `referral.js`:
  - `generateUniqueRefCode(db)`: Generates 6–7 char code from `abcdefghjkmnpqrstuvwxyz23456789`.
  - `wouldCreateCycle(db, userId, candidateReferrerId)`: Walks up `referred_by` chain (max depth 100) to prevent cycles.
  - `registerOrTouchUser(tgUser, startPayload)`: Creates new user + wallet + `pending` referral if `startPayload` matches `r<code>`; only updates profile/last_active for existing users (cannot attach referrer retroactively).
  - `completeOnboardingAndReward(userId)`: Marks `is_verified = 1`; if a `pending` referral exists, rejects if referrer is blocked, otherwise pays referrer (`referral_reward`) and single-level upline (`commission_percent`) idempotently using `transactions` unique index `(user_id, type, ref_type, ref_id)`.

### 5.9 Authentication (`admin/auth.js`)

- `SQLiteSessionStore`: Implements `get`, `set`, `destroy`, `touch` on the `sessions` table.
- `ensureAdminExists()`: Seeds initial random 14-char password on empty `admins` table.
- `validatePasswordPolicy(password)`: Minimum 10 characters, must contain both letters and numbers.
- `checkRateLimit(ip)`, `recordFailedLogin(ip)`, `clearFailedLogins(ip)`: In-memory `Map` per IP; 5 failures triggers exponential lockout (`15 * 2^(lockouts-1)` minutes, capped at 24 hours).
- `createSessionMiddleware()`: Uses `SameSite=None; Secure` for `req.secure` (HTTPS/iframe) and `SameSite=Lax; Secure=false` for HTTP localhost, each with its own `SQLiteSessionStore` instance.
- `requireAdminAuth(req, res, next)`: Checks `req.session.adminId`, verifies `Origin` host equals `Host` header, and checks `X-CSRF-Token === req.session.csrfToken` on mutating HTTP methods.
- `changeAdminPassword(...)` & `resetPasswordCli(newPassword)`: Hashes new password, sets `must_change_password = 0`, invalidates other/all sessions, deletes `data/INITIAL_ADMIN_PASSWORD.txt`.

---

## 6. Database Documentation

### 6.1 Provider & Configuration (`/database/db.js`)

- **Engine**: SQLite 3 via `better-sqlite3` (`data/bot.sqlite`).
- **PRAGMAs**:
  - `journal_mode = WAL`
  - `foreign_keys = ON`
  - `busy_timeout = 5000`
- **Concurrency**: All multi-step state mutations use `runImmediate(fn)` (`BEGIN IMMEDIATE`), preventing SQLite write-lock contention races across concurrent requests/updates.

### 6.2 Schema & Relationships (`/database/schema.sql`)

| Table | Primary Key | Key Columns & Constraints | Relationships / Purpose |
|---|---|---|---|
| `users` | `id` (Telegram user ID) | `ref_code` (UNIQUE), `referred_by`, `is_verified`, `is_blocked`, `block_reason`, `is_flagged`, `flag_reason`, `admin_note`, `tags`, `lang`, `bot_blocked`, `current_streak`, `longest_streak`, `last_checkin_date`, `highest_rank_key`, `upi_id`, `payment_method`, `payment_number`, `state`, `state_data`, `last_membership_check`, `created_at`, `last_active_at` | `referred_by -> users(id)`, `CHECK (referred_by IS NULL OR referred_by <> id)` |
| `referrals` | `id` (AUTOINCREMENT) | `referrer_id`, `referred_id` (UNIQUE), `status` (`pending`\|`completed`\|`rejected`), `rejection_reason`, `reward_units`, `commission_units`, `upline_id`, `created_at`, `completed_at` | `referrer_id`, `referred_id`, `upline_id -> users(id)`; `CHECK (referrer_id <> referred_id)` |
| `referral_logs` | `id` (AUTOINCREMENT) | `event`, `reason`, `user_id`, `referrer_id`, `ref_code`, `payload`, `source`, `details`, `created_at` | Diagnostic audit trail for `/start` attribution & rejection reasons |
| `wallets` | `user_id` | `balance_units` (`>=0`), `reserved_units` (`>=0`), `debt_units` (`>=0`), `total_earned_units`, `total_commission_units`, `total_withdrawn_units`, `updated_at` | `user_id -> users(id) ON DELETE CASCADE` |
| `transactions` | `id` (AUTOINCREMENT) | `user_id`, `type` (`referral_reward`\|`commission`\|`daily_bonus`\|`task_reward`\|`channel_task_reward`\|`channel_task_clawback`\|`rank_bonus`\|`withdrawal_reserve`\|`withdrawal_refund`\|`admin_credit`\|`admin_debit`), `amount_units`, `balance_after_units`, `ref_type`, `ref_id`, `source_user_id`, `note`, `created_at` | Immutable (`trg_transactions_no_update`, `trg_transactions_no_delete` abort `UPDATE`/`DELETE`); partial unique index `idx_tx_idempotent` prevents duplicate credits |
| `withdrawals` | `id` (AUTOINCREMENT) | `user_id`, `coins_units` (`>0`), `amount_paise` (`>0`, stores poisha), `coins_per_rupee` (stores coins/Taka), `upi_id` (legacy formatted fallback), `payment_method` (`bkash`\|`nagad`\|`rocket`), `payment_number`, `status` (`pending`\|`approved`\|`paid`\|`rejected`\|`cancelled`), `payment_ref`, `admin_note`, `created_at`, `updated_at`, `processed_at` | `user_id -> users(id)` |
| `stars_orders` | `order_id` | `owner_user_id`, `channel_id`, `channel_username`, `channel_title`, `channel_invite_url`, `target_joins`, `stars_amount`, `reward_units_per_join`, `package_label`, `status` (`pending`\|`paid`\|`paid_needs_attention`\|`refunded`\|`cancelled`\|`expired`), `telegram_payment_charge_id` (UNIQUE), `provider_payment_charge_id`, `campaign_id`, `error_note`, `created_at`, `paid_at`, `refunded_at` | Telegram Stars (`XTR`) checkout orders & charge-ID idempotency |
| `campaigns` | `id` (AUTOINCREMENT) | `order_id` (UNIQUE), `owner_user_id`, `channel_id`, `channel_username`, `channel_title`, `channel_invite_url`, `target_joins`, `delivered_joins`, `replacement_slots`, `stars_paid`, `reward_units_per_join`, `status` (`pending_review`\|`active`\|`paused`\|`completed`\|`rejected`\|`cancelled`\|`flagged`), `flagged_reason`, `admin_note`, `created_at`, `updated_at`, `completed_at` | Promoted channels; partial unique index `idx_campaigns_one_active_channel` prevents concurrent active/pending campaigns for the same `channel_id` |
| `campaign_joins` | `id` (AUTOINCREMENT) | `campaign_id`, `user_id`, `channel_id`, `reward_units`, `status` (`joined`\|`left`\|`reversed`), `debt_units`, `verified_at`, `retention_checked_at`, `left_at`, `note` | Unique `(user_id, channel_id)` guarantees at most 1 coin reward per user per channel ever |
| `bot_settings` | `key` | `value`, `is_secret` (0\|1), `updated_at` | Stores all config & EN/BN bot HTML templates; secrets AES-256-GCM encrypted |
| `admins` | `id` (AUTOINCREMENT) | `password_hash`, `must_change_password`, `totp_secret`, `totp_enabled`, `backup_codes_hash`, `last_login_at`, `created_at` | Single admin credential + 2FA row |
| `admin_logs` | `id` (AUTOINCREMENT) | `action`, `category`, `target`, `details` (JSON/text), `ip`, `created_at` | Audit trail |
| `sessions` | `sid` | `sess` (JSON string), `expired` (epoch ms) | Persisted `express-session` store |
| `broadcasts` | `id` (AUTOINCREMENT) | `audience`, `filter_json`, `message_html`, `status`, `total_count`, `sent_count`, `failed_count`, `blocked_count`, `created_at`, `completed_at` | Throttled Telegram broadcast history & progress |
| `promo_events` | `id` (AUTOINCREMENT) | `name`, `type`, `multiplier`, `starts_at`, `ends_at`, `active` | Scheduled referral multiplier events |
| `tasks` | `id` (AUTOINCREMENT) | `title`, `title_bn`, `description`, `description_bn`, `task_type` (`channel`\|`link`), `target_url`, `channel_id`, `reward_units`, `active`, `sort_order` | Bilingual earnable missions |
| `task_completions` | `id` (AUTOINCREMENT) | `task_id`, `user_id`, `reward_units`, `completed_at` | Unique `(task_id, user_id)` completion lock |
| `daily_claims` | `id` (AUTOINCREMENT) | `user_id`, `claim_date` (`YYYY-MM-DD` UTC+6), `streak`, `reward_units`, `created_at` | Unique `(user_id, claim_date)` daily check-in lock |

### 6.3 Storage & File Handling

- No user-uploaded media files exist in Telegram bot flows.
- Admin backup downloads use `res.download(filePath, filename)` restricted by regex `/^[A-Za-z0-9_.-]+\.sqlite$/`.
- Admin restore accepts up to `100mb` raw `application/octet-stream` (or base64 JSON) and validates SQLite magic bytes, integrity check, and table list before swapping `data/bot.sqlite`.

---

## 7. Authentication & Authorization

- **Model**: Single-role administrator authentication (password-only, no username field). There is no public user registration on the web panel; Telegram users are auto-registered in `users` when they interact with the bot.
- **First-Boot Credential**: Auto-generated 14-character password written to `data/INITIAL_ADMIN_PASSWORD.txt` and logged to stdout once.
- **Login Flow**: `POST /api/auth/login` verifies password with `bcrypt.compareSync`, adds randomized 150–449ms jitter on invalid attempts, logs `login_success` / `login_failed` / `login_lockout`, and calls `req.session.regenerate()` + generates a 32-byte hex `csrfToken`.
- **Session Persistence**: Stored in SQLite `sessions` table with 12-hour rolling TTL (`SESSION_TTL_MS = 12 * 60 * 60 * 1000`), `httpOnly: true`.
- **Password Reset**:
  - Authenticated UI: `POST /api/auth/change-password` (in `#/settings`) invalidates all other sessions.
  - CLI: `npm run reset-password "NewPassword123"` (`scripts/reset-password.js`) updates hash, clears `must_change_password`, deletes all sessions, and removes `data/INITIAL_ADMIN_PASSWORD.txt`.
- **Route Protection**:
  - Frontend SPA gates `#app-shell` behind `GET /api/auth/status` (`authenticated: true`).
  - Backend applies `router.use(requireAdminAuth)` after `/auth/status` and `/auth/login`.
  - Bot Webhook uses `X-Telegram-Bot-Api-Secret-Token` matched against decrypted `webhook_secret`.

---

## 8. Complete Application Workflow

### 8.1 Server & Panel Startup
1. `node server.js` initializes SQLite (`data/bot.sqlite`), seeds `config/defaults.json`, ensures an admin exists, and starts Express on `0.0.0.0:3000`.
2. `botManager.startIfConfigured()` checks `bot_token`; if configured, connects to Telegram (`getMe()`) and starts polling or registers the webhook.
3. Admin opens the web UI -> `app.js` calls `GET /api/auth/status` -> shows `#login-view` -> admin signs in -> `csrfToken` stored in memory -> `showApp()` loads `#/dashboard` and starts 30s status polling.

### 8.2 End-to-End User Referral & Withdrawal Journey
1. **Referral Link Click**: User B opens `https://t.me/<bot>?start=r<UserA_ref_code>`.
2. **Registration**: `bot.use` middleware calls `registerOrTouchUser(ctx.from, 'r...')`, creating User B (`referred_by = UserA.id`), User B's wallet, and a `referrals` row (`status = 'pending'`).
3. **Channel Verification**: `bot.start` sends welcome message and checks `getChatMember(channelId, B.id)`. If not joined, shows `📢 Join Channel` + `✅ I Have Joined – Recheck`.
4. **Reward Payout**: User B joins channel and taps Recheck -> `completeOnboardingAndReward(B.id)` updates `B.is_verified = 1`, marks referral `completed`, credits User A `+25` coins (`referral_reward`), and if User A has an active upline (User U), credits User U `+2.5` coins (`commission` at 10%). Both receive Telegram push notifications.
5. **bKash / Nagad Setup**: User A taps `💰 Wallet` -> `💳 Set bKash / Nagad Number` -> chooses `💗 bKash` or `🧡 Nagad` -> enters `01712345678` -> validated & saved to `users.payment_method` and `users.payment_number`.
6. **Withdrawal Request**: User A taps `💸 Payment Request` -> selects preset `৳` amount (or Max / Custom) -> taps `✅ Confirm Request` -> `createWithdrawalRequest` validates balance & limits, inserts `withdrawals` (`status = 'pending'`), and reserves coins (`balance_units -= coins`, `reserved_units += coins`, `withdrawal_reserve` transaction).
7. **Admin Payout**: Admin opens `#/payments`, copies User A's bKash/Nagad number, sends money externally, clicks `Mark paid`, and enters `TrxID`. Backend moves `reserved_units` to `total_withdrawn_units`, sets `status = 'paid'`, logs audit entry, and notifies User A in Telegram.

---

## 9. External Integrations

| Integration | Purpose | Configuration / Env / Storage | Notes |
|---|---|---|---|
| **Telegram Bot API** (via `telegraf`) | Bot updates (polling/webhook), channel membership verification (`getChatMember`), user notifications (`sendMessage`) | `bot_token` & `webhook_secret` stored encrypted in `bot_settings` table; `webhook_url` configured in Admin Settings | Outbound HTTPS to `api.telegram.org`. No `.env` bot token needed. |
| **bKash & Nagad** | Payout methods for Bangladeshi Taka withdrawals | Stored per-user in `users` (`payment_method`, `payment_number`) and per-request in `withdrawals` | **Manual settlement only**: There is no automated bKash/Nagad disbursement API; admins transfer funds manually outside the app and record the `TrxID` in `#/payments`. |
| **Port Config** | HTTP server bind port | `process.env.PORT` (defaults to `3000`; documented in `.env.example`) | No third-party analytics, LLM, or external database SDKs are used. |

---

## 10. Build & Deployment

### 10.1 Requirements & Dependencies
- **Node.js**: `>=18.17.0` (verified on `v22.24.0`)
- **Package Manager**: `npm` (`package.json` dependencies: `bcryptjs`, `better-sqlite3`, `express`, `express-session`, `telegraf`)
- **Install**: `npm install`

### 10.2 Scripts (`package.json`)
- `npm run dev` -> `node server.js` (development server on `0.0.0.0:3000`)
- `npm start` -> `node server.js` (production entry point)
- `npm run build` -> `node --check server.js` (no frontend bundler required; verifies entry syntax)
- `npm run lint` -> `node --check` across all 25 backend, frontend, Mini App, and script `.js` files
- `npm test` -> `node scripts/test-logic.js` (runs 35 unit/integration assertions against a temporary SQLite DB)
- `npm run reset-password "<NewPassword123>"` -> resets admin password via CLI
- `node scripts/reset-2fa.js` -> disables TOTP 2FA and clears backup codes via CLI

### 10.3 Deployment Configuration & Environment Variables
- **Railway (`railway.json`)**: Uses `startCommand: "node server.js"`, `healthcheckPath: "/healthz"`, `healthcheckTimeout: 30`, `restartPolicyType: "ON_FAILURE"` (max 10 retries).
- **Environment Variables (`.env.example`)**:
  - `PORT=3000`
  - All other secrets (`bot_token`, `webhook_secret`, `data/secret.key`, `data/session.key`) are auto-generated or configured at runtime inside `data/` and `bot_settings`.
- **Persistence Caveat**: In ephemeral containers (without a persistent volume mounted at `/app/applet/data`), SQLite data and encryption keys will reset on container rebuild/sleep unless backed up and restored via `#/backups`.

---

## 11. Known Issues & Remaining Considerations

1. **Legacy Database Column & Setting Key Names**:
   - SQLite columns `withdrawals.amount_paise`, `withdrawals.coins_per_rupee`, `users.upi_id`, `withdrawals.upi_id`, and `bot_settings` key `coins_per_rupee` retain their original names for schema/backup compatibility even though they store Bangladesh **poisha**, **coins per Taka**, and **bKash/Nagad/Rocket** labels.
2. **Legacy `docs/` Visuals & Screenshots**:
   - `README.md`, `docs/screenshots/*.png`, and `docs/visuals/*.svg` reflect the original repository snapshots.
3. **Manual Payout Settlement**:
   - bKash, Nagad, and Rocket payouts are settled manually by admins outside the app before clicking `Mark paid` (`TrxID`).
4. **Live Telegram API Testing**:
   - Live Telegram Bot API polling/webhook calls (`telegraf` against `api.telegram.org`) and live Telegram Mini App opening inside Telegram require configuring a real `bot_token` and HTTPS `miniapp_url`.

---

## 12. Safe Update Guide for Future AI Developers

### 12.1 Critical Invariants to Preserve

1. **CSP Compliance**: `server.js` enforces `script-src 'self'; style-src 'self';`. Do NOT add inline event handlers (`onclick="..."`), inline `<script>` tags, or inline `style="..."` attributes in HTML strings inside `public/js/app.js` or `public/miniapp/app.js`.
2. **Iframe Compatibility**: Keep `X-Frame-Options` unset, avoid `frame-ancestors 'none'`, and keep separate `SQLiteSessionStore` instances in `createSessionMiddleware()` so `httpsSession` (`SameSite=None; Secure`) and `httpSession` (`SameSite=Lax`) do not overwrite `store.generate`.
3. **Auth Isolation**: Keep `/api/miniapp/*` isolated from `express-session` admin cookies and `/api/*` isolated from Telegram `initData`.
4. **Immutable Ledger**: Never update or delete rows in `transactions` (blocked by SQLite triggers). Always use `applyLedgerEntry()` inside `runImmediate()` so `wallets.balance_units` and `transactions` stay mathematically consistent.
5. **Escaping**: Use `esc(...)` in frontend JS and `escapeHtml(...)` in `bot/handlers.js` / `services/settings.js` for all user-supplied strings.

### 12.2 Testing Telegram Stars (`XTR`) Channel Promotions

Because real Telegram Stars charges require live Telegram client confirmation:
1. **Option A — Telegram Test Environment (Free)**: Create a test bot on Telegram's test DC (`https://t.me/BotFather` in Telegram's Test DC / switching client to Test Server). Telegram test accounts provide free test Stars (`XTR`) so `replyWithInvoice` (`currency: 'XTR'`, `provider_token: ''`), `pre_checkout_query`, `successful_payment`, and `tg.openInvoice` can be exercised with zero real spend.
2. **Option B — Live 1-Star Smoke Test + Refund**: On production, temporarily set `stars_per_join = 1`, `min_users = 1` in `#/stars-settings`, submit a channel you administer via Bot or Mini App, complete the **1 Star** checkout, verify the campaign activates in `#/campaigns`, and issue an immediate 0-join refund via `#/stars-orders` (`refundStarPayment`) before any join is delivered (then restore `stars_per_join` & `min_users`).
3. **Important Caveats**:
   - Telegram only allows `refundStarPayment` with `user_id` + `telegram_payment_charge_id`; once `delivered_joins > 0`, admin refunds are intentionally blocked to avoid double-loss.
   - Bots must remain **administrator** of promoted channels for both initial verification and the 15-minute retention checker (`runRetentionChecks`). If admin access is revoked, affected campaigns are marked with a `flagged_reason`.

### 12.3 Verification Checklist After Any Change

Run these commands after modifying code:
1. `npm run lint` — syntax-checks all 27 JS files across backend, frontend, Mini App, and scripts.
2. `npm run build` — validates entry script compilation.
3. `npm test` — runs all 45 financial, referral, multi-channel, Stars (`XTR`), security, gamification, 2FA, and Mini App tests in `scripts/test-logic.js`.
4. Smoke-test HTTP endpoints (`/healthz`, `/api/auth/status`, `/app/`, `/api/miniapp/me`, login + `/api/dashboard`).
