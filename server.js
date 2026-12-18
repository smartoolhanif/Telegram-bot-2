'use strict';

const path = require('path');
const express = require('express');
const { initDb, closeDb } = require('./database/db');
const { seedDefaults } = require('./services/settings');
const {
  ensureAdminExists,
  createSessionMiddleware,
  cleanupExpiredSessions,
} = require('./admin/auth');
const { createAdminRouter } = require('./admin/routes');
const { createMiniAppRouter } = require('./miniapp/routes');
const { BotManager } = require('./bot/index');
const { runAutoBackupIfNeeded } = require('./services/backup');
const { runRetentionChecks } = require('./services/stars');

// 1. Initialize database, defaults, and initial admin
initDb();
seedDefaults();
ensureAdminExists();

const botManager = new BotManager();
const app = express();

app.set('trust proxy', 1);
app.disable('x-powered-by');

// 2. Security headers (allow iframe embedding for AI Studio preview)
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(createSessionMiddleware());

// 3. Health check & Telegram webhook
app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    uptime_sec: Math.floor(process.uptime()),
    bot: botManager.getStatus(),
  });
});

app.post('/telegram/webhook', (req, res) => {
  botManager.handleWebhookUpdate(req, res);
});

// 4. Mini App API & static frontend
app.use('/api/miniapp', createMiniAppRouter(botManager));
app.use('/app', express.static(path.join(__dirname, 'public', 'miniapp')));
app.get(/^\/app(?:\/.*)?$/, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'miniapp', 'index.html'));
});

// 5. Admin API & static panel
app.use('/api', createAdminRouter(botManager));
app.use(express.static(path.join(__dirname, 'public')));

app.get(/.*/, (req, res, next) => {
  if (
    req.path.startsWith('/api/') ||
    req.path === '/app' ||
    req.path.startsWith('/app/') ||
    req.path === '/healthz' ||
    req.path === '/telegram/webhook'
  ) {
    return next();
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 5. Hourly maintenance: session cleanup & auto-backup
const maintenanceTimer = setInterval(() => {
  cleanupExpiredSessions();
  runAutoBackupIfNeeded().catch(() => {});
}, 60 * 60 * 1000);
if (maintenanceTimer.unref) maintenanceTimer.unref();

// Periodic retention check for Stars-promoted channels (every 15 min)
const retentionTimer = setInterval(() => {
  if (botManager.bot?.telegram) {
    runRetentionChecks(botManager.bot.telegram).catch(() => {});
  }
}, 15 * 60 * 1000);
if (retentionTimer.unref) retentionTimer.unref();

// Run initial auto-backup & retention check shortly after startup
setTimeout(() => {
  runAutoBackupIfNeeded().catch(() => {});
  if (botManager.bot?.telegram) {
    runRetentionChecks(botManager.bot.telegram).catch(() => {});
  }
}, 15000).unref();

// 6. Start server and bot
const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Admin panel & server listening on port ${PORT}`);
  botManager.startIfConfigured().catch((err) => {
    console.error('Bot startup error:', err.message);
  });
});

// 7. Graceful shutdown
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error('Forced exit after 10s shutdown timeout.');
    process.exit(1);
  }, 10000);
  if (forceTimer.unref) forceTimer.unref();

  clearInterval(maintenanceTimer);
  clearInterval(retentionTimer);

  await new Promise((resolve) => {
    server.close(() => resolve());
  });

  await botManager.stop();
  closeDb();
  clearTimeout(forceTimer);
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
