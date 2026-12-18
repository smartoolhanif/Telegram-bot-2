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

  test('35. Final ledger consistency passes for every user in database', () => {
    const users = getDb().prepare(`SELECT id FROM users`).all();
    assert.ok(users.length >= 6);
    for (const u of users) {
      const check = verifyLedgerConsistency(u.id);
      assert.strictEqual(check.consistent, true, `Ledger mismatch for user ${u.id}`);
    }
  });

  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(TEST_DB + suffix)) fs.unlinkSync(TEST_DB + suffix);
  }

  console.log(`\nAll ${passed}/35 tests passed.`);
}

main().catch((err) => {
  console.error('Test run failed:', err);
  process.exit(1);
});
