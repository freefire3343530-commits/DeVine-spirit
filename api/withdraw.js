// FILE PATH: api/withdraw.js
// Withdraw system (ported from NEWTUBE, adapted to $Devine / TonKeeper USDT).
//
//   GET  /api/withdraw?action=status   → balance + requirements + wallet state, in ONE call
//   GET  /api/withdraw?action=history  → the user's withdrawals
//   POST /api/withdraw                 → { address, egAmount }   create a withdrawal
//   POST /api/withdraw                 → { action:'adStart' | 'adDone' }  (one rewarded ad per withdrawal)
//   POST /api/withdraw                 → { action:'walletChangeRequest' | 'walletChangeApply' }
//
// Rules:
//   • minimum 2,500 $Devine
//   • requirement (every withdrawal): 3 Spirit claims + 5 Adsgram ads since the last approved withdrawal
//   • 5% fee is taken from the payout
//   • the first wallet becomes the user's locked wallet; one wallet = one account
import { wdNo, nextWithdrawSerial } from '../lib/wdSerial.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { tgSend } from '../lib/tg.js';
import { buildCycleReport, renderCycleShort } from '../lib/cycleStats.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';
import { humanNeeded } from '../lib/humanCheck.js';
import { loadWdInfo, renderWdInfo, fmtBDFull } from '../lib/wdInfo.js';
import { checkWithdrawBurst } from '../lib/wdBurst.js';
import { getCoinsPerUsd } from '../lib/coinRate.js';
import crypto from 'crypto';

// ── TON address helper (checksum + one canonical spelling). Same wallet can be written EQ... or UQ...; both must count as ONE wallet. ──
const crc16 = (buf) => {
  let crc = 0;
  for (const b of buf) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return crc;
};

// -> { hash: Buffer(32) } for a valid mainnet basechain address in friendly form, otherwise null
function parseTonAddress(input) {
  const s = String(input ?? '').trim();
  if (!/^[A-Za-z0-9_-]{48}$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64url');
  if (buf.length !== 36) return null;
  const crc = crc16(buf.subarray(0, 34));
  if (buf[34] !== (crc >> 8) || buf[35] !== (crc & 255)) return null;   // wrong checksum = typo / not a real address
  const flag = buf[0];
  if (flag & 0x80) return null;                                           // testnet-only address
  if ((flag & ~0x40) !== 0x11) return null;                               // 0x11 bounceable (EQ) / 0x51 non-bounceable (UQ)
  if (buf[1] !== 0) return null;                                          // basechain (workchain 0) only
  return { hash: buf.subarray(2, 34) };
}

const friendly = (flag, hash) => {
  const body = Buffer.concat([Buffer.from([flag, 0]), hash]);
  const c = crc16(body);
  return Buffer.concat([body, Buffer.from([c >> 8, c & 255])]).toString('base64url');
};

// the ONE form we store for new wallets (UQ..., what Tonkeeper shows)
function canonicalTonAddress(input) {
  const p = parseTonAddress(input);
  return p ? friendly(0x51, p.hash) : null;
}
// every spelling of the same wallet (used to search the database): [UQ..., EQ...]. Empty array when the input is not a valid address.
function tonAddressVariants(input) {
  const p = parseTonAddress(input);
  return p ? [friendly(0x51, p.hash), friendly(0x11, p.hash)] : [];
}


// ===== EDIT HERE =====
const MIN_WITHDRAW_EG = 2500;          // $Devine (the USDT value of this depends on the current coin price)
// The price ($Devine per 1 USDT) is no longer hard-coded: the admin sets it in the bot (lib/coinRate.js).
const FEE_PERCENT = 5;
// 📢 Requirements for EVERY withdrawal request (counted since the last APPROVED withdrawal = users.cy counters, see lib/cycleStats.js). Both are mandatory.
const REQ_SPIRIT_CLAIMS = 3;           // Spirit reward claims            (cy.spiritN)
const REQ_ADSGRAM_ADS = 5;             // Adsgram ads watched             (cy.daily_adsgramN)
const wdProgress = (u) => {
  const cy = u.cy || {};
  const mk = (need, have) => ({ need, have: Math.min(have, need), met: have >= need });
  return {
    spirit: mk(REQ_SPIRIT_CLAIMS, Number(cy.spiritN) || 0),
    ads: mk(REQ_ADSGRAM_ADS, Number(cy.daily_adsgramN) || 0),
  };
};
const MIN_ACCOUNT_AGE_HOURS = 0;       // first withdrawal only (0 = off)
const WALLET_CHANGE_MAX_REQUESTS = 2;  // lifetime wallet-change requests per user
const WITHDRAWALS_OPEN = process.env.WITHDRAWALS_OPEN !== '0';
// =====================

const ADMIN_ID = process.env.ADMIN_ID;
// One-tap manual payment: opens Tonkeeper with the address, USDT jetton and amount already filled in (USDT has 6 decimals)
const USDT_MASTER = process.env.TON_USDT_MASTER || 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const tonkeeperPayUrl = (addr, usd) => `https://app.tonkeeper.com/transfer/${encodeURIComponent(addr)}?jetton=${USDT_MASTER}&amount=${Math.round(Number(usd) * 1e6)}`;
const TON_ADDR_RE = /^(UQ|EQ)[A-Za-z0-9_-]{46}$/;
const esc = (v) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const ageHoursLeft = (u) => {
  if (!MIN_ACCOUNT_AGE_HOURS || (u.withdrawalCount || 0) > 0) return 0;
  const created = u.createdAt ? new Date(u.createdAt).getTime() : 0;
  return Math.max(0, Math.ceil((created + MIN_ACCOUNT_AGE_HOURS * 3600000 - Date.now()) / 3600000));
};

async function authed(req, res, users, src) {
  const telegramId = src.telegramId;
  if (!telegramId) { res.status(400).json({ ok: false, error: 'telegramId required' }); return null; }
  const tg = verifyTelegramInit(src.initData || '');
  if (!tg || String(tg.id) !== String(telegramId)) { res.status(403).json({ ok: false, error: 'Invalid Telegram session' }); return null; }
  const user = await users.findOne({ telegramId: String(telegramId) });
  if (!user) { res.status(404).json({ ok: false, error: 'User not found' }); return null; }
  if (user.isBanned) { res.status(403).json({ ok: false, error: 'Account banned' }); return null; }
  return { user, tg };
}

// ── GET status ───────────────────────────────────────────────
async function handleStatus(req, res, db) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const a = await authed(req, res, db.collection('users'), req.query);
  if (!a) return;
  const u = a.user;
  const prog = wdProgress(u);
  return res.status(200).json({
    ok: true,
    balance: u.egBalance || 0,
    minWithdraw: MIN_WITHDRAW_EG,
    coinsPerUsd: await getCoinsPerUsd(db),
    feePercent: FEE_PERCENT,
    withdrawalsOpen: WITHDRAWALS_OPEN,
    withdrawPending: !!u.withdrawPending,
    lockedWallet: u.lockedWalletAddress ? { method: 'tonkeeper', address: u.lockedWalletAddress } : null,
    walletChange: {
      status: u.walletChangeStatus || null,
      requestsLeft: Math.max(0, WALLET_CHANGE_MAX_REQUESTS - (u.walletChangeRequests || 0)),
    },
    requirements: {
      spiritRequired: prog.spirit.need, spiritHave: prog.spirit.have, spiritMet: prog.spirit.met,
      adsRequired: prog.ads.need, adsHave: prog.ads.have, adsMet: prog.ads.met,
      allMet: prog.spirit.met && prog.ads.met,
      wdAdRequired: WD_AD_REQUIRED,
      accountAgeHoursLeft: ageHoursLeft(u),
    },
  });
}

// ── GET rate (the app asks for the current coin price when it opens) ──
async function handleRate(req, res, db) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const a = await authed(req, res, db.collection('users'), req.query);
  if (!a) return;
  return res.status(200).json({ ok: true, coinsPerUsd: await getCoinsPerUsd(db) });
}

// ── GET history ──────────────────────────────────────────────
async function handleHistory(req, res, db) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const a = await authed(req, res, db.collection('users'), req.query);
  if (!a) return;
  // cursor pagination: `before` = createdAt (ms) of the last row the app already has
  const HIST_PAGE = 15;
  const q = { telegramId: String(a.user.telegramId) };
  const before = Number(req.query?.before);
  if (Number.isFinite(before) && before > 0) q.createdAt = { $lt: new Date(before) };
  const rows = await db.collection('withdrawals')
    .find(q).sort({ createdAt: -1 }).limit(HIST_PAGE + 1)
    .project({ egAmount: 1, usdtAmount: 1, status: 1, createdAt: 1, serial: 1 })
    .toArray();
  const hasMore = rows.length > HIST_PAGE;
  const list = hasMore ? rows.slice(0, HIST_PAGE) : rows;
  return res.status(200).json({ ok: true, history: list, nextCursor: hasMore ? new Date(list[list.length - 1].createdAt).getTime() : null });
}


// 📺 Every withdrawal needs ONE finished rewarded ad (Adsgram block 60919). The app calls action 'adStart' -> shows the ad -> 'adDone' -> then sends the request.
// (FIX: these two actions did not exist on the server, so the app's 'adStart' fell through to handleCreate and answered "Enter a valid amount.")
const WD_AD_REQUIRED = process.env.WD_AD_REQUIRED !== '0';
const WD_AD_TOKEN_MAX_MS = 30 * 60 * 1000;   // the ad token is valid 30 min
const WD_AD_MIN_MS = 3000;                   // an ad cannot be finished faster than this
const WD_AD_OK_MS = 10 * 60 * 1000;          // after the ad is verified the request must follow within 10 min
const signWdAd = (tgId, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('adtoken:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:withdraw_ad:${t}`).digest('hex');

async function handleAd(req, res, db, act) {
  const users = db.collection('users');
  const a = await authed(req, res, users, req.body || {});
  if (!a) return;
  const tgId = String(a.user.telegramId);
  if (a.user.accountLocked) return res.status(403).json({ ok: false, error: 'account_locked', message: 'Your account is under review. Withdrawals are paused. Contact support.' });
  if (humanNeeded(a.user, 'withdraw')) return res.status(403).json({ ok: false, error: 'human_check_required', message: 'Please complete the quick human check.' });
  if (act === 'adStart') {
    const t = Date.now();
    return res.status(200).json({ ok: true, startTime: t, signature: signWdAd(tgId, t) });
  }
  // adDone
  const startNum = Number(req.body?.startTime), sig = String(req.body?.signature || '');
  if (!Number.isFinite(startNum) || !sig) return res.status(400).json({ ok: false, error: 'missing_ad_token', message: 'Ad token missing. Try again.' });
  const good = signWdAd(tgId, startNum);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return res.status(400).json({ ok: false, error: 'invalid_ad_token', message: 'Invalid ad token. Try again.' });
  const elapsed = Date.now() - startNum;
  if (elapsed > WD_AD_TOKEN_MAX_MS) return res.status(400).json({ ok: false, error: 'ad_token_expired', message: 'Ad token expired. Try again.' });
  if (elapsed < WD_AD_MIN_MS) return res.status(400).json({ ok: false, error: 'watch_time_too_short', message: 'Watch the ad until the end.' });
  // Adsgram server-to-server proof (same pool as the Spirit claim ads). Enforced only when CARE_AD_S2S=1 (like the rest of the app).
  if (process.env.CARE_AD_S2S === '1') {
    const r = await db.collection('adsgramS2S').findOneAndUpdate(
      { telegramId: tgId, network: 'care', used: false, at: { $gte: new Date(startNum - 3000) } },
      { $set: { used: true, usedAt: new Date() } },
      { sort: { at: 1 }, returnDocument: 'before' }
    );
    const credit = r?.value || r;
    if (!credit || !credit._id) return res.status(409).json({ ok: false, error: 'ad_not_confirmed', message: 'Ad not confirmed yet.' });
  }
  await users.updateOne({ telegramId: tgId }, { $set: { wdAdOkAt: new Date() } });
  return res.status(200).json({ ok: true });
}

// ── POST create ──────────────────────────────────────────────
async function handleCreate(req, res, db) {
  if (!WITHDRAWALS_OPEN) return res.status(403).json({ ok: false, error: 'withdrawals_closed', message: 'Withdrawals are closed right now. Requests already sent will still be processed.' });
  const users = db.collection('users');
  const a = await authed(req, res, users, req.body || {});
  if (!a) return;
  const user = a.user, tgId = String(user.telegramId);

  const decoys = decoyFieldsIn(req.body); // 🪤 the app only sends address + egAmount
  if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `withdraw: ${decoys.join(',')}`); return res.status(400).json({ ok: false, error: 'bad_request', message: 'Bad request.' }); }

  const amount = Math.floor(Number(req.body?.egAmount));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: 'invalid_amount', message: 'Enter a valid amount.' });
  if (amount < MIN_WITHDRAW_EG) return res.status(400).json({ ok: false, error: 'below_minimum', message: `Minimum withdrawal is ${MIN_WITHDRAW_EG.toLocaleString()} $Devine.` });
  if (user.accountLocked) return res.status(403).json({ ok: false, error: 'account_locked', message: 'Your account is under review. Withdrawals are paused. Contact support.' });
  if (humanNeeded(user, 'withdraw')) return res.status(403).json({ ok: false, error: 'human_check_required', message: 'Please complete the quick human check.' }); // 🧑 bot fighter

  // wallet: the first one becomes the locked wallet; later requests always use the locked wallet
  const hasLocked = !!user.lockedWalletAddress;
  let address;
  if (hasLocked) address = user.lockedWalletAddress;
  else {
    address = String(req.body?.address || '').trim();
    if (!TON_ADDR_RE.test(address)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid TonKeeper address. It must start with UQ or EQ.' });
    // FIX: verify the checksum and store ONE canonical spelling (UQ...), so the same wallet written as EQ... cannot be linked to a second account
    const canon = canonicalTonAddress(address);
    if (!canon) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'This TonKeeper address is not valid (checksum failed). Copy it again from Tonkeeper.' });
    address = canon;
  }

  // one wallet = one account (checks EVERY spelling of the wallet: UQ... and EQ...)
  const forms = tonAddressVariants(address).length ? tonAddressVariants(address) : [address];
  const dupUser = await users.findOne({ telegramId: { $ne: tgId }, lockedWalletAddress: { $in: forms } }, { projection: { telegramId: 1 } });
  const dupWd = dupUser ? null : await db.collection('withdrawals').findOne({ telegramId: { $ne: tgId }, address: { $in: forms } }, { projection: { telegramId: 1 } });
  if (dupUser || dupWd) {
    return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account. One wallet can be used by one account only.' });
  }

  // requirements (re-checked atomically below)
  const prog = wdProgress(user);
  if (!prog.spirit.met) return res.status(400).json({ ok: false, error: 'need_spirit', message: `Claim your Spirit reward ${prog.spirit.need - prog.spirit.have} more time(s) first.` });
  if (!prog.ads.met) return res.status(400).json({ ok: false, error: 'need_ads', message: `Watch ${prog.ads.need - prog.ads.have} more Adsgram ad(s) first.` });
  const left = ageHoursLeft(user);
  if (left > 0) return res.status(400).json({ ok: false, error: 'account_too_new', message: `Your account is too new. Wait ${left} more hour(s).` });
  if ((user.egBalance || 0) < amount) return res.status(400).json({ ok: false, error: 'insufficient_balance', message: 'Not enough $Devine.' });

  const grossUsdt = amount / await getCoinsPerUsd(db);
  const usdtAmount = parseFloat((grossUsdt * (1 - FEE_PERCENT / 100)).toFixed(4));

  const undo = { $inc: { egBalance: amount, withdrawalCount: -1 }, $set: { withdrawPending: false, wdAdOkAt: new Date() } };
  if (!hasLocked) undo.$unset = { lockedWalletAddress: '' };
  const set = { withdrawPending: true };
  if (!hasLocked) set.lockedWalletAddress = address;

  // ATOMIC GATE: balance and pending flag are checked inside this single update,
  // so a double tap can never slip a second withdrawal through.
  let gate;
  try {
    gate = await users.findOneAndUpdate(
      {
        telegramId: tgId,
        isBanned: { $ne: true },
        egBalance: { $gte: amount },
        withdrawPending: { $ne: true },
        'cy.spiritN': { $gte: REQ_SPIRIT_CLAIMS },          // both requirements are re-checked inside the atomic update
        'cy.daily_adsgramN': { $gte: REQ_ADSGRAM_ADS },
        ...(WD_AD_REQUIRED ? { wdAdOkAt: { $gte: new Date(Date.now() - WD_AD_OK_MS) } } : {}),   // the verified ad is used up by this request
      },
      { $inc: { egBalance: -amount, withdrawalCount: 1 }, $set: set, $unset: { wdAdOkAt: '' } },
      { returnDocument: 'after' }
    );
  } catch (e) {
    if (e?.code === 11000) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account. One wallet can be used by one account only.' }); // DB-level one-wallet-one-account
    throw e;
  }
  const updated = gate?.value || gate;
  if (!updated) {
    const again = await users.findOne({ telegramId: tgId }, { projection: { withdrawPending: 1 } });
    if (again?.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'You already have a withdrawal being processed. Wait until it is approved or rejected.' });
    if (WD_AD_REQUIRED && !(await users.findOne({ telegramId: tgId, wdAdOkAt: { $gte: new Date(Date.now() - WD_AD_OK_MS) } }, { projection: { _id: 1 } }))) return res.status(400).json({ ok: false, error: 'ad_required', message: 'Watch the ad first, then submit again.' });
    return res.status(409).json({ ok: false, error: 'gate_failed', message: 'Could not process the withdrawal. Your balance changed. Refresh and try again.' });
  }

  const doc = {
    telegramId: tgId,
    username: user.username || '',
    firstName: user.firstName || '',
    method: 'tonkeeper',
    network: 'TON', token: 'USDT',   // what the player will receive (shown in Payout Proof once paid)
    address,
    egAmount: amount,
    grossUsdt: parseFloat(grossUsdt.toFixed(4)),
    feePercent: FEE_PERCENT,
    usdtAmount,                 // net amount the bot pays out
    status: 'pending',
    createdAt: new Date(),
  };
  try { doc.serial = await nextWithdrawSerial(db); } catch { /* the number is cosmetic: never block a withdrawal for it */ }
  let inserted;
  try {
    inserted = await db.collection('withdrawals').insertOne(doc);
  } catch (e) {
    console.error('withdraw insert failed, rolling back:', e.message);
    await users.updateOne({ telegramId: tgId }, undo).catch(() => {});
    return res.status(500).json({ ok: false, error: 'withdraw_save_failed', message: 'Could not save your request. You were not charged. Try again.' });
  }

  if (ADMIN_ID) {
    try {
      const prevApproved = await db.collection('withdrawals').countDocuments({ telegramId: tgId, status: 'approved' });
      const prevRejected = await db.collection('withdrawals').countDocuments({ telegramId: tgId, status: 'rejected' });
      const wdi = (await loadWdInfo(db, [tgId])).get(tgId);
      const cyRep = await buildCycleReport(db, user).catch(() => null); // 📊 what they earned since the last approved withdraw
      const sharedWith = (await db.collection('withdrawals').distinct('telegramId', { address: { $in: forms }, telegramId: { $ne: tgId } })).slice(0, 5);
      const sent = await tgSend(ADMIN_ID,
        `💸 <b>New Withdraw Request ${wdNo(doc)}</b>\n\n` +
        `👤 <code>${tgId}</code>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n` +
        `💰 ${amount.toLocaleString()} $Devine → <b>${usdtAmount} USDT</b> (after ${FEE_PERCENT}% fee)\n` +
        `📤 Method: <b>tonkeeper</b>\n` +
        `📍 <code>${esc(address)}</code>\n` +
        `🕒 Requested (BD time): <b>${fmtBDFull(doc.createdAt)}</b>\n` +
        renderWdInfo(wdi) +
        `📊 Earlier: ✅ ${prevApproved} approved · ❌ ${prevRejected} rejected\n` +
        `✅ Tasks done: <b>${user.tasksDoneTotal || (user.completedTasks || []).length}</b>\n` +
        `👥 Referrals: <b>${user.totalReferred || 0}</b>${user.multiAccountFlag ? '\n🚩 Multi-account flag: <b>YES</b>' : ''}\n` +
        (sharedWith.length ? `🚨 <b>This wallet was also used by ${sharedWith.length} other account(s):</b> ${sharedWith.map((x) => '<code>' + esc(x) + '</code>').join(', ')}\n` : '') +
        `\n${renderCycleShort(cyRep)}\n\n` +
        `🆔 <code>${inserted.insertedId}</code>`,
        { reply_markup: { inline_keyboard: [
          [{ text: '✅ Approve', callback_data: `wd_approve_${inserted.insertedId}` }, { text: '❌ Reject', callback_data: `wd_reject_${inserted.insertedId}` }],
          [{ text: '💎 Pay in Tonkeeper', url: tonkeeperPayUrl(address, usdtAmount) }],
          [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${inserted.insertedId}` }, { text: '👤 View User', callback_data: `lookup_${tgId}` }],
          [{ text: '🚨 Scam: Reject + Zero + Ban', callback_data: `scam_${tgId}` }],
        ] } });
      if (sent?.ok && sent.result?.message_id) {
        await db.collection('withdrawals').updateOne({ _id: inserted.insertedId }, { $set: { adminMsgChatId: ADMIN_ID, adminMsgId: sent.result.message_id } });
      }
    } catch (e) { console.error('admin withdraw notification failed:', e); /* the request is saved even if this notification fails */ }
  }

  await checkWithdrawBurst(db); // 🌊 5 requests back-to-back (each within 2 min) = burst alert + 🚩 flag

  return res.status(200).json({ ok: true, usdtAmount, balance: updated.egBalance, status: 'pending' });
}

// ── POST walletChangeRequest / walletChangeApply ─────────────
async function handleWalletChange(req, res, db, action) {
  const users = db.collection('users');
  const a = await authed(req, res, users, req.body || {});
  if (!a) return;
  const user = a.user, tgId = String(user.telegramId);
  if (!user.lockedWalletAddress) return res.status(400).json({ ok: false, error: 'no_wallet', message: 'You have no saved wallet yet. It is saved with your first withdrawal.' });

  if (action === 'walletChangeRequest') {
    if (user.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'Wait until your pending withdrawal is finished.' });
    const g = await users.findOneAndUpdate(
      {
        telegramId: tgId, isBanned: { $ne: true }, withdrawPending: { $ne: true },
        walletChangeStatus: { $nin: ['pending', 'approved'] },
        $or: [{ walletChangeRequests: { $exists: false } }, { walletChangeRequests: { $lt: WALLET_CHANGE_MAX_REQUESTS } }],
      },
      { $inc: { walletChangeRequests: 1 }, $set: { walletChangeStatus: 'pending', walletChangeRequestedAt: new Date() } },
      { returnDocument: 'after' }
    );
    const gu = g?.value || g;
    if (!gu) {
      if (user.walletChangeStatus === 'pending') return res.status(409).json({ ok: false, error: 'wallet_change_pending', message: 'Your request is already waiting for the admin.' });
      if (user.walletChangeStatus === 'approved') return res.status(409).json({ ok: false, error: 'wallet_change_approved', message: 'Already approved. Enter your new wallet.' });
      return res.status(400).json({ ok: false, error: 'wallet_change_limit', message: 'No wallet-change requests left.' });
    }
    if (ADMIN_ID) {
      tgSend(ADMIN_ID,
        `🔄 <b>Wallet Change Request</b>\n\n👤 <code>${tgId}</code>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n📍 Current: <code>${esc(user.lockedWalletAddress)}</code>\n🔢 Request <b>${gu.walletChangeRequests}/${WALLET_CHANGE_MAX_REQUESTS}</b>\n💰 Balance: <b>${(gu.egBalance || 0).toLocaleString()} $Devine</b>`,
        { reply_markup: { inline_keyboard: [[{ text: '✅ Accept', callback_data: `wc_ok_${tgId}` }, { text: '❌ Deny', callback_data: `wc_no_${tgId}` }]] } }
      ).catch(() => {});
    }
    return res.status(200).json({ ok: true, status: 'pending' });
  }

  // walletChangeApply
  if (user.walletChangeStatus !== 'approved') return res.status(403).json({ ok: false, error: 'wallet_change_not_approved', message: 'The admin has not approved a wallet change for you.' });
  if (user.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'Wait until your pending withdrawal is finished.' });
  const rawAddr = String(req.body?.address || '').trim();
  if (!TON_ADDR_RE.test(rawAddr)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid TonKeeper address. It must start with UQ or EQ.' });
  const address = canonicalTonAddress(rawAddr);   // FIX: checksum + one canonical spelling (see lib/tonAddr.js)
  if (!address) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'This TonKeeper address is not valid (checksum failed). Copy it again from Tonkeeper.' });
  const dup = await users.findOne({ telegramId: { $ne: tgId }, lockedWalletAddress: { $in: tonAddressVariants(address) } }, { projection: { _id: 1 } });
  if (dup) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account.' });
  let done;
  try {
    done = await users.findOneAndUpdate(
      { telegramId: tgId, walletChangeStatus: 'approved', withdrawPending: { $ne: true } },
      { $set: { lockedWalletAddress: address, walletChangedAt: new Date() }, $unset: { walletChangeStatus: '' } },
      { returnDocument: 'after' }
    );
  } catch (e) {
    if (e?.code === 11000) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account.' });
    throw e;
  }
  if (!(done?.value || done)) return res.status(409).json({ ok: false, error: 'gate_failed', message: 'Could not change the wallet. Refresh and try again.' });
  if (ADMIN_ID) tgSend(ADMIN_ID, `✅ <b>Wallet changed</b>\n\n👤 <code>${tgId}</code>\n📍 <code>${esc(address)}</code>`).catch(() => {});
  return res.status(200).json({ ok: true, address });
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const db = await getDb();
  if (req.method === 'GET') {
    const action = req.query?.action;
    if (action === 'status') return handleStatus(req, res, db);
    if (action === 'history') return handleHistory(req, res, db);
    if (action === 'rate') return handleRate(req, res, db);
    return res.status(400).json({ ok: false, error: 'unknown_action' });
  }
  if (req.method === 'POST') {
    const act = req.body?.action;
    if (act === 'adStart' || act === 'adDone') return handleAd(req, res, db, act);
    if (act === 'walletChangeRequest' || act === 'walletChangeApply') return handleWalletChange(req, res, db, act);
    return handleCreate(req, res, db);
  }
  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}
