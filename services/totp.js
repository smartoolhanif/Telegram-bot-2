'use strict';

const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) {
      throw new Error('Invalid Base32 TOTP secret.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateSecretBase32(byteLength = 20) {
  return base32Encode(crypto.randomBytes(byteLength));
}

function generateHotp(secretBase32, counter) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  let high = Math.floor(counter / 0x100000000);
  let low = counter >>> 0;
  msg.writeUInt32BE(high, 0);
  msg.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotp(secretBase32, token, { window = 1, now = Date.now(), period = 30 } = {}) {
  const clean = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) {
    return false;
  }
  const counter = Math.floor(now / 1000 / period);
  for (let delta = -window; delta <= window; delta++) {
    const expected = generateHotp(secretBase32, counter + delta);
    if (
      expected.length === clean.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))
    ) {
      return true;
    }
  }
  return false;
}

function buildOtpAuthUri({ secretBase32, accountName = 'admin', issuer = 'ReferEarnBot' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function hashBackupCode(code, salt) {
  return crypto
    .createHash('sha256')
    .update(`${salt}:${String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')}`)
    .digest('hex');
}

function generateBackupCodes(count = 8) {
  const codes = [];
  const hashed = [];
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += chars[bytes[j] % chars.length];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const salt = crypto.randomBytes(8).toString('hex');
    codes.push(formatted);
    hashed.push({ salt, hash: hashBackupCode(formatted, salt) });
  }
  return { codes, hashed };
}

function consumeBackupCode(storedJson, inputCode) {
  let list = [];
  try {
    list = storedJson ? JSON.parse(storedJson) : [];
  } catch (_) {
    return { matched: false, updatedJson: storedJson };
  }
  if (!Array.isArray(list) || list.length === 0) {
    return { matched: false, updatedJson: storedJson };
  }

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || !entry.salt || !entry.hash) continue;
    const candidate = hashBackupCode(inputCode, entry.salt);
    if (
      candidate.length === entry.hash.length &&
      crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(entry.hash))
    ) {
      const remaining = list.filter((_, idx) => idx !== i);
      return { matched: true, updatedJson: JSON.stringify(remaining), remainingCount: remaining.length };
    }
  }
  return { matched: false, updatedJson: storedJson };
}

module.exports = {
  base32Encode,
  base32Decode,
  generateSecretBase32,
  generateHotp,
  verifyTotp,
  buildOtpAuthUri,
  generateBackupCodes,
  consumeBackupCode,
};
