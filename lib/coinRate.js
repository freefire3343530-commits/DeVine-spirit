// FILE PATH: lib/coinRate.js
// ONE place that says how many $Devine make 1 USDT. The admin changes it in the bot (Admin Panel → 💱 Coin Price) and it is stored in
// MongoDB (collection "botSettings", _id "coinRate"). api/withdraw.js uses it to price every NEW withdrawal; the app uses it for the "≈ $" texts.
// A withdrawal that was already created keeps its own saved USDT amount (usdtAmount) — a price change never touches old requests.
export const DEFAULT_COINS_PER_USD = 10000;   // used until the admin sets a price
export const MIN_COINS_PER_USD = 100;         // safety limits for a typo (admin can type anything in between)
export const MAX_COINS_PER_USD = 10000000;

const TTL = 5000;
let cache = { v: DEFAULT_COINS_PER_USD, at: 0 };
const valid = (n) => Number.isInteger(n) && n >= MIN_COINS_PER_USD && n <= MAX_COINS_PER_USD;

// Current price (coins per 1 USDT). Cached for 5 s so it is not one extra query per request; a database error keeps the last known price.
export async function getCoinsPerUsd(db) {
  if (Date.now() - cache.at < TTL) return cache.v;
  try {
    const d = await db.collection('botSettings').findOne({ _id: 'coinRate' }, { projection: { coinsPerUsd: 1 } });
    const n = Number(d?.coinsPerUsd);
    cache = { v: valid(n) ? n : DEFAULT_COINS_PER_USD, at: Date.now() };
  } catch (e) { console.error('getCoinsPerUsd failed:', e.message); }
  return cache.v;
}

// Admin only (called from the bot, which already checks ADMIN_ID). Returns { ok, old, value } or { ok:false }.
export async function setCoinsPerUsd(db, value, adminId) {
  const n = Number(value);
  if (!valid(n)) return { ok: false };
  const old = await getCoinsPerUsd(db);
  await db.collection('botSettings').updateOne(
    { _id: 'coinRate' },
    { $set: { coinsPerUsd: n, prev: old, updatedAt: new Date(), updatedBy: String(adminId || '') } },
    { upsert: true }
  );
  cache = { v: n, at: Date.now() };
  return { ok: true, old, value: n };
}

// "10,000 $Devine = $1"
export const rateText = (n) => `${Number(n).toLocaleString('en')} $Devine = $1`;
