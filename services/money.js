'use strict';

const COIN_SCALE = 10000;

function coinsToUnits(coins) {
  const num = Number(coins);
  if (!Number.isFinite(num)) {
    throw new Error('Invalid coin amount');
  }
  return Math.round(num * COIN_SCALE);
}

function unitsToCoins(units) {
  return Number(units || 0) / COIN_SCALE;
}

function formatBdNumber(num, maxDecimals = 4) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '0';
  const rounded = Number(n.toFixed(maxDecimals));
  return rounded.toLocaleString('en-BD', {
    maximumFractionDigits: maxDecimals,
  });
}

function formatCoins(units) {
  const coins = unitsToCoins(units);
  return formatBdNumber(coins, 4);
}

function unitsToPoisha(units, coinsPerTaka) {
  const rate = Number(coinsPerTaka);
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  const coins = unitsToCoins(units);
  const taka = coins / rate;
  return Math.floor(taka * 100 + 1e-9);
}

function poishaToUnits(poisha, coinsPerTaka) {
  const rate = Number(coinsPerTaka);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error('Invalid conversion rate');
  }
  const taka = Number(poisha) / 100;
  return Math.round(taka * rate * COIN_SCALE);
}

function takaToUnits(taka, coinsPerTaka) {
  return poishaToUnits(Math.round(Number(taka) * 100), coinsPerTaka);
}

function poishaToTaka(poisha) {
  return Number(poisha || 0) / 100;
}

function formatBdt(poisha) {
  const taka = poishaToTaka(poisha);
  const isWhole = Math.abs(taka - Math.round(taka)) < 1e-9;
  return (
    '৳' +
    taka.toLocaleString('en-BD', {
      minimumFractionDigits: isWhole ? 0 : 2,
      maximumFractionDigits: 2,
    })
  );
}

function calculateCommissionUnits(rewardUnits, commissionPercent) {
  const pct = Number(commissionPercent);
  if (!Number.isFinite(pct) || pct <= 0 || rewardUnits <= 0) return 0;
  // Exact integer arithmetic where commissionPercent has up to 2 decimals:
  // pct * 100 is an integer (basis points), divide by 10000
  const bps = Math.round(pct * 100);
  return Math.floor((rewardUnits * bps) / 10000);
}

module.exports = {
  COIN_SCALE,
  coinsToUnits,
  unitsToCoins,
  formatBdNumber,
  formatIndianNumber: formatBdNumber,
  formatCoins,
  unitsToPoisha,
  unitsToPaise: unitsToPoisha,
  poishaToUnits,
  paiseToUnits: poishaToUnits,
  takaToUnits,
  rupeesToUnits: takaToUnits,
  poishaToTaka,
  paiseToRupees: poishaToTaka,
  formatBdt,
  formatInr: formatBdt,
  calculateCommissionUnits,
};
