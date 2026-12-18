'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TEST_DB = path.join(__dirname, '..', 'data', 'test-logic.sqlite');
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(TEST_DB + suffix)) fs.unlinkSync(TEST_DB + suffix);
}

const { initDb, getDb, closeDb } = require('../database/db');
initDb(TEST_DB);

const { seedDefaults, saveSettings, parseChannelLink, isIpAllowed } = require('../services/settings');
const {
  coinsToUnits,
  unitsToCoins,
  formatCoins,
  formatBdt,
  calculateCommissionUnits,
  unitsToPoisha,
} = require('../services/money');
const {
  getWallet,
  verifyLedgerConsistency,
  adminAdjustBalance,
} = require('../services/ledger');
const {
  normalizePaymentMethod,
  validatePaymentNumber,
  maskPaymentNumber,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
  bulkApproveWithdrawals,
  bulkRejectWithdrawals,
} = require('../services/withdrawals');
const {
  registerOrTouchUser,
  completeOnboardingAndReward,
  parseReferralCodeFromPayload,
  extractStartPayloadFromContext,
  ensureOfficialReferrerUser,
  getUserReferralStats,
  getRecentReferralDiagnostics,
} = require('../bot/referral');
const { encryptSecret, decryptSecret, maskToken } = require('../services/secrets');
const {
  claimDailyBonus,
  createTask,
  listTasksForUser,
  claimTaskReward,
  evaluateAndAwardRankUp,
} = require('../services/gamification');
const { createPromo } = require('../services/promos');
const {
  generateSecretBase32,
  generateHotp,
  verifyTotp,
  generateBackupCodes,
  consumeBackupCode,
} = require('../services/totp');
const { validateBroadcastHtml } = require('../services/broadcast');
const { verifyTelegramInitData } = require('../miniapp/routes');
const { verifyUserChannels } = require('../services/channelCheck');
const {
  calculateStarsPrice,
  createStarsOrder,
  validatePreCheckoutQuery,
  handleSuccessfulPayment,
  listPromotedChannelTasksForUser,
  verifyAndClaimChannelCampaign,
  clawbackJoinAndFreeSlot,
  runRetentionChecks,
  refundStarsOrder,
  getStarsDashboardStats,
} = require('../services/stars');

seedDefaults();

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function main() {
  console.log('Running financial, security & feature logic tests...');

  test('1. Coin to unit scale (1 coin = 10,000 units)', () => {
    assert.strictEqual(coinsToUnits(25), 250000);
    assert.strictEqual(unitsToCoins(250000), 25);
  });

  test('2. Exact fractional commission calculation (7.5% of 25 = 1.875)', () => {
    const units = calculateCommissionUnits(coinsToUnits(25), 7.5);
    assert.strictEqual(units, 18750);
    assert.strictEqual(unitsToCoins(units), 1.875);
  });

  test('3. Bangladeshi digit grouping & BDT formatting', () => {
    assert.strictEqual(formatCoins(coinsToUnits(100000)), '100,000');
    assert.strictEqual(formatBdt(unitsToPoisha(coinsToUnits(25), 100)), '৳0.25');
    assert.strictEqual(formatBdt(100000), '৳1,000');
  });

  test('4. AES-256-GCM secret encryption & token masking', () => {
    const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    const enc = encryptSecret(token);
    assert.notStrictEqual(enc, token);
    assert.strictEqual(decryptSecret(enc), token);
    assert.strictEqual(maskToken(token), '123456789:••••fghi');
  });

  test('5. Public & private channel link parsing', () => {
    const pub = parseChannelLink('https://t.me/my_channel');
    assert.strictEqual(pub.channel_username, '@my_channel');
    assert.strictEqual(pub.channel_invite_url, 'https://t.me/my_channel');

    const priv = parseChannelLink('https://t.me/+AbCdEf123', '-1001234567890');
    assert.strictEqual(priv.channel_username, '-1001234567890');
    assert.strictEqual(priv.channel_invite_url, 'https://t.me/+AbCdEf123');
  });

  test('6. Register User A (organic) with unique 6-7 char ref_code', () => {
    const { user, isNew } = registerOrTouchUser({ id: 1001, username: 'alice', first_name: 'Alice' });
    assert.strictEqual(isNew, true);
    assert.ok(user.ref_code.length >= 6 && user.ref_code.length <= 7);
    assert.strictEqual(user.referred_by, null);
  });

  test('7. Self-referral is ignored on registration', () => {
    const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
    const { user } = registerOrTouchUser({ id: 1001, first_name: 'Alice' }, `r${a.ref_code}`);
    assert.strictEqual(user.referred_by, null);
  });

  test('8. Register User B referred by A (pending until verified)', () => {
    const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
    const { user: b, isNew } = registerOrTouchUser({ id: 1002, username: 'bob', first_name: 'Bob' }, `r${a.ref_code}`);
    assert.strictEqual(isNew, true);
    assert.strictEqual(b.referred_by, 1001);
    assert.strictEqual(getWallet(1001).balance_units, 0);
  });

  test('9. Existing user cannot be attached to a referrer later', () => {
    const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
    registerOrTouchUser({ id: 1009, first_name: 'Existing' });
    const { user } = registerOrTouchUser({ id: 1009, first_name: 'Existing' }, `r${a.ref_code}`);
    assert.strictEqual(user.referred_by, null);
  });

  test('10. Onboarding completion pays A 25 coins', () => {
    const res = completeOnboardingAndReward(1002);
    assert.strictEqual(res.rewarded, true);
    assert.strictEqual(res.rewardUnits, coinsToUnits(25));
    assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(25));
  });

  test('11. Duplicate onboarding call is idempotent (no double reward)', () => {
    const res = completeOnboardingAndReward(1002);
    assert.strictEqual(res.rewarded, false);
    assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(25));
  });

  test('12. Register User C via B -> B gets 25 coins, A gets 2.5 commission (10%)', () => {
    const b = getDb().prepare(`SELECT * FROM users WHERE id = 1002`).get();
    registerOrTouchUser({ id: 1003, username: 'carol', first_name: 'Carol' }, `r${b.ref_code}`);
    const res = completeOnboardingAndReward(1003);
    assert.strictEqual(res.rewarded, true);
    assert.strictEqual(res.referrerId, 1002);
    assert.strictEqual(res.uplineId, 1001);
    assert.strictEqual(res.commissionUnits, coinsToUnits(2.5));
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(25));
    assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(27.5));
  });

  test('13. Single-level commission: D via C pays C & B, A gets nothing', () => {
    const c = getDb().prepare(`SELECT * FROM users WHERE id = 1003`).get();
    registerOrTouchUser({ id: 1004, username: 'dave', first_name: 'Dave' }, `r${c.ref_code}`);
    const res = completeOnboardingAndReward(1004);
    assert.strictEqual(res.referrerId, 1003);
    assert.strictEqual(res.uplineId, 1002);
    assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(27.5));
  });

  test('14. Blocked referrer earns no reward and referral is rejected', () => {
    getDb().prepare(`UPDATE users SET is_blocked = 1 WHERE id = 1004`).run();
    const d = getDb().prepare(`SELECT * FROM users WHERE id = 1004`).get();
    registerOrTouchUser({ id: 1005, first_name: 'Eve' }, `r${d.ref_code}`);
    const res = completeOnboardingAndReward(1005);
    assert.strictEqual(res.rewarded, false);
    assert.strictEqual(res.rejected, true);
    assert.strictEqual(getWallet(1004).balance_units, 0);
  });

  test('15. Immutable ledger blocks UPDATE and DELETE on transactions', () => {
    const tx = getDb().prepare(`SELECT id FROM transactions LIMIT 1`).get();
    assert.throws(() => {
      getDb().prepare(`UPDATE transactions SET amount_units = 0 WHERE id = ?`).run(tx.id);
    });
    assert.throws(() => {
      getDb().prepare(`DELETE FROM transactions WHERE id = ?`).run(tx.id);
    });
  });

  test('16. Admin credit, deduct, and set balance without generating commission', () => {
    const beforeA = getWallet(1001).balance_units;
    const beforeB = getWallet(1002).balance_units; // 27.5 (25 reward + 2.5 commission from D->C)
    adminAdjustBalance({ userId: 1002, action: 'add', coins: 3000, reason: 'Bonus' });
    assert.strictEqual(getWallet(1002).balance_units, beforeB + coinsToUnits(3000));
    assert.strictEqual(getWallet(1001).balance_units, beforeA); // no commission

    adminAdjustBalance({ userId: 1002, action: 'deduct', coins: 27.5, reason: 'Correction' });
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(3000));

    adminAdjustBalance({ userId: 1002, action: 'set', coins: 5000, reason: 'Set exact' });
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
  });

  test('17. Admin deduction cannot take balance below 0', () => {
    assert.throws(() => {
      adminAdjustBalance({ userId: 1002, action: 'deduct', coins: 999999, reason: 'Overdraft' });
    });
  });

  test('18. Ledger consistency check passes for all users', () => {
    for (const uid of [1001, 1002, 1003, 1004]) {
      const check = verifyLedgerConsistency(uid);
      assert.strictEqual(check.consistent, true);
    }
  });

  test('19. bKash / Nagad / Rocket payment method & BD number validation + masking', () => {
    assert.strictEqual(normalizePaymentMethod('bKash').method, 'bkash');
    assert.strictEqual(normalizePaymentMethod('NAGAD').method, 'nagad');
    assert.strictEqual(normalizePaymentMethod('Rocket').method, 'rocket');
    assert.strictEqual(normalizePaymentMethod('upi').valid, false);
    assert.strictEqual(validatePaymentNumber('+8801712-345678').number, '01712345678');
    assert.strictEqual(validatePaymentNumber('01234567890').valid, false);
    assert.strictEqual(maskPaymentNumber('01712345678'), '017••••5678');
  });

  test('20. Withdrawal limits & bKash/Nagad requirement enforced', () => {
    assert.throws(() => createWithdrawalRequest({ userId: 1002, amountTaka: 25 })); // no payment account
    getDb()
      .prepare(`UPDATE users SET payment_method = 'bkash', payment_number = '01712345678', upi_id = 'bKash: 01712345678' WHERE id = 1002`)
      .run();
    assert.throws(() => createWithdrawalRequest({ userId: 1002, amountTaka: 10 })); // below min 25
    assert.throws(() => createWithdrawalRequest({ userId: 1002, amountTaka: 2000 })); // above max 1000
  });

  test('21. Withdrawal reserve & user cancel refunds coins', () => {
    const w = createWithdrawalRequest({ userId: 1002, amountTaka: 25 });
    assert.strictEqual(w.status, 'pending');
    assert.strictEqual(w.payment_method, 'bkash');
    assert.strictEqual(w.payment_number, '01712345678');
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(2500));
    assert.strictEqual(getWallet(1002).reserved_units, coinsToUnits(2500));

    const cancelled = cancelWithdrawalByUser({ userId: 1002, withdrawalId: w.id });
    assert.strictEqual(cancelled.status, 'cancelled');
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
    assert.strictEqual(getWallet(1002).reserved_units, 0);
  });

  test('22. Admin reject withdrawal requires reason and refunds coins', () => {
    const w = createWithdrawalRequest({ userId: 1002, amountTaka: 25 });
    assert.throws(() => rejectWithdrawal({ withdrawalId: w.id, reason: '' }));
    const rej = rejectWithdrawal({ withdrawalId: w.id, reason: 'Invalid bKash number' });
    assert.strictEqual(rej.status, 'rejected');
    assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
    assert.strictEqual(getWallet(1002).reserved_units, 0);
  });

  test('23. Admin approve -> mark paid moves reserved to total_withdrawn', () => {
    getDb()
      .prepare(`UPDATE users SET payment_method = 'nagad', payment_number = '01812345678', upi_id = 'Nagad: 01812345678' WHERE id = 1002`)
      .run();
    const w = createWithdrawalRequest({ userId: 1002, amountTaka: 25 });
    assert.strictEqual(w.payment_method, 'nagad');
    const app = approveWithdrawal({ withdrawalId: w.id, note: 'Checked' });
    assert.strictEqual(app.status, 'approved');

    const paid = markWithdrawalPaid({ withdrawalId: w.id, paymentRef: 'TRX998877' });
    assert.strictEqual(paid.status, 'paid');
    assert.strictEqual(paid.payment_ref, 'TRX998877');
    assert.strictEqual(getWallet(1002).reserved_units, 0);
    assert.strictEqual(getWallet(1002).total_withdrawn_units, coinsToUnits(2500));
    assert.strictEqual(verifyLedgerConsistency(1002).consistent, true);
  });

  test('24. Paid withdrawal cannot be rejected afterwards', () => {
    const paidRow = getDb().prepare(`SELECT id FROM withdrawals WHERE status = 'paid' LIMIT 1`).get();
    assert.throws(() => rejectWithdrawal({ withdrawalId: paidRow.id, reason: 'Too late' }));
  });

  test('25. Blocked user cannot create withdrawal request', () => {
    getDb().prepare(`UPDATE users SET is_blocked = 1 WHERE id = 1002`).run();
    assert.throws(() => createWithdrawalRequest({ userId: 1002, amountTaka: 25 }));
  });

  // ── Phase 2 / 3 / 4 Feature Tests ──────────────────────────────────────────
  test('26. Daily bonus claim, idempotency, and multi-day streak growth', () => {
    const day1 = Date.UTC(2026, 0, 10, 4, 0, 0); // 10:00 AM BST on 2026-01-10
    const before = getWallet(1001).balance_units;
    const claim1 = claimDailyBonus(1001, day1);
    assert.strictEqual(claim1.alreadyClaimed, false);
    assert.strictEqual(claim1.streak, 1);
    assert.strictEqual(claim1.rewardUnits, coinsToUnits(5));
    assert.strictEqual(getWallet(1001).balance_units, before + coinsToUnits(5));

    const dup = claimDailyBonus(1001, day1 + 3600 * 1000);
    assert.strictEqual(dup.alreadyClaimed, true);
    assert.strictEqual(getWallet(1001).balance_units, before + coinsToUnits(5));

    const day2 = day1 + 24 * 60 * 60 * 1000;
    const claim2 = claimDailyBonus(1001, day2);
    assert.strictEqual(claim2.alreadyClaimed, false);
    assert.strictEqual(claim2.streak, 2);
    assert.strictEqual(claim2.rewardUnits, coinsToUnits(7)); // 5 base + 2 streak bonus
  });

  test('27. Promo multiplier event doubles referral reward & commission', () => {
    const now = Date.now();
    const promo = createPromo({
      name: 'Eid 2x Bonus',
      type: 'referral_multiplier',
      multiplier: 2,
      starts_at: now - 60000,
      ends_at: now + 3600000,
      active: true,
    });
    assert.strictEqual(promo.multiplier, 2);

    const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
    registerOrTouchUser({ id: 2001, first_name: 'PromoParent' }, `r${a.ref_code}`);
    completeOnboardingAndReward(2001);

    const parent = getDb().prepare(`SELECT * FROM users WHERE id = 2001`).get();
    registerOrTouchUser({ id: 2002, first_name: 'PromoChild' }, `r${parent.ref_code}`);
    const beforeA = getWallet(1001).balance_units;
    const res = completeOnboardingAndReward(2002);
    assert.strictEqual(res.rewardUnits, coinsToUnits(50)); // 25 * 2
    assert.strictEqual(res.commissionUnits, coinsToUnits(5)); // 10% of 50
    assert.strictEqual(getWallet(2001).balance_units, coinsToUnits(50));
    assert.strictEqual(getWallet(1001).balance_units, beforeA + coinsToUnits(5));

    getDb().prepare(`UPDATE promo_events SET active = 0 WHERE id = ?`).run(promo.id);
  });

  test('28. Daily withdrawal limit (UTC+6) and max pending limit enforcement', () => {
    registerOrTouchUser({ id: 2003, first_name: 'Limiter' });
    adminAdjustBalance({ userId: 2003, action: 'add', coins: 50000, reason: 'Test liquidity' });
    getDb()
      .prepare(`UPDATE users SET payment_method = 'rocket', payment_number = '01912345678', upi_id = 'Rocket: 01912345678' WHERE id = 2003`)
      .run();

    saveSettings({
      daily_withdrawal_limit_per_user: '100',
      max_pending_withdrawals_per_user: '2',
    });

    const w1 = createWithdrawalRequest({ userId: 2003, amountTaka: 40 });
    const w2 = createWithdrawalRequest({ userId: 2003, amountTaka: 40 });
    assert.strictEqual(w1.payment_method, 'rocket');
    assert.strictEqual(w2.status, 'pending');

    // 3rd pending withdrawal blocked by MAX_PENDING (limit 2)
    assert.throws(
      () => createWithdrawalRequest({ userId: 2003, amountTaka: 25 }),
      (err) => err.code === 'MAX_PENDING'
    );

    // Approve & pay w1 so pending count drops to 1, leaving 60 Taka remaining today
    approveWithdrawal({ withdrawalId: w1.id });
    markWithdrawalPaid({ withdrawalId: w1.id, paymentRef: 'ROCKET1' });

    // Request 70 Taka exceeds daily limit (40 + 40 + 70 = 150 > 100)
    assert.throws(
      () => createWithdrawalRequest({ userId: 2003, amountTaka: 70 }),
      (err) => err.code === 'DAILY_LIMIT' && err.meta.remaining_bdt === 20
    );

    saveSettings({
      daily_withdrawal_limit_per_user: '0',
      max_pending_withdrawals_per_user: '0',
    });
  });

  test('29. Bulk approve and bulk reject & refund withdrawals', () => {
    adminAdjustBalance({ userId: 2003, action: 'add', coins: 20000, reason: 'Bulk test' });
    const b1 = createWithdrawalRequest({ userId: 2003, amountTaka: 25 });
    const b2 = createWithdrawalRequest({ userId: 2003, amountTaka: 30 });

    const appRes = bulkApproveWithdrawals({ ids: [b1.id, 999999], note: 'Batch 1' });
    assert.strictEqual(appRes.succeeded.length, 1);
    assert.strictEqual(appRes.failed.length, 1);

    const beforeRefund = getWallet(2003).balance_units;
    const rejRes = bulkRejectWithdrawals({ ids: [b2.id], reason: 'Invalid number' });
    assert.strictEqual(rejRes.succeeded.length, 1);
    assert.strictEqual(getWallet(2003).balance_units, beforeRefund + coinsToUnits(3000));
  });

  await testAsync('30. Tasks creation, claim, and duplicate prevention', async () => {
    const task = createTask({
      title: 'Visit Telegram Blog',
      title_bn: 'ব্লগ ভিজিট করুন',
      description: 'Read the announcement post',
      task_type: 'link',
      target_url: 'https://telegram.org/blog',
      reward_coins: 15,
    });
    const listBefore = listTasksForUser(2003);
    assert.ok(listBefore.some((t) => t.id === task.id && !t.completed));

    const balBefore = getWallet(2003).balance_units;
    const claim = await claimTaskReward({ userId: 2003, taskId: task.id });
    assert.strictEqual(claim.alreadyCompleted, false);
    assert.strictEqual(claim.rewardUnits, coinsToUnits(15));
    assert.strictEqual(getWallet(2003).balance_units, balBefore + coinsToUnits(15));

    const second = await claimTaskReward({ userId: 2003, taskId: task.id });
    assert.strictEqual(second.alreadyCompleted, true);
    assert.strictEqual(getWallet(2003).balance_units, balBefore + coinsToUnits(15));
  });

  test('31. Rank-up evaluation awards one-time rank bonus once', () => {
    saveSettings({ rank_bronze_min: '1', rank_bronze_bonus: '40' });
    registerOrTouchUser({ id: 2004, first_name: 'RankTester' });
    const rt = getDb().prepare(`SELECT * FROM users WHERE id = 2004`).get();
    registerOrTouchUser({ id: 2005, first_name: 'RankFriend' }, `r${rt.ref_code}`);
    const rewardRes = completeOnboardingAndReward(2005);
    assert.strictEqual(rewardRes.rankUp.rankedUp, true);
    assert.strictEqual(rewardRes.rankUp.rank.key, 'bronze');
    assert.strictEqual(rewardRes.rankUp.bonusUnits, coinsToUnits(40));

    // Re-evaluating rank up does NOT double-award bonus
    const secondEval = evaluateAndAwardRankUp(2004);
    assert.strictEqual(secondEval.rankedUp, false);
    assert.strictEqual(getWallet(2004).balance_units, coinsToUnits(25 + 40));
  });

  test('32. RFC 6238 TOTP generation, verification & single-use backup codes', () => {
    const secret = generateSecretBase32();
    const now = Date.now();
    const counter = Math.floor(now / 1000 / 30);
    const code = generateHotp(secret, counter);
    assert.strictEqual(verifyTotp(secret, code, { now }), true);
    assert.strictEqual(verifyTotp(secret, '000000', { now: now + 600000 }), false);

    const { codes, hashed } = generateBackupCodes(4);
    assert.strictEqual(codes.length, 4);
    const stored = JSON.stringify(hashed);
    const c1 = consumeBackupCode(stored, codes[0]);
    assert.strictEqual(c1.matched, true);
    assert.strictEqual(c1.remainingCount, 3);
    const replay = consumeBackupCode(c1.updatedJson, codes[0]);
    assert.strictEqual(replay.matched, false);
  });

  test('33. Mini App Telegram initData HMAC-SHA256 verification', () => {
    const botToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    const authDate = Math.floor(Date.now() / 1000);
    const userJson = JSON.stringify({ id: 555001, first_name: 'MiniUser', username: 'miniuser' });

    function signParams(obj) {
      const pairs = Object.entries(obj).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const dcs = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
      const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
      const hash = crypto.createHmac('sha256', secretKey).update(dcs).digest('hex');
      const sp = new URLSearchParams({ ...obj, hash });
      return sp.toString();
    }

    const validData = signParams({ auth_date: String(authDate), query_id: 'AAH', user: userJson });
    const okRes = verifyTelegramInitData(validData, botToken);
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(okRes.user.id, 555001);

    // Tampered user payload fails
    const tampered = validData.replace('MiniUser', 'Hacker');
    assert.strictEqual(verifyTelegramInitData(tampered, botToken).ok, false);

    // Wrong bot token fails
    assert.strictEqual(verifyTelegramInitData(validData, '999999:WRONGTOKEN_WRONGTOKEN_WRONGTOKEN_12345').ok, false);

    // Expired auth_date fails (> 24h old)
    const oldData = signParams({ auth_date: String(authDate - 90000), user: userJson });
    assert.strictEqual(verifyTelegramInitData(oldData, botToken, 86400).ok, false);
  });

  test('34. Broadcast HTML sanitization & admin IP allowlist check', () => {
    assert.throws(() => validateBroadcastHtml('<script>alert(1)</script>'));
    assert.strictEqual(validateBroadcastHtml('<b>Hello</b>'), '<b>Hello</b>');

    saveSettings({ admin_ip_allowlist: '203.0.113.5, 198.51.100.*' });
    assert.strictEqual(isIpAllowed('127.0.0.1'), true); // localhost always exempt
    assert.strictEqual(isIpAllowed('::ffff:203.0.113.5'), true);
    assert.strictEqual(isIpAllowed('198.51.100.42'), true);
    assert.strictEqual(isIpAllowed('192.0.2.9'), false);
    saveSettings({ admin_ip_allowlist: '' });
  });

  // ── Part 1: Referral Fix & Diagnostics ─────────────────────────────────────
  test('35. Start payload extraction works in bot.use context & parses formats', () => {
    // Simulate Telegraf ctx inside bot.use() before bot.start() sets ctx.startPayload
    const ctxInUse = { message: { text: '/start rAbC234' } };
    assert.strictEqual(extractStartPayloadFromContext(ctxInUse), 'rAbC234');
    assert.strictEqual(extractStartPayloadFromContext({ message: { text: '/start@MyBot ref_xy7890' } }), 'ref_xy7890');
    assert.strictEqual(extractStartPayloadFromContext({ startPayload: 'r9988aa' }), 'r9988aa');

    assert.strictEqual(parseReferralCodeFromPayload('rAbC234').code, 'abc234');
    assert.strictEqual(parseReferralCodeFromPayload('ref_xy7890').code, 'xy7890');
    assert.strictEqual(parseReferralCodeFromPayload('plain6').code, 'plain6');
    assert.strictEqual(parseReferralCodeFromPayload('bad!payload').reason, 'payload_invalid');
  });

  test('36. Official admin referrer provisioning & attribution end-to-end', () => {
    const official = ensureOfficialReferrerUser();
    assert.ok(official && official.id);
    assert.strictEqual(official.is_verified, 1);
    assert.ok(official.ref_code.length >= 6);

    const balBefore = getWallet(official.id).balance_units;
    const { user: newbie, isNew, referralStatus } = registerOrTouchUser(
      { id: 3001, username: 'newbie3001', first_name: 'Newbie' },
      `r${official.ref_code}`,
      'bot'
    );
    assert.strictEqual(isNew, true);
    assert.strictEqual(referralStatus, 'pending');
    assert.strictEqual(newbie.referred_by, official.id);

    const statsPending = getUserReferralStats(official.id);
    assert.strictEqual(statsPending.pending, 1);

    const comp = completeOnboardingAndReward(3001);
    assert.strictEqual(comp.rewarded, true);
    const expectedDelta = coinsToUnits(25) + (comp.rankUp && comp.rankUp.rankedUp ? comp.rankUp.bonusUnits : 0);
    assert.strictEqual(getWallet(official.id).balance_units, balBefore + expectedDelta);

    const statsDone = getUserReferralStats(official.id);
    assert.strictEqual(statsDone.successful, 1);
    assert.strictEqual(statsDone.pending, 0);
  });

  test('37. Referral rejection reasons logged cleanly in referral_logs', () => {
    registerOrTouchUser({ id: 3002, first_name: 'UnverifiedRef' }, '', 'bot');
    const unverifiedRef = getDb().prepare(`SELECT * FROM users WHERE id = 3002`).get();

    // Missing referrer
    registerOrTouchUser({ id: 3003, first_name: 'BadRef' }, 'rzzzz99', 'bot');
    // Invalid payload
    registerOrTouchUser({ id: 3004, first_name: 'BadPay' }, 'r!!', 'bot');
    // Require verified referrer gate
    saveSettings({ require_verified_referrer: 'true' });
    registerOrTouchUser({ id: 3005, first_name: 'BlockedByUnver' }, `r${unverifiedRef.ref_code}`, 'bot');
    saveSettings({ require_verified_referrer: 'false' });

    const diag = getRecentReferralDiagnostics({ limit: 50 });
    const reasons = new Set(diag.summary.map((s) => s.reason));
    assert.ok(reasons.has('referrer_not_found'));
    assert.ok(reasons.has('payload_invalid'));
    assert.ok(reasons.has('referrer_not_verified'));
  });

  // ── Part 2: Strict Multi-Channel Verification & Failure Visibility ───────────
  await testAsync('38. Multi-channel verification requires ALL channels and surfaces API errors', async () => {
    saveSettings({
      channel_username: '@primary_ch',
      channel_invite_url: 'https://t.me/primary_ch',
      required_channels_json: JSON.stringify([
        { chat_id: '-100999888777', invite_url: 'https://t.me/+ExtraChan', label: 'VIP Group' },
      ]),
    });

    const recordedWarnings = [];
    const mockBotMgr = {
      setChannelCheckResult(chatId, ok, err) {
        recordedWarnings.push({ chatId, ok, err });
      },
    };

    registerOrTouchUser({ id: 3101, first_name: 'MultiChanUser' });
    let userRow = getDb().prepare(`SELECT * FROM users WHERE id = 3101`).get();

    // Case A: joined ch1, left ch2 -> unverified
    const partialTelegram = {
      async getChatMember(chatId) {
        if (chatId === '@primary_ch') return { status: 'member' };
        return { status: 'left' };
      },
    };
    const resPartial = await verifyUserChannels({ user: userRow, telegram: partialTelegram, botManager: mockBotMgr, force: true });
    assert.strictEqual(resPartial.joined, false);
    assert.strictEqual(resPartial.unjoined.length, 1);
    assert.strictEqual(resPartial.unjoined[0].chat_id, '-100999888777');
    assert.strictEqual(completeOnboardingAndReward(3101, { channelsVerified: false }).pendingVerification, true);

    // Case B: Telegram API error (bot not admin) -> surfaces error and keeps is_verified = 0
    const errTelegram = {
      async getChatMember(chatId) {
        if (chatId === '@primary_ch') return { status: 'member' };
        const e = new Error('Forbidden: member list is inaccessible');
        e.response = { description: 'Forbidden: member list is inaccessible' };
        throw e;
      },
    };
    userRow = getDb().prepare(`SELECT * FROM users WHERE id = 3101`).get();
    const resErr = await verifyUserChannels({ user: userRow, telegram: errTelegram, botManager: mockBotMgr, force: true });
    assert.strictEqual(resErr.ok, false);
    assert.strictEqual(resErr.joined, false);
    assert.strictEqual(resErr.errors.length, 1);
    assert.ok(recordedWarnings.some((w) => !w.ok && String(w.err).includes('administrator')));

    // Case C: joined ALL channels -> verified!
    const allJoinedTelegram = {
      async getChatMember() {
        return { status: 'member' };
      },
    };
    userRow = getDb().prepare(`SELECT * FROM users WHERE id = 3101`).get();
    const resOk = await verifyUserChannels({ user: userRow, telegram: allJoinedTelegram, botManager: mockBotMgr, force: true });
    assert.strictEqual(resOk.ok, true);
    assert.strictEqual(resOk.joined, true);
    userRow = getDb().prepare(`SELECT * FROM users WHERE id = 3101`).get();
    assert.strictEqual(userRow.is_verified, 1);

    // Case D: User leaves ch2 later -> recheck resets is_verified = 0 and blocks bonus, task, withdrawal
    const resLeftLater = await verifyUserChannels({ user: userRow, telegram: partialTelegram, botManager: mockBotMgr, force: true });
    assert.strictEqual(resLeftLater.joined, false);
    userRow = getDb().prepare(`SELECT * FROM users WHERE id = 3101`).get();
    assert.strictEqual(userRow.is_verified, 0);
    assert.throws(() => claimDailyBonus(3101), (e) => e.code === 'CHANNEL_NOT_VERIFIED');
    getDb()
      .prepare(`UPDATE users SET payment_method = 'bkash', payment_number = '01755556666', upi_id = 'bKash: 01755556666' WHERE id = 3101`)
      .run();
    adminAdjustBalance({ userId: 3101, action: 'add', coins: 5000, reason: 'Channel gate test' });
    assert.throws(() => createWithdrawalRequest({ userId: 3101, amountTaka: 25 }), (e) => e.code === 'CHANNEL_NOT_VERIFIED');

    // Clear required channels after test
    saveSettings({ channel_username: '', channel_invite_url: '', required_channels_json: '[]' });
  });

  // ── Part 3: Telegram Stars (XTR) Channel Promotion Marketplace ─────────────
  test('39. Stars price calculation with package discounts & bounds', () => {
    saveSettings({
      stars_enabled: 'true',
      stars_per_join: '2',
      reward_coins_per_join: '20',
      min_users: '10',
      max_users: '500',
      stars_packages: JSON.stringify([
        { joins: 20, discount_pct: 0 },
        { joins: 100, discount_pct: 10 },
      ]),
    });

    const p20 = calculateStarsPrice(20);
    assert.strictEqual(p20.starsAmount, 40);
    assert.strictEqual(p20.rewardUnitsPerJoin, coinsToUnits(20));

    const p100 = calculateStarsPrice(100);
    assert.strictEqual(p100.discountPct, 10);
    assert.strictEqual(p100.starsAmount, 180); // 200 * 0.9

    assert.throws(() => calculateStarsPrice(5)); // below min_users=10
    assert.throws(() => calculateStarsPrice(600)); // above max_users=500
  });

  test('40. Stars order creation, pre_checkout_query validation & payment idempotency', () => {
    registerOrTouchUser({ id: 4001, username: 'owner4001', first_name: 'Owner' });
    const channelInfo = {
      channelId: '-100555111222',
      channelUsername: '@promo_chan_1',
      channelTitle: 'Promo Channel 1',
      channelInviteUrl: 'https://t.me/promo_chan_1',
    };

    const { order, invoice } = createStarsOrder({
      ownerUserId: 4001,
      channelInfo,
      targetJoins: 20,
    });
    assert.strictEqual(invoice.currency, 'XTR');
    assert.strictEqual(invoice.provider_token, '');
    assert.strictEqual(order.stars_amount, 40);

    // Pre-checkout rejects tampered currency, owner, or amount
    assert.strictEqual(
      validatePreCheckoutQuery({
        fromUserId: 4001,
        payloadRaw: invoice.payload,
        currency: 'USD',
        totalAmount: 40,
      }).ok,
      false
    );
    assert.strictEqual(
      validatePreCheckoutQuery({
        fromUserId: 9999,
        payloadRaw: invoice.payload,
        currency: 'XTR',
        totalAmount: 40,
      }).ok,
      false
    );
    assert.strictEqual(
      validatePreCheckoutQuery({
        fromUserId: 4001,
        payloadRaw: invoice.payload,
        currency: 'XTR',
        totalAmount: 1,
      }).ok,
      false
    );
    assert.strictEqual(
      validatePreCheckoutQuery({
        fromUserId: 4001,
        payloadRaw: invoice.payload,
        currency: 'XTR',
        totalAmount: 40,
      }).ok,
      true
    );

    // Successful payment activates campaign
    const payRes1 = handleSuccessfulPayment({
      fromUserId: 4001,
      payment: {
        telegram_payment_charge_id: 'tg_charge_001',
        provider_payment_charge_id: 'prov_001',
        currency: 'XTR',
        total_amount: 40,
        invoice_payload: invoice.payload,
      },
    });
    assert.strictEqual(payRes1.ok, true);
    assert.strictEqual(payRes1.alreadyProcessed, false);
    assert.strictEqual(payRes1.campaign.status, 'active');

    // Duplicate delivery with same charge_id is idempotent
    const payResDup = handleSuccessfulPayment({
      fromUserId: 4001,
      payment: {
        telegram_payment_charge_id: 'tg_charge_001',
        currency: 'XTR',
        total_amount: 40,
        invoice_payload: invoice.payload,
      },
    });
    assert.strictEqual(payResDup.alreadyProcessed, true);
    assert.strictEqual(payResDup.campaign.id, payRes1.campaign.id);
  });

  await testAsync('41. Channel tasks: owner blocked, atomic join cap, 1 reward per channel ever', async () => {
    registerOrTouchUser({ id: 4010, first_name: 'SmallOwner' });
    registerOrTouchUser({ id: 4011, first_name: 'Joiner1' });
    registerOrTouchUser({ id: 4012, first_name: 'Joiner2' });
    registerOrTouchUser({ id: 4013, first_name: 'Joiner3' });

    // Create 2-join campaign via direct order + payment (temporarily allow min_users=2)
    saveSettings({ min_users: '2' });
    const { invoice } = createStarsOrder({
      ownerUserId: 4010,
      channelInfo: {
        channelId: '-100777000111',
        channelUsername: '@small_cap_ch',
        channelTitle: 'Small Cap',
        channelInviteUrl: 'https://t.me/small_cap_ch',
      },
      targetJoins: 2,
    });
    const { campaign } = handleSuccessfulPayment({
      fromUserId: 4010,
      payment: {
        telegram_payment_charge_id: 'tg_charge_cap_1',
        currency: 'XTR',
        total_amount: invoice.prices[0].amount,
        invoice_payload: invoice.payload,
      },
    });
    saveSettings({ min_users: '10' });

    // Owner should not see own campaign in tasks and cannot claim it
    assert.strictEqual(listPromotedChannelTasksForUser(4010).some((t) => t.id === campaign.id), false);
    const mockTgJoined = {
      async getChatMember() {
        return { status: 'member' };
      },
    };
    await assert.rejects(() =>
      verifyAndClaimChannelCampaign({ userId: 4010, campaignId: campaign.id, telegram: mockTgJoined })
    );

    // Joiner1 & Joiner2 succeed and campaign completes at 2/2
    const j1 = await verifyAndClaimChannelCampaign({ userId: 4011, campaignId: campaign.id, telegram: mockTgJoined });
    assert.strictEqual(j1.alreadyCompleted, false);
    assert.strictEqual(j1.rewardUnits, coinsToUnits(20));
    assert.strictEqual(getWallet(4011).balance_units, coinsToUnits(20));

    // Re-claiming same campaign is idempotent
    const j1Dup = await verifyAndClaimChannelCampaign({ userId: 4011, campaignId: campaign.id, telegram: mockTgJoined });
    assert.strictEqual(j1Dup.alreadyCompleted, true);
    assert.strictEqual(getWallet(4011).balance_units, coinsToUnits(20));

    const j2 = await verifyAndClaimChannelCampaign({ userId: 4012, campaignId: campaign.id, telegram: mockTgJoined });
    assert.strictEqual(j2.campaignCompleted, true);
    assert.strictEqual(j2.campaign.status, 'completed');

    // Joiner3 rejected because campaign hit target_joins=2
    await assert.rejects(() =>
      verifyAndClaimChannelCampaign({ userId: 4013, campaignId: campaign.id, telegram: mockTgJoined })
    );
  });

  await testAsync('42. Retention clawback: deducts balance, creates debt/flag on spend, reactivates slot', async () => {
    // Joiner1 (4011) still has 20 coins -> full clawback, no debt, reactivates completed campaign!
    const campRow = getDb().prepare(`SELECT * FROM campaigns WHERE channel_id = '-100777000111'`).get();
    const join1 = getDb()
      .prepare(`SELECT * FROM campaign_joins WHERE campaign_id = ? AND user_id = 4011`)
      .get(campRow.id);
    // Backdate verified_at by 1 hour so retention checker picks it up
    getDb()
      .prepare(`UPDATE campaign_joins SET verified_at = ? WHERE campaign_id = ?`)
      .run(Date.now() - 3600 * 1000, campRow.id);

    // Joiner2 (4012) spends 15 coins (via admin_debit) before leaving -> only 5 coins remain, 15 debt + flagged
    adminAdjustBalance({ userId: 4012, action: 'deduct', coins: 15, reason: 'Spent before leaving' });

    const mockRetentionTg = {
      async getChatMember(chatId, userId) {
        if (userId === 4011 || userId === 4012) return { status: 'left' };
        return { status: 'member' };
      },
    };
    const retRes = await runRetentionChecks(mockRetentionTg);
    assert.strictEqual(retRes.left, 2);

    assert.strictEqual(getWallet(4011).balance_units, 0);
    assert.strictEqual(getWallet(4011).debt_units, 0);

    // Joiner2 had 5 coins -> balance becomes 0, debt = 15 coins, is_flagged = 1
    assert.strictEqual(getWallet(4012).balance_units, 0);
    assert.strictEqual(getWallet(4012).debt_units, coinsToUnits(15));
    const u4012 = getDb().prepare(`SELECT * FROM users WHERE id = 4012`).get();
    assert.strictEqual(u4012.is_flagged, 1);

    // Campaign reactivated from completed -> active with delivered_joins = 0 and replacement_slots = 2
    const campAfter = getDb().prepare(`SELECT * FROM campaigns WHERE id = ?`).get(campRow.id);
    assert.strictEqual(campAfter.status, 'active');
    assert.strictEqual(campAfter.delivered_joins, 0);
    assert.strictEqual(campAfter.replacement_slots, 2);

    // Joiner1 cannot re-farm the same channel even after reactivation
    const mockJoined = { async getChatMember() { return { status: 'member' }; } };
    const refarmAttempt = await verifyAndClaimChannelCampaign({
      userId: 4011,
      campaignId: campRow.id,
      telegram: mockJoined,
    });
    assert.strictEqual(refarmAttempt.alreadyCompleted, true);
    assert.strictEqual(getWallet(4011).balance_units, 0);
  });

  await testAsync('43. Daily channel task cap enforced cleanly', async () => {
    saveSettings({ daily_channel_task_cap: '1', min_users: '5' });
    registerOrTouchUser({ id: 4020, first_name: 'CapWorker' });
    const { invoice: invA } = createStarsOrder({
      ownerUserId: 4001,
      channelInfo: {
        channelId: '-100888000001',
        channelUsername: '@cap_ch_1',
        channelTitle: 'Cap 1',
        channelInviteUrl: 'https://t.me/cap_ch_1',
      },
      targetJoins: 5,
    });
    const { campaign: campA } = handleSuccessfulPayment({
      fromUserId: 4001,
      payment: {
        telegram_payment_charge_id: 'tg_cap_a',
        currency: 'XTR',
        total_amount: invA.prices[0].amount,
        invoice_payload: invA.payload,
      },
    });
    const { invoice: invB } = createStarsOrder({
      ownerUserId: 4001,
      channelInfo: {
        channelId: '-100888000002',
        channelUsername: '@cap_ch_2',
        channelTitle: 'Cap 2',
        channelInviteUrl: 'https://t.me/cap_ch_2',
      },
      targetJoins: 5,
    });
    const { campaign: campB } = handleSuccessfulPayment({
      fromUserId: 4001,
      payment: {
        telegram_payment_charge_id: 'tg_cap_b',
        currency: 'XTR',
        total_amount: invB.prices[0].amount,
        invoice_payload: invB.payload,
      },
    });

    const mockTg = { async getChatMember() { return { status: 'member' }; } };
    await verifyAndClaimChannelCampaign({ userId: 4020, campaignId: campA.id, telegram: mockTg });
    await assert.rejects(
      () => verifyAndClaimChannelCampaign({ userId: 4020, campaignId: campB.id, telegram: mockTg }),
      /Daily channel task limit/
    );
    saveSettings({ daily_channel_task_cap: '20', min_users: '10' });
  });

  await testAsync('44. Paid payment mismatch creates paid_needs_attention & 0-join refund succeeds', async () => {
    const { order: badOrder, invoice: badInv } = createStarsOrder({
      ownerUserId: 4001,
      channelInfo: {
        channelId: '-100999000111',
        channelUsername: '@refund_ch',
        channelTitle: 'Refund Test Channel',
        channelInviteUrl: 'https://t.me/refund_ch',
      },
      targetJoins: 20,
    });

    // Simulate payment where another campaign already blocked activation OR amount mismatch
    const attentionRes = handleSuccessfulPayment({
      fromUserId: 4001,
      payment: {
        telegram_payment_charge_id: 'tg_charge_mismatch',
        currency: 'XTR',
        total_amount: 10, // mismatch (expected 40)
        invoice_payload: badInv.payload,
      },
    });
    assert.strictEqual(attentionRes.needsAttention, true);
    assert.strictEqual(attentionRes.order.status, 'paid_needs_attention');

    // Refund order with 0 delivered joins
    let refundApiArgs = null;
    const mockRefundTg = {
      async callApi(method, params) {
        if (method === 'refundStarPayment') refundApiArgs = params;
        return true;
      },
    };
    const refunded = await refundStarsOrder({
      orderId: badOrder.order_id,
      telegram: mockRefundTg,
      reason: 'Amount mismatch recovery',
    });
    assert.strictEqual(refunded.status, 'refunded');
    assert.deepStrictEqual(refundApiArgs, {
      user_id: 4001,
      telegram_payment_charge_id: 'tg_charge_mismatch',
    });

    // Cannot refund an order whose campaign already delivered joins (>0)
    const campWithJoins = getDb()
      .prepare(`SELECT order_id FROM campaigns WHERE delivered_joins > 0 LIMIT 1`)
      .get();
    assert.ok(campWithJoins);
    await assert.rejects(() =>
      refundStarsOrder({ orderId: campWithJoins.order_id, telegram: mockRefundTg, reason: 'Should fail' })
    );

    const stats = getStarsDashboardStats(Date.now() - 86400000);
    assert.ok(stats.totalStarsEarned > 0);
    assert.strictEqual(stats.totalStarsRefunded, 40);
  });

  test('45. Final ledger consistency passes for every user in database', () => {
    const users = getDb().prepare(`SELECT id FROM users`).all();
    assert.ok(users.length >= 12);
    for (const u of users) {
      const check = verifyLedgerConsistency(u.id);
      assert.strictEqual(check.consistent, true, `Ledger mismatch for user ${u.id}`);
    }
  });

  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(TEST_DB + suffix)) fs.unlinkSync(TEST_DB + suffix);
  }

  console.log(`\nAll ${passed}/45 tests passed.`);
}

main().catch((err) => {
  console.error('Test run failed:', err);
  process.exit(1);
});
