# Telegram Mini App Setup Guide (`MINIAPP_SETUP.md`)

This application includes a built-in, CSP-compliant **Telegram Mini App** served at `/app` with its isolated API mounted at `/api/miniapp/*`.

---

## 1. Prerequisites

1. **Public HTTPS URL**: Telegram requires all Mini App URLs to be served over valid **HTTPS** (e.g. `https://your-domain.com/app`). Plain `http://` URLs are rejected by Telegram clients.
2. **Configured Bot Token**: Save your Telegram Bot Token in **Admin Panel → Settings**. The server uses this token to verify every Mini App request via HMAC-SHA256 (`WebAppData`).
3. **Channel Admin Permission** *(if force-join channel is enabled)*: Your bot must remain an Administrator in the configured Telegram channel so `/api/miniapp/recheck-channel` and channel tasks can verify membership via `getChatMember`.

---

## 2. Configure the Mini App URL in Admin Panel

1. Open your **Admin Panel → Settings**.
2. Locate **Mini App HTTPS URL** (`miniapp_url`).
3. Enter your public HTTPS URL ending in `/app`, for example:
   ```text
   https://your-app-domain.com/app
   ```
4. Click **Save Settings**.
5. Once saved, the bot's main menu automatically displays an inline **`📱 Open App`** (`web_app`) button for users in Telegram.

---

## 3. Configure BotFather Menu Button (Optional)

To also place an **Open App** button beside the message input bar in Telegram:

1. Open **[@BotFather](https://t.me/BotFather)** in Telegram.
2. Send `/mybots` and select your bot.
3. Choose **Bot Settings → Menu Button → Configure menu button**.
4. Send your Mini App HTTPS URL (`https://your-app-domain.com/app`).
5. Send the button title (for example: `Open App` or `Earn & Wallet`).

*(Optional)* To register a Direct Link (`https://t.me/<bot>/<short_name>`):
- Send `/newapp` to `@BotFather`, follow the prompts, and enter `https://your-app-domain.com/app` as the Web App URL.

---

## 4. Architecture & Security Highlights

- **Strict CSP Without External Script Origins**: Telegram's official `telegram-web-app.js` SDK is self-hosted at `/public/miniapp/telegram-web-app.js` (served at `/app/telegram-web-app.js`), allowing `server.js` to keep `script-src 'self'; style-src 'self'` with zero inline scripts, inline styles, or inline event handlers.
- **Cryptographic `initData` Authentication (`/miniapp/routes.js`)**:
  - Every API request sends `Authorization: tma <window.Telegram.WebApp.initData>`.
  - Backend computes `secret_key = HMAC_SHA256("WebAppData", bot_token)` and checks `HMAC_SHA256(secret_key, data_check_string)` using `crypto.timingSafeEqual`.
  - Rejects expired `auth_date` payloads older than 24 hours (`86400s`) and enforces per-user rate limits.
- **Strict Isolation from Admin Panel**: `/api/miniapp/*` never reads or trusts `express-session` admin cookies, and admin routes never accept `tma` tokens.
- **Supported Features Inside `/app`**:
  - **Home**: Available coin & BDT (`৳`) balance, reserved/earned totals, active promo multiplier banner, daily check-in streak reward, rank progress bar, referral stats.
  - **Earn**: Copy & share referral link (`tg.openTelegramLink`), interactive Tasks & Missions (with channel verification), and Top-10 Monthly / All-Time Leaderboard.
  - **Wallet**: Save/update `bKash`, `Nagad`, or `Rocket` number, request withdrawals with presets or custom Taka amounts, view & cancel pending requests.
  - **History & Settings**: Paginated transaction ledger, referral history, support contact link, and instant `EN / বাংলা` language switching.
