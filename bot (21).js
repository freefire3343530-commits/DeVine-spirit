// FILE PATH: api/bot.js
// (GitHub repo te ei path e file ta rakhbe: api/bot.js)

import { getDb } from '../lib/mongodb.js';
import { handleSignupCallback } from '../lib/signupBursts.js';
import { handleFraudCallback } from '../lib/fraudScans.js';
import { handleDbHealthCallback } from '../lib/dbHealth.js';
import { markBanned, markUnbanned } from '../lib/banRegistry.js';
import { loadWdInfo, renderWdInfo, fmtBDFull } from '../lib/wdInfo.js';
import { ObjectId } from 'mongodb';
import { creditOrderManually } from './payments.js';
import { GEN1_PCT, GEN2_PCT } from '../lib/refReward.js';
import { wdNo, nextWithdrawSerial } from '../lib/wdSerial.js';
import { recordSuccessfulPayout, getChannelUrl, channelChat, hashFromTxLink, validTxHash } from '../lib/payouts.js';
import { handlePayoutCallback, handlePayoutText, isPayoutCallback, startPayoutRecord, PAYOUT_TEXT_STEPS } from '../lib/payoutAdmin.js';
import { buildCycleReport, renderCycleShort, renderCycleFull, makeCycleSnapshot, renderCycleSnapshotLine, fmtBDDate, fmtBDDateTime, cyInc, cyMin } from '../lib/cycleStats.js';
const escH = (v) => String(v ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const ADMIN_ID = process.env.ADMIN_ID;
const BOT_TOKEN = process.env.BOT_TOKEN;
const MINI_APP_URL = 'http://t.me/DeVine_spirit_bot/OpenPlay';
const APP_URL = 'https://de-vine-spirit.vercel.app';
// 🎟 Every generated promo code is ALSO posted in this group (https://t.me/Zero_Team_reedem). The bot must be an ADMIN there (can post messages).
// Override on Vercel/Render with the PROMO_GROUP env var (a @username or a numeric -100... chat id).
const PROMO_GROUP = process.env.PROMO_GROUP || '@Zero_Team_reedem';
// Every approved withdrawal is posted here as a payment proof. The bot must be an ADMIN of this channel (can post messages).
const USDT_MASTER = process.env.TON_USDT_MASTER || 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const tonkeeperPayUrl = (addr, usd) => `https://app.tonkeeper.com/transfer/${encodeURIComponent(addr)}?jetton=${USDT_MASTER}&amount=${Math.round(Number(usd) * 1e6)}`;
// Full details for the ADMIN (name, ID, amount, full wallet address). Only ever sent to the admin chat, never to the channel.
function wdBlock(w, u) {
  const nm = `${escH(u?.firstName || 'User')}${u?.username ? ' (@' + escH(u.username) + ')' : ''}`;
  return `${w.serial ? `🔢 <b>Withdraw ${wdNo(w)}</b>\n` : ''}👤 <b>${nm}</b> · ID <code>${w.telegramId}</code>\n💰 ${w.egAmount} $Devine → <b>$${Number(w.usdtAmount || 0).toFixed(4)} USDT</b>\n📤 ${escH(w.method)}\n📍 <code>${escH(w.address)}</code>`;
}
// The proof channel is configured in the admin panel (💸 Payout Management → 🔗 Channel URL). The bot must be an admin of it.
async function postPaymentProof(w, tgUser, txLink) {
  // FIX: Telegram errors (bot not admin, wrong channel, invite link...) used to be swallowed silently, so the proof post just never appeared.
  // Now every failure is logged AND the admin is told the exact reason.
  const alertAdmin = async (why) => { try { if (ADMIN_ID) await send(ADMIN_ID, `⚠️ <b>Payment proof was NOT posted</b> for ${wdNo(w)}\n\nReason: ${escH(why)}\n\nFix: make the bot an ADMIN (can post messages) of the proof channel, and set a public channel link in 💸 Payout Management → 🔗 Channel URL.`); } catch {} };
  try {
    const channelUrl = await getChannelUrl(await getDb());
    const proofChat = channelChat(channelUrl);
    if (!proofChat) { console.error('payment proof: channel is not a public @channel:', channelUrl); await alertAdmin(`channel link "${channelUrl}" is a private/invite link; a bot can only post to a public channel (t.me/name)`); return; }
    const name = escH(tgUser?.firstName || tgUser?.username || 'User');
    // no transaction hash (paid by hand): show the receiving wallet on Tonviewer instead
    const link = txLink || `https://tonviewer.com/${encodeURIComponent(String(w.address || '').trim())}`;
    const botName = (MINI_APP_URL.match(/t\.me\/([^/?]+)/) || [])[1] || 'DeVine_spirit_bot';
    const text =
      `🎉 <b>New payout paid ${wdNo(w)}</b> 🎉\n\n` +
      `👤 <b>User:</b> ${name}\n` +
      `💰 <b>Amount:</b> ${Number(w.egAmount).toLocaleString('en')} $Devine (${Number(w.usdtAmount).toFixed(4)} USDT)\n` +
      `💳 <b>Wallet address:</b>\n<code>${escH(w.address)}</code>\n` +
      `🔗 <b>Transaction id:</b> <a href="${escH(link)}">View Transaction</a>\n\n` +
      `BOT ---> @${botName}`;
    const markup = { inline_keyboard: [[{ text: `🚀 Open @${botName}`, url: MINI_APP_URL }]] };
    // link_preview_options shows the Tonviewer card (amount, from → to, Success) under the post
    let r = await send(proofChat, text, { link_preview_options: { url: link, prefer_large_media: true }, reply_markup: markup });
    if (!r?.ok) {   // retry once without the fancy link preview (a bad preview option must never block the post)
      console.error('payment proof post failed (1st try):', proofChat, r?.description);
      r = await send(proofChat, text, { link_preview_options: { is_disabled: true }, reply_markup: markup });
    }
    if (!r?.ok) { console.error('payment proof post failed:', proofChat, r?.description); await alertAdmin(`Telegram said: ${r?.description || 'unknown error'} (channel ${proofChat})`); }
  } catch (e) { console.error('payment proof post failed:', e); await alertAdmin(e?.message || 'unexpected error'); }
}
// Payout Proof safety net: EVERY approved withdrawal must end up in the `payouts` ledger, otherwise the public
// Payout Proof page (total paid, today, latest list) stays at 0 while the channel already says "paid".
// Auto-pay normally recorded it already (then this does nothing). Otherwise it is recorded as "Confirmed by admin"
// (gold check) — or as verified if a valid TON transaction hash is known. The admin can add/fix the hash later.
async function ensurePayoutRecorded(db, w, tgUser, txLink, adminId) {
  try {
    const exists = await db.collection('payouts').findOne({ withdrawalId: w._id, status: 'success' }, { projection: { _id: 1 } });
    if (exists) return { ok: true, duplicate: true };
    const wd = { ...w, username: w.username || tgUser?.username || '', firstName: w.firstName || tgUser?.firstName || '' };
    const h = String(w.payoutTxHash || hashFromTxLink(txLink) || '').trim();
    const hash = h && validTxHash('TON', h) ? h : null;
    const verifiedBy = hash ? (w.payoutStatus === 'sent' ? 'onchain' : 'admin_hash') : 'admin_attested';
    let r = await recordSuccessfulPayout(db, wd, { network: 'TON', txHash: hash, paidAmount: w.usdtAmount, verifiedBy, adminId });
    if (!r.ok && hash) r = await recordSuccessfulPayout(db, wd, { network: 'TON', txHash: null, paidAmount: w.usdtAmount, verifiedBy: 'admin_attested', adminId });
    if (!r.ok) { console.error('payout proof record failed:', r.error, String(w._id)); return r; }
    if (w.payoutStatus !== 'sent') await db.collection('withdrawals').updateOne({ _id: w._id }, { $set: { payoutStatus: 'manual_paid', manualPaidAt: new Date() } });
    return r;
  } catch (e) { console.error('payout proof record error:', e); return { ok: false, error: 'exception' }; }
}
const START_PHOTO = 'https://i.postimg.cc/7Yvq0Mvk/file-000000003a68720caa1783ce4ae59cb7.png';

import { checkBotAdmin, tgFetch } from '../lib/tg.js';
import { isTelegramRequest } from '../lib/webhook.js';
import { autoPayState } from '../lib/payoutFlag.js';
import { getCoinsPerUsd, setCoinsPerUsd, rateText, MIN_COINS_PER_USD, MAX_COINS_PER_USD } from '../lib/coinRate.js';
const CAT_LABEL = { exclusive: '⭐ Exclusive', daily: '📅 Daily', partner: '🤝 Partner' };
const TASK_BOT = '@DeVine_spirit_bot';

// Multi-step state storage
const state = {};

// ── Telegram helpers ────────────────────────────────────────────
async function tgApi(method, body) {
  return tgFetch(method, body, 12000); // retries a dropped connection; 12s (was 20s) so a slow Telegram call cannot hold the admin panel for long
}

const send = (chatId, text, extra = {}) =>
  tgApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });

const sendPhoto = (chatId, photo, caption, extra = {}) =>
  tgApi('sendPhoto', { chat_id: chatId, photo, caption, parse_mode: 'HTML', ...extra });

const edit = (chatId, msgId, text, extra = {}) =>
  tgApi('editMessageText', { chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', ...extra });

const answer = (id, text = '') =>
  tgApi('answerCallbackQuery', { callback_query_id: id, text });

async function runBroadcastJob(chatId, usersCol, text, replyMarkup, opts = {}) {
  const filter = { isBanned: { $ne: true }, botBlocked: { $ne: true } };
  const total = await usersCol.countDocuments(filter);
  // a cursor hands over users in small batches, so memory stays tiny however many users there are
  const all = usersCol.find(filter, { projection: { telegramId: 1 } }).batchSize(200);
  let sent = 0, failed = 0;
  await send(chatId, `📢 Broadcasting to <b>${total}</b> users...`);
  const extra = replyMarkup ? { reply_markup: replyMarkup } : {};
  const body = opts.raw ? text : `📢 <b>DeVine Spirit Update</b>\n\n${text}`;
  for await (const u of all) {
    let r = await send(u.telegramId, body, extra).catch(() => ({ ok: false }));
    if (!r.ok && r.error_code === 429) { await new Promise(x => setTimeout(x, ((r.parameters?.retry_after || 3) + 1) * 1000)); r = await send(u.telegramId, body, extra).catch(() => ({ ok: false })); }
    if (r.ok) sent++;
    else { failed++; if (r.error_code === 403) await usersCol.updateOne({ telegramId: u.telegramId }, { $set: { botBlocked: true } }); }
    await new Promise(x => setTimeout(x, 50));
  }
  await send(chatId, `✅ Done! Sent: <b>${sent}</b> | Failed: <b>${failed}</b>`, { reply_markup: adminKb });
}


// FIX: the broadcast used to be awaited INSIDE the admin's one-at-a-time queue, so for the whole sending time (minutes for thousands of users)
// every other admin tap / message was stuck behind it and the panel looked dead ("Hi" got no answer). Now it runs in the background:
// the panel stays usable, only one broadcast runs at a time, and any crash is reported to the admin instead of vanishing silently.
let broadcastRunning = false;
function runBroadcast(chatId, usersCol, text, replyMarkup, opts = {}) {
  if (broadcastRunning) {
    send(chatId, '⏳ A broadcast is still being sent. Wait for the ✅ Done message, then send the next one.', { reply_markup: adminKb }).catch(() => {});
    return Promise.resolve();
  }
  broadcastRunning = true;
  runBroadcastJob(chatId, usersCol, text, replyMarkup, opts)
    .catch((e) => {
      console.error('broadcast failed:', e);
      send(chatId, `⚠️ Broadcast stopped: <code>${escH(String(e?.message || e).slice(0, 200))}</code>`, { reply_markup: adminKb }).catch(() => {});
    })
    .finally(() => { broadcastRunning = false; });
  return Promise.resolve(); // do NOT wait for the sending to finish
}



// Dashboard "Total $Devine" adds up EVERY user's balance (a full scan of the users collection on every tap). The number is cached for 60s,
// so tapping Dashboard / Refresh again is instant. Only this one figure is cached; everything else on the dashboard stays live.
let egTotalCache = { at: 0, val: null };
async function totalEgCached(users) {
  if (egTotalCache.val && Date.now() - egTotalCache.at < 60000) return egTotalCache.val;
  const val = await users.aggregate([{ $group: { _id: null, t: { $sum: '$egBalance' } } }]).toArray();
  egTotalCache = { at: Date.now(), val };
  return val;
}

// ── Admin list pagination ───────────────────────────────────────
// callback_data = "a_xxx" (first page) or "a_xxx:<cursor>" (next page). Cursor = last _id (queues) or page number (rankings).
const ADM_PAGE = 5;
const cbIs = (data, key) => data === key || data.startsWith(key + ':');
const cbCur = (data) => { const i = data.indexOf(':'); return i < 0 ? '' : data.slice(i + 1); };
const idCursor = (c) => (/^[a-f0-9]{24}$/.test(c) ? new ObjectId(c) : null);
function pageKb(key, nextCursor, firstLabel) {
  const row = [];
  if (nextCursor) row.push({ text: 'Next ▶️', callback_data: `${key}:${nextCursor}` });
  if (firstLabel) row.push({ text: '⏮ First page', callback_data: key });
  return { inline_keyboard: [...(row.length ? [row] : []), [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] };
}

// ── Admin keyboard ──────────────────────────────────────────────
const adminKb = {
  inline_keyboard: [
    [{ text: '📊 Dashboard',     callback_data: 'a_stats'       }, { text: '💸 Withdrawals',   callback_data: 'a_pending'     }],
    [{ text: '👤 User Lookup',   callback_data: 'a_user'        }, { text: '🏆 Top Referrers', callback_data: 'a_toprefer'   }],
    [{ text: '📅 Weekly Refer',  callback_data: 'a_weekly'      }, { text: '📋 Add Task',      callback_data: 'a_addtask'    }],
    [{ text: '📝 Task List',     callback_data: 'a_tasklist'    }, { text: '🎟 Add Promo',     callback_data: 'a_addpromo'   }],
    [{ text: '📢 Broadcast',     callback_data: 'a_broadcast'   }, { text: '🕐 Pending Review', callback_data: 'a_review' }],
    [{ text: '🆕 Signup Bursts', callback_data: 'a_signups'     }, { text: '💳 Payout Wallet', callback_data: 'a_payout' }],
    [{ text: '💸 Payout Management', callback_data: 'a_payouts' }, { text: '💱 Coin Price', callback_data: 'a_rate' }],
    [{ text: '🧾 Manual Approvals (check unpaid)', callback_data: 'a_manual' }],
    [{ text: '💳 Unmatched Task Deposits', callback_data: 'a_unm' }],
    [{ text: '🕵️ Fraud Scans', callback_data: 'a_fraud' }, { text: '🗄 Database Health', callback_data: 'a_dbh' }],
    [{ text: '💰 Send $Devine',       callback_data: 'a_sendeg'      }, { text: '👥 All Users',     callback_data: 'a_allusers_0' }],
  ]
};

const backKb = { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] };

// Buttons under every pending withdrawal: Approve / Reject, plus the SCAM button (Reject + take the balance + Ban in one go).
const wdKb = (w) => ({ inline_keyboard: [
  [{ text: '✅ Approve', callback_data: `wd_approve_${w._id}` }, { text: '❌ Reject', callback_data: `wd_reject_${w._id}` }],
  [{ text: '🚨 Scam: Reject + Zero + Ban', callback_data: `scam_${w.telegramId}` }],
  [{ text: '👤 View User', callback_data: `lookup_${w.telegramId}` }],
] });

// Rejects every pending withdrawal of these users (never one that is being paid right now).
// refund=true gives the $Devine back (normal ban), refund=false keeps it (scam).
async function rejectPending(db, ids, refund) {
  const withdrawals = db.collection('withdrawals'), users = db.collection('users');
  const notPaying = { $nin: ['sending', 'sent', 'unknown'] };
  const list = await withdrawals.find({ telegramId: { $in: ids }, status: 'pending', payoutStatus: notPaying }).toArray();
  let rejected = 0, mm = 0;
  for (const w of list) {
    const c = await withdrawals.findOneAndUpdate({ _id: w._id, status: 'pending', payoutStatus: notPaying }, { $set: { status: 'rejected', processedAt: new Date(), rejectReason: refund ? 'user_banned' : 'scam' } });
    if (!(c?.value !== undefined ? c.value : c)) continue;
    rejected++; mm += w.egAmount || 0;
    if (refund) await users.updateOne({ telegramId: w.telegramId }, { $inc: { egBalance: w.egAmount }, $set: { withdrawPending: false } });
  }
  return { rejected, mm };
}

// ── User Lookup: the FULL user info + moderation panel (ported from NEWTUBE's "👤 User Lookup") ──
// Used by the admin "User Lookup" button, name search results, the Top-referrers / referrals lists and the 🔎 Review buttons in alerts.
// Returns { text, kb }.
async function userPanel(db, target, backCb = 'a_menu') {
  const users = db.collection('users'), wds = db.collection('withdrawals');
  const u = await users.findOne({ telegramId: String(target) });
  if (!u) return { text: '❌ User not found.', kb: { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } };
  const id = u.telegramId;
  const [wl, refBanned, refFlagged, referrer] = await Promise.all([
    wds.find({ telegramId: id }).sort({ createdAt: -1 }).toArray(),
    users.countDocuments({ referredBy: id, isBanned: true }),
    users.countDocuments({ referredBy: id, multiAccountFlag: true }),
    u.referredBy ? users.findOne({ telegramId: u.referredBy }, { projection: { firstName: 1, username: 1 } }) : null,
  ]);
  const cyc = await buildCycleReport(db, u).catch(() => null);
  const approved = wl.filter((w) => w.status === 'approved'), rejected = wl.filter((w) => w.status === 'rejected');
  const pending = wl.filter((w) => w.status === 'pending' || w.status === 'processing');
  const paidMM = approved.reduce((a, w) => a + (w.egAmount || 0), 0), paidUsd = approved.reduce((a, w) => a + (Number(w.usdtAmount) || 0), 0);
  const lastW = wl[0];
  const lastA = [...approved].sort((a, b) => new Date(b.processedAt || b.createdAt) - new Date(a.processedAt || a.createdAt))[0];
  const ageDays = Math.floor((Date.now() - new Date(u.createdAt).getTime()) / 86400000);
  const rs = u.refStats || {};
  const sib = (u.multiAccountSiblings || []).length;
  const text =
    `👤 <b>User Info</b>\n\n` +
    `ID: <code>${u.telegramId}</code>\n` +
    `Name: <b>${escH(u.firstName)}</b> (@${escH(u.username || 'none')})\n` +
    `🔗 Refer code: <code>${escH(u.referCode || '-')}</code>\n` +
    (u.referredBy ? `🙋 Invited by: <code>${escH(u.referredBy)}</code>${referrer ? ` (${escH(referrer.firstName || '')}${referrer.username ? ' @' + escH(referrer.username) : ''})` : ''}\n` : '') +
    `\n💰 Balance: <b>${(u.egBalance || 0).toLocaleString()} $Devine</b>\n` +
    `✅ Tasks done: <b>${u.tasksDoneTotal || (u.completedTasks || []).length}</b>\n` +
    `📅 Login streak: <b>${u.loginBonus?.streak || 0}</b> (last ${escH(u.loginBonus?.lastDay || 'never')}) · 🎟 Promos used: <b>${(u.promosUsed || []).length}</b>\n` +
    `\n👥 Referrals: <b>${u.totalReferred || 0}</b> (active: <b>${u.activeReferrals || 0}</b>) · banned: <b>${refBanned}</b> · multi-account flagged: <b>${refFlagged}</b>\n` +
    `🎁 Ref earned: <b>${(u.totalRefEarnedEG || 0).toLocaleString()} $Devine</b>` +
    ` (join ${rs.join?.mm || 0} · steps ${['tasks', 'spirit1', 'spirit3', 'sp2', 'sp3', 'sp4', 'sp5', 'ads', 'adsTask', 'refs' /* adsTask+refs = old v2 steps, kept so old payouts still add up */].reduce((a, k) => a + (rs[k]?.mm || 0), 0)} · withdraw ${u.totalRefWithdrawBonus || 0})\n` +
    `\n📤 Withdrawals: <b>${wl.length}</b> total — ✅ <b>${approved.length}</b> approved (${paidMM.toLocaleString()} $Devine · $${paidUsd.toFixed(2)}) · ⏳ <b>${pending.length}</b> pending · ❌ <b>${rejected.length}</b> rejected\n` +
    `🕒 Last withdraw request: <b>${lastW ? `${fmtBDDateTime(lastW.createdAt)} — ${(lastW.egAmount || 0).toLocaleString()} $Devine (${lastW.status})` : 'Never'}</b>\n` +
    `✅ Last approved payout: <b>${lastA ? `${fmtBDDateTime(lastA.processedAt || lastA.createdAt)} — ${(lastA.egAmount || 0).toLocaleString()} $Devine` : 'Never'}</b>\n` +
    `💳 Wallet: ${u.lockedWalletAddress ? `<code>${escH(u.lockedWalletAddress)}</code>` : '<b>not set yet</b>'}${u.walletChangeStatus ? ` · change: <b>${escH(u.walletChangeStatus)}</b>` : ''}${u.walletChangeRequests ? ` · change requests: <b>${u.walletChangeRequests}</b>` : ''}\n` +
    `\n🚫 Banned: <b>${u.isBanned ? 'YES ⛔' : 'No ✅'}</b>${u.bannedReason ? ` (${escH(u.bannedReason)})` : ''}\n` +
    `🔒 Locked: <b>${u.accountLocked ? `YES 🔒 (${escH(u.accountLockedReason || 'unknown')})` : 'No ✅'}</b>\n` +
    (u.velocityFlaggedAt ? `🚩 Velocity flag: <b>${escH(u.velocityFlaggedReason || 'yes')}</b> (${fmtBDDateTime(u.velocityFlaggedAt)})\n` : '') +
    (u.multiAccountFlag ? `🚩 Multi-Account Flag: <b>YES</b> — ${sib} other account(s) on this device${u.multiAccountClearedAt ? ` (cleared ${fmtBDDate(u.multiAccountClearedAt)}, re-flagged since)` : ''}\n`
      : (u.multiAccountClearedAt ? `🚩 Multi-Account Flag: cleared by admin (${fmtBDDate(u.multiAccountClearedAt)})\n` : '')) +
    (u.ipFallbackFlag ? `⚠️ Shares an IP with another account (soft flag)\n` : '') +
    (u.accountSwitchCount ? `🔁 Device switches: <b>${u.accountSwitchCount}</b>\n` : '') +
    `🌐 Signup IP: <code>${escH(u.signupIp || '-')}</code> · app opens: <b>${u.appOpens || 0}</b>\n` +
    (cyc ? `\n${renderCycleShort(cyc)}\n` : '') +
    `\n🕒 Last active: ${fmtBDDateTime(u.lastActive)}\n📅 Joined: ${fmtBDDate(u.createdAt)} (${ageDays} day${ageDays === 1 ? '' : 's'} ago)`;
  const kb = { inline_keyboard: [
    [u.isBanned ? { text: '✅ Unban User', callback_data: `unban_${id}` } : { text: '🚫 Ban User', callback_data: `ban_${id}` }],
    [{ text: '☠️ Ban User + All Referrals', callback_data: `banall_${id}` }],
    [u.accountLocked ? { text: '🔓 Unlock Account', callback_data: `unlock_${id}` } : { text: '🔒 Lock Account', callback_data: `lock_${id}` }],
    [{ text: '🚨 Scam: Reject + Zero + Ban', callback_data: `scam_${id}` }],
    [{ text: '💸 Confiscate Balance', callback_data: `zerobal_${id}` }, { text: '🔄 Reset Referrals', callback_data: `resetrefs_${id}` }],
    [{ text: '👥 View Their Referrals', callback_data: `a_refslist_${id}_0` }, { text: '💰 Send $Devine', callback_data: `quickeg_${id}` }],
    [{ text: '📊 Cycle Report', callback_data: `cycle_${id}` }, { text: '💸 Withdraw History', callback_data: `wdhist_${id}` }],
    ...(u.velocityFlaggedAt ? [[{ text: '✅ Clear velocity flag', callback_data: `vclear_${id}` }]] : []),
    ...(u.multiAccountFlag ? [[{ text: '🧹 Clear Multi-Account Flag', callback_data: `clearmaf_${id}` }]] : []),
    [{ text: '◀️ Back to Menu', callback_data: backCb }],
  ] };
  return { text, kb };
}

// ── Admin multi-step state: saved in MongoDB (collection "adminState") ─────────────────────
// The in-memory `state` object alone is lost whenever the host restarts / sleeps / runs a 2nd instance,
// which made the admin wizards (Add Task, Promo, Broadcast, Send $Devine, Payout...) jump back to the menu.
// Before each admin update we load the saved step into `state`; after it we save (or delete) it again.
const STATE_TTL_MS = 6 * 60 * 60 * 1000; // forget an unfinished wizard after 6 hours
// Speed: the in-memory copy is the source of truth while this server is awake, so most taps need ZERO extra DB round trips.
// MongoDB is only read when memory has nothing (after a restart / sleep) and only written when the wizard state really changed.
// If you ever run 2+ server instances, set env ADMIN_STATE_SYNC=1 to always load from MongoDB.
const stateSeenAt = {};   // adminId -> last time memory was confirmed fresh
const stateSaved  = {};   // adminId -> JSON string last written to / read from MongoDB
async function loadAdminState(fromId) {
  if (process.env.ADMIN_STATE_SYNC !== '1' && stateSeenAt[fromId] && Date.now() - stateSeenAt[fromId] < STATE_TTL_MS) return;
  try {
    const doc = await (await getDb()).collection('adminState').findOne({ _id: fromId });
    if (doc && Date.now() - new Date(doc.updatedAt).getTime() < STATE_TTL_MS) {
      const { _id, updatedAt, ...rest } = doc;
      state[fromId] = rest;
    } else delete state[fromId];
    stateSaved[fromId] = JSON.stringify(state[fromId] ?? null);
    stateSeenAt[fromId] = Date.now();
  } catch (e) { console.error('loadAdminState failed:', e.message); }
}
async function saveAdminState(fromId) {
  const snap = JSON.stringify(state[fromId] ?? null);
  stateSeenAt[fromId] = Date.now();
  if (snap === stateSaved[fromId]) return;           // nothing changed -> no DB write
  try {
    const col = (await getDb()).collection('adminState');
    if (state[fromId]) await col.replaceOne({ _id: fromId }, { ...state[fromId], updatedAt: new Date() }, { upsert: true });
    else await col.deleteOne({ _id: fromId });
    stateSaved[fromId] = snap;
  } catch (e) { console.error('saveAdminState failed:', e.message); }
}

// The admin's taps/messages are processed ONE AT A TIME, in order. Telegram delivers updates in parallel, and before this
// a quick "photo + next button" could overwrite each other's wizard state (the bot then looked frozen / jumped to the menu).
const adminQueues = new Map();
// FIX (slow / "dead" panel): ONE stuck call (Telegram or MongoDB not answering) used to freeze every later tap for the whole
// timeout (40s+ measured in simulation) because each tap waits for the previous one. Now a tap may hold the queue for at most
// QUEUE_MAX_MS; after that the next tap starts anyway (the slow one keeps running in the background and still finishes).
const QUEUE_MAX_MS = 12000;
function withQueueLimit(job) {
  return () => new Promise((resolve) => {
    const timer = setTimeout(resolve, QUEUE_MAX_MS);
    Promise.resolve().then(job).catch((e) => console.error('admin job failed:', e)).finally(() => { clearTimeout(timer); resolve(); });
  });
}
function runSerial(key, job) {
  const prev = adminQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(withQueueLimit(job));
  adminQueues.set(key, next);
  next.finally(() => { if (adminQueues.get(key) === next) adminQueues.delete(key); }).catch(() => {});
  return next;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).json({ ok: true });
  // Only Telegram (which knows WEBHOOK_SECRET) may call this. Without it anyone could fake an admin button tap.
  if (!isTelegramRequest(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  // Answer Telegram IMMEDIATELY and do the work afterwards. A slow answer makes Telegram resend the same update
  // (double actions) and holds the whole bot back. The real work below uses a stub response object.
  res.status(200).json({ ok: true });
  const sink = { headersSent: true, status() { return sink; }, json() { return sink; }, end() { return sink; } };

  const t0 = Date.now();   // timing log only (see 'slow admin update' below)
  const u = req.body || {};
  const adminFrom = String(u.callback_query?.from?.id ?? u.message?.from?.id ?? '');
  const isAdminUpdate = !!ADMIN_ID && adminFrom === String(ADMIN_ID);
  const job = async () => {
    const waited = Date.now() - t0;   // time spent waiting behind the admin's previous tap (taps run one at a time)
    if (isAdminUpdate) await loadAdminState(adminFrom);
    try {
      await handleUpdate(req, sink);
    } catch (e) {
      console.error('bot update failed:', e);
      if (isAdminUpdate) send(ADMIN_ID, /connection failed|timeout|fetch failed|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|Server selection|MongoNetwork/i.test(String(e.message || e)) ? `⏳ Server was waking up / network was slow. Please tap again.` : `⚠️ Something went wrong: <code>${escH(String(e.message || e).slice(0, 200))}</code>\nTry again.`, { reply_markup: adminKb }).catch(() => {});
    } finally {
      if (isAdminUpdate) await saveAdminState(adminFrom);
      const took = Date.now() - t0;
      if (isAdminUpdate && took > 2000) console.warn(`[bot] slow admin update: ${took}ms total, ${waited}ms of it waiting for the previous tap (up ${Math.round(process.uptime())}s)`);
    }
  };
  return isAdminUpdate ? runSerial(adminFrom, job) : job();
}

async function handleUpdate(req, res) {
  if (req.method !== 'POST') return res.status(200).json({ ok: true });
  // Only Telegram (which knows WEBHOOK_SECRET) may call this. Without it anyone could fake an admin button tap.
  if (!isTelegramRequest(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const update = req.body;
  const db = await getDb();
  const users      = db.collection('users');
  const withdrawals = db.collection('withdrawals');
  const tasks      = db.collection('tasks');
  const promos     = db.collection('promos');

  // ══════════════════════════════════════════════════════════════
  // CALLBACK QUERY
  // ══════════════════════════════════════════════════════════════
  if (update.callback_query) {
    const cb     = update.callback_query;
    const fromId = String(cb.from.id);
    const data   = cb.data;
    const chatId = cb.message.chat.id;
    const msgId  = cb.message.message_id;

    answer(cb.id).catch(() => {}); // fire-and-forget: the button spinner stops, we don't wait

    // All callbacks below — admin only
    if (fromId !== String(ADMIN_ID)) return res.status(200).json({ ok: true });

    // 💸 Payout Management (lib/payoutAdmin.js)
    const payoutCtx = (cId, mId, fId) => ({ db, chatId: cId, msgId: mId, fromId: fId, send, edit, state, ObjectId });
    if (isPayoutCallback(data) && await handlePayoutCallback(data, payoutCtx(chatId, msgId, fromId))) return res.status(200).json({ ok: true });

    // 1) claim the payout (no double pay) 2) global lock (no seqno clash) 3) send USDT 4) only if confirmed -> approve.
    // Failure BEFORE anything was sent -> tap Retry. Unclear outcome -> NEVER retried automatically (double-payment risk).
    async function autoPay(w) {
      const wid = String(w._id);
      const kbFail = { inline_keyboard: [
        [{ text: '🔁 Retry Auto-Pay', callback_data: `wd_approve_${wid}` }],
        [{ text: '✋ Approve Manually', callback_data: `wd_manual_${wid}` }, { text: '❌ Reject', callback_data: `wd_reject_${wid}` }],
        [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${wid}` }] ] };
      const wu = await users.findOne({ telegramId: w.telegramId }, { projection: { username: 1, firstName: 1 } });
      const info = wdBlock(w, wu);
      const payBtn = [{ text: '💎 Pay in Tonkeeper', url: tonkeeperPayUrl(w.address, w.usdtAmount) }];
      kbFail.inline_keyboard.unshift(payBtn);
      const kbUnclear = { inline_keyboard: [payBtn, [{ text: '✋ Approve Manually', callback_data: `wd_manual_${wid}` }, { text: '❌ Reject', callback_data: `wd_reject_${wid}` }]] };
      const dayMax = Number(process.env.TON_PAYOUT_DAILY_MAX_USD);
      if (dayMax > 0) {
        const agg = await withdrawals.aggregate([
          { $match: { payoutStatus: { $in: ['sent', 'unknown'] }, payoutStartedAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) } } },
          { $group: { _id: null, total: { $sum: '$usdtAmount' } } } ]).toArray();
        const used = agg[0]?.total || 0;
        if (used + (w.usdtAmount || 0) > dayMax) {
          await edit(chatId, msgId, `🛡 <b>Daily payout limit reached.</b>\n\n${info}\n\nLast 24h auto-paid: <b>$${used.toFixed(4)}</b> · this one: <b>$${(w.usdtAmount || 0).toFixed(4)}</b> · limit: <b>$${dayMax}</b>\n\nPay by hand and tap Approve Manually, or raise <code>TON_PAYOUT_DAILY_MAX_USD</code>.`, { reply_markup: kbFail });
          return null;
        }
      }
      const claim = await withdrawals.findOneAndUpdate(
        { _id: w._id, status: 'pending', payoutStatus: { $nin: ['sending', 'sent', 'unknown'] } },
        { $set: { payoutStatus: 'sending', payoutStartedAt: new Date() } }, { returnDocument: 'after' });
      if (!(claim?.value !== undefined ? claim.value : claim)) {
        await edit(chatId, msgId, `⚠️ Withdrawal <code>${wid}</code> is already being paid or its payment status is unclear (check the payout wallet).\n\n${info}`, { reply_markup: { inline_keyboard: [[{ text: '✋ Approve Manually', callback_data: `wd_manual_${wid}` }]] } });
        return null;
      }
      const locks = db.collection('botSettings');
      await locks.updateOne({ _id: 'payoutLock' }, { $setOnInsert: { until: 0 } }, { upsert: true });
      const gotLock = await locks.findOneAndUpdate({ _id: 'payoutLock', until: { $lt: Date.now() } }, { $set: { until: Date.now() + 45000 } });
      if (!gotLock) {
        await withdrawals.updateOne({ _id: w._id }, { $set: { payoutStatus: 'failed', payoutError: 'another payout is in progress' } });
        await edit(chatId, msgId, '⏳ Another payout is being sent right now. Wait ~30 seconds and tap Approve again.', { reply_markup: { inline_keyboard: [[{ text: '✅ Approve (auto-pay)', callback_data: `wd_approve_${wid}` }]] } });
        return null;
      }
      try {
        await edit(chatId, msgId, `💸 Sending <b>$${(w.usdtAmount || 0).toFixed(4)} USDT</b> to <code>${escH(w.address)}</code> ...\n\nDo not tap anything, this takes ~15 seconds.`);
        let result;
        try {
          const { sendUsdtPayout } = await import('../lib/tonPayout.js');
          result = await sendUsdtPayout({ toAddress: w.address, amountUsd: w.usdtAmount });
        } catch (e) {
          const m = escH(String(e.message || e).slice(0, 400));
          if (e.safeToRetry === false) {
            await withdrawals.updateOne({ _id: w._id }, { $set: { payoutStatus: 'unknown', payoutError: String(e.message || e).slice(0, 400) } });
            await edit(chatId, msgId, `⚠️ <b>Payment status UNCLEAR</b> for <code>${wid}</code>\n\n${info}\n\n${m}\n\n<b>Do NOT retry.</b> Open the payout wallet and check the latest outgoing USDT transfer. If it reached the user, tap Approve Manually; if not, Reject (refunds).`, { reply_markup: kbUnclear });
          } else {
            await withdrawals.updateOne({ _id: w._id }, { $set: { payoutStatus: 'failed', payoutError: String(e.message || e).slice(0, 400) } });
            let walletNote = '';
            try { const { getPayoutWalletInfo } = await import('../lib/tonPayout.js'); const wi = await getPayoutWalletInfo(); walletNote = `\n\n💼 Payout wallet (top up here):\n<code>${wi.address}</code>\nHas now: <b>${wi.usdt} USDT</b> · <b>${wi.ton.toFixed(3)} TON</b> (TON pays the network fee)`; } catch {}
            await edit(chatId, msgId, `❌ <b>Auto-pay failed — nothing was sent.</b>\n\n${info}\n\n${m}${walletNote}\n\nTop up the payout wallet, then tap Retry. Or pay by hand with the Tonkeeper button, then tap Approve Manually.`, { reply_markup: kbFail });
          }
          return null;
        }
        if (!result.confirmed) {
          await withdrawals.updateOne({ _id: w._id }, { $set: { payoutStatus: 'unknown', payoutError: 'sent, not confirmed within 14s' } });
          await edit(chatId, msgId, `⚠️ <b>Sent, but not confirmed yet</b> for <code>${wid}</code>\n\n${info}\n\nThe transfer was submitted but not visible within 14 seconds. <b>Do NOT retry.</b> Check the payout wallet, then Approve Manually (if it arrived) or Reject.`, { reply_markup: kbUnclear });
          return null;
        }
        await withdrawals.updateOne({ _id: w._id }, { $set: { payoutStatus: 'sent', payoutSeqno: result.seqno, payoutAt: new Date(), ...(result.txHash ? { payoutTxHash: result.txHash } : {}) } });
        // Payout Proof ledger: the transfer was seen on the TON network, so this is a real, verified payment
        try { await recordSuccessfulPayout(db, w, { network: 'TON', txHash: result.txHash, paidAmount: w.usdtAmount, verifiedBy: 'onchain', adminId: ADMIN_ID }); }
        catch (e) { console.error('payout record failed (auto-pay was sent, record it from Payout Management):', e); }
        return { link: result.txHash ? `https://tonviewer.com/transaction/${result.txHash}` : `https://tonviewer.com/${encodeURIComponent(String(w.address).trim())}` };
      } finally {
        await locks.updateOne({ _id: 'payoutLock' }, { $set: { until: 0 } }).catch(() => {});
      }
    }

    if (data === 'a_manual') {
      const rows = await withdrawals.find({ status: 'approved', method: 'tonkeeper', payoutStatus: { $nin: ['sent', 'manual_paid'] }, processedAt: { $gte: new Date(Date.now() - 7 * 86400000) } }).sort({ processedAt: -1 }).limit(8).toArray();
      if (!rows.length) { await edit(chatId, msgId, '🧾 <b>Manual Approvals</b>\n\nNothing to check: every approved withdrawal of the last 7 days was auto-paid or marked paid.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      const us = await users.find({ telegramId: { $in: rows.map((r) => r.telegramId) } }, { projection: { telegramId: 1, username: 1, firstName: 1 } }).toArray();
      const byId = Object.fromEntries(us.map((x) => [x.telegramId, x]));
      await edit(chatId, msgId, `🧾 <b>Manual Approvals</b> (last 7 days)\n\nThese were approved by hand or the auto-pay did not confirm. If you really sent the money tap <b>Mark paid</b>, otherwise pay with the Tonkeeper button. ${rows.length} below ⬇️`, { reply_markup: backKb });
      for (const r of rows) {
        await send(chatId, `${wdBlock(r, byId[r.telegramId])}\n🕒 ${new Date(r.processedAt).toISOString().replace('T', ' ').slice(0, 16)} UTC`, { reply_markup: { inline_keyboard: [
          [{ text: '💎 Pay in Tonkeeper', url: tonkeeperPayUrl(r.address, r.usdtAmount) }],
          [{ text: '✅ Mark paid', callback_data: `wd_paid_${r._id}` }] ] } });
      }
      return res.status(200).json({ ok: true });
    }
    if (data === 'a_payout') {
      let t;
      if (!autoPayState().on && !process.env.TON_PAYOUT_MNEMONIC) t = `💳 <b>Payout Wallet</b>\n\n⚙️ Auto-pay: <b>OFF</b>\n❌ ${escH(autoPayState().why)}. Withdrawals stay manual.`;
      else {
        try {
          const { getPayoutWalletInfo, payoutMaxUsd } = await import('../lib/tonPayout.js');
          const i = await getPayoutWalletInfo();
          t = `💳 <b>Payout Wallet</b>\n\n⚙️ Auto-pay: <b>${autoPayState().on ? 'ON ✅' : `OFF (${escH(autoPayState().why)})`}</b>\n📍 <code>${i.address}</code> (${i.version})\n💎 TON: <b>${i.ton.toFixed(3)}</b> (≈0.05 needed per payout for gas)\n💵 USDT: <b>${i.usdt.toFixed(2)}</b>\n🛡 Max per payout: <b>$${payoutMaxUsd()}</b>\n📆 Max per 24h: <b>${Number(process.env.TON_PAYOUT_DAILY_MAX_USD) > 0 ? '$' + Number(process.env.TON_PAYOUT_DAILY_MAX_USD) : 'no limit'}</b>`;
        } catch (e) { t = `💳 <b>Payout Wallet</b>\n\n❌ ${escH(String(e.message || e).slice(0, 300))}`; }
      }
      await edit(chatId, msgId, t, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── Approve / Reject withdrawal ───────────────────────────
    if (data.startsWith('wd_view_')) {            // back to the full details + buttons
      const vw = await withdrawals.findOne({ _id: new ObjectId(data.replace('wd_view_', '')), status: 'pending' });
      if (!vw) { await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Already processed', show_alert: true }); return res.status(200).json({ ok: true }); }
      const vu = await users.findOne({ telegramId: vw.telegramId }, { projection: { username: 1, firstName: 1 } });
      const vid = String(vw._id);
      await edit(chatId, msgId, `💸 <b>Withdrawal request</b>\n\n${wdBlock(vw, vu)}`, { reply_markup: { inline_keyboard: [
        [{ text: '✅ Approve (auto-pay)', callback_data: `wd_approve_${vid}` }],
        [{ text: '💎 Pay in Tonkeeper', url: tonkeeperPayUrl(vw.address, vw.usdtAmount) }],
        [{ text: '✋ Approve Manually', callback_data: `wd_manual_${vid}` }, { text: '❌ Reject', callback_data: `wd_reject_${vid}` }],
        [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${vid}` }] ] } });
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('wd_paid_')) {            // you sent it: record the payment (network → tx hash → amount) so it counts in Payout Proof
      const pw = await withdrawals.findOne({ _id: new ObjectId(data.replace('wd_paid_', '')) });
      if (!pw) { await edit(chatId, msgId, '❌ Withdrawal not found.'); return res.status(200).json({ ok: true }); }
      if (pw.payoutId) { await edit(chatId, msgId, '✅ Already recorded as paid.'); return res.status(200).json({ ok: true }); }
      await edit(chatId, msgId, '🧾 Recording the payment… (see the next message)');
      await startPayoutRecord(payoutCtx(chatId, msgId, fromId), pw);
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('wd_approve_') || data.startsWith('wd_reject_') || data.startsWith('wd_manual_') || data.startsWith('wd_mconfirm_')) {
      const approve = !data.startsWith('wd_reject_');
      const wid = data.replace(/^wd_(approve|reject|manual|mconfirm)_/, '');
      const apState = autoPayState();
      if (data.startsWith('wd_manual_') || (data.startsWith('wd_approve_') && !apState.on)) {        // ask first: approving posts "Payment Successful" in the public channel
        // (plain Approve with auto-pay OFF used to approve with NO money sent; now it stops here and tells the admin why)
        const mw = await withdrawals.findOne({ _id: new ObjectId(wid), status: 'pending' });
        if (!mw) { await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Already processed', show_alert: true }); return res.status(200).json({ ok: true }); }
        const mu = await users.findOne({ telegramId: mw.telegramId }, { projection: { username: 1, firstName: 1 } });
        await edit(chatId, msgId, `${data.startsWith('wd_approve_') ? `⚠️ <b>Auto-pay is OFF — nothing was sent.</b>\n${escH(apState.why)}.\nFix it on the server (Render → Environment), then tap Approve again. Check 💳 Payout Wallet.\n\n` : ''}✋ <b>Approve manually?</b>\n\nTap <b>Yes</b> ONLY if you have already sent the USDT yourself. Approving posts a "Payment Successful" proof in the channel and pays the referral commissions.\n\n${wdBlock(mw, mu)}`, { reply_markup: { inline_keyboard: [
          [{ text: '💎 Pay in Tonkeeper first', url: tonkeeperPayUrl(mw.address, mw.usdtAmount) }],
          [{ text: '✅ Yes, I sent it', callback_data: `wd_mconfirm_${wid}` }],
          [{ text: '◀ Back', callback_data: `wd_view_${wid}` }] ] } });
        return res.status(200).json({ ok: true });
      }

      // FIX: Reject refunds the balance. If the USDT was already sent (or is being sent right now) a refund would pay the user TWICE.
      if (!approve) {
        const rw = await withdrawals.findOne({ _id: new ObjectId(wid), status: 'pending' }, { projection: { payoutStatus: 1 } });
        if (rw && ['sending', 'sent'].includes(rw.payoutStatus)) {
          await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'The USDT was already sent (or is being sent right now). Do NOT reject. Use Approve Manually.', show_alert: true });
          return res.status(200).json({ ok: true });
        }
      }

      // 💸 AUTO PAYOUT (ported from NEWTUBE). ✅ Approve on a TonKeeper withdrawal pays the USDT automatically when
      // TON_PAYOUT_ENABLED=1; "✋ Approve Manually" approves WITHOUT sending (you paid by hand). Nothing is sent otherwise.
      let txLink = null;
      if (data.startsWith('wd_approve_') && autoPayState().on) {
        const pre = await withdrawals.findOne({ _id: new ObjectId(wid), status: 'pending' });
        if (pre && pre.method === 'tonkeeper') {
          const r = await autoPay(pre);
          if (!r) return res.status(200).json({ ok: true });
          txLink = r.link;
        }
      }
      // Atomic claim: flips pending -> approved/rejected in one step, so a
      // double-tap on Approve can never pay the referral bonus twice.
      const claimed = await withdrawals.findOneAndUpdate(
        { _id: new ObjectId(wid), status: 'pending' },
        { $set: { status: approve ? 'approved' : 'rejected', processedAt: new Date(), ...(txLink ? { txLink } : {}), ...(data.startsWith('wd_mconfirm_') ? { payoutStatus: 'manual', manualApprovedAt: new Date() } : {}) } },
        { returnDocument: 'before' }
      );
      const w = claimed?.value || claimed;
      if (!w) {
        await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Already processed', show_alert: true });
        await tgApi('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {}); // remove the stale buttons
        return res.status(200).json({ ok: true });
      }
      // The request is decided: take the Approve / Reject / Wrong Address / Scam buttons off the admin card so it cannot be tapped again.
      await tgApi('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      if (!w.serial) { try { w.serial = await nextWithdrawSerial(db); await withdrawals.updateOne({ _id: w._id }, { $set: { serial: w.serial } }); } catch {} }
      if (!approve) {
        await users.updateOne({ telegramId: w.telegramId }, { $inc: { egBalance: w.egAmount }, $set: { withdrawPending: false, } }); // rejected: balance is given back
      } else {
        // 📊 cycle report: freeze what the user earned this cycle into the withdrawal, then start a fresh cycle
        try {
          const cu = await users.findOne({ telegramId: w.telegramId }, { projection: { cy: 1, telegramId: 1 } });
          await withdrawals.updateOne({ _id: w._id }, { $set: { cycle: makeCycleSnapshot(await buildCycleReport(db, cu || {})) } });
        } catch (e) { console.error('cycle snapshot failed:', e); }
        await users.updateOne({ telegramId: w.telegramId }, { $set: { withdrawPending: false }, $inc: { withdrawalsApproved: 1, totalWithdrawnMM: w.egAmount }, $unset: { cy: '' } });
      }

      // 🧾 Payout Proof ledger: an approved withdrawal always counts in the public totals (see ensurePayoutRecorded)
      let payoutRec = null;
      if (approve) {
        const rpu = await users.findOne({ telegramId: w.telegramId }, { projection: { username: 1, firstName: 1 } });
        payoutRec = await ensurePayoutRecorded(db, w, rpu, txLink, ADMIN_ID);
        await postPaymentProof(w, rpu, txLink);   // 📢 public proof channel post (moved up: nothing below can skip it any more)
      }

      // Withdrawal commissions (paid when a withdrawal is APPROVED, on top: nothing is taken from anyone):
      //   1st generation = whoever referred the withdrawer  -> 15%
      //   2nd generation = whoever referred that person     -> 5%
      // The step rewards (lib/refReward.js, 1,400 per friend) are separate from this.
      let bonusInfo = '';
      if (approve) {
        const wUser = await users.findOne({ telegramId: w.telegramId }, { projection: { referredBy: 1 } });
        const g1 = wUser?.referredBy || null;
        const mid = g1 ? await users.findOne({ telegramId: g1 }, { projection: { referredBy: 1 } }) : null;
        const g2 = mid?.referredBy || null;
        const pay = async (to, pct, key, label) => {
          const bonus = Math.floor(w.egAmount * pct * 100) / 100;
          if (!to || bonus <= 0) return 0;
          const r = await users.updateOne(
            { telegramId: to, isBanned: { $ne: true }, accountLocked: { $ne: true } },
            { $inc: { egBalance: bonus, totalRefEarnedEG: bonus, totalRefWithdrawBonus: bonus, [`refStats.${key}.n`]: 1, [`refStats.${key}.mm`]: bonus, ...cyInc('refCommission', bonus) }, $min: cyMin() }
          );
          if (!r.modifiedCount) return 0;
          await send(to, `🎁 <b>${label}</b>\n\nYou earned <b>+${bonus} $Devine</b> (${Math.round(pct * 100)}%) from an approved withdrawal.`);
          bonusInfo += `\n🎁 ${label}: ${bonus} $Devine → <code>${to}</code>`;
          return bonus;
        };
        const b1 = await pay(g1, GEN1_PCT, 'g1', 'Friend Withdrawal Bonus');
        const b2 = await pay(g2, GEN2_PCT, 'g2', 'Level 2 Commission');
        if (b1 || b2) await withdrawals.updateOne({ _id: new ObjectId(wid) }, { $set: { referralBonus: b1, referralBonusTo: g1, referralBonus2: b2, referralBonus2To: g2 } });
      }

      await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: approve ? '✅ Approved' : '❌ Rejected', show_alert: true });
      const notif = approve
        ? `✅ <b>Withdrawal ${wdNo(w)} Approved!</b>\n\n💰 ${w.egAmount} $Devine → ${w.usdtAmount} USDT\n📤 ${w.method}\n📍 <code>${w.address}</code>${txLink ? `\n🔗 <a href="${txLink}">View transaction</a>` : ''}`
        : `❌ <b>Withdrawal ${wdNo(w)} Rejected.</b>\nYour ${w.egAmount} $Devine has been refunded.`;
      await send(w.telegramId, notif);
      if (bonusInfo) await send(chatId, `✅ Approved.${bonusInfo}`);
      if (approve && data.startsWith('wd_mconfirm_')) {   // pay-by-hand: already counted in Payout Proof above; the hash is optional
        await send(chatId, payoutRec?.ok
          ? `🧾 <b>Recorded in Payout Proof</b> (Confirmed by admin).\n\nOptional: add the transaction hash so players see a <b>View Tx</b> link and a verified check.`
          : `⚠️ Approved, but it could not be added to Payout Proof automatically. Open it and record the payment.`,
          { reply_markup: { inline_keyboard: [[{ text: payoutRec?.ok ? '✏️ Add tx hash' : '🧾 Record payment', callback_data: payoutRec?.ok ? `ppe_${w._id}` : `wd_paid_${w._id}` }], [{ text: '◀️ Payout Management', callback_data: 'a_payouts' }]] } });
      }
      return res.status(200).json({ ok: true });
    }

    // ── Ban / Unban from user lookup ──────────────────────────
    if (data.startsWith('ban_') || data.startsWith('unban_')) {
      const isBan  = data.startsWith('ban_');
      const target = isBan ? data.slice(4) : data.slice(6);
      await users.updateOne({ telegramId: target }, isBan ? { $set: { isBanned: true, bannedAt: new Date() } } : { $set: { isBanned: false }, $unset: { bannedAt: '' } }); // bannedAt starts the 60-day auto-delete (lib/indexes.js)
      if (isBan) await markBanned(db, [target]); else await markUnbanned(db, [target]); // permanent registry: banned IDs can't re-register
      const rp = isBan ? await rejectPending(db, [target], true) : { rejected: 0 }; // a banned user's pending withdrawals are cancelled (refunded), so they can never be approved by mistake
      await edit(chatId, msgId, `${isBan ? '🚫 Banned' : '✅ Unbanned'}: <code>${target}</code>${rp.rejected ? `\n❌ ${rp.rejected} pending withdrawal(s) rejected + refunded` : ''}`, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── 🚨 SCAM: reject every pending withdrawal (NO refund) + zero the balance + permanent ban, in one tap (step 1 = preview) ──
    if (data.startsWith('scam_')) {
      const target = data.slice(5);
      const su = await users.findOne({ telegramId: target });
      if (!su) { await edit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      const pend = await withdrawals.find({ telegramId: target, status: 'pending' }).project({ egAmount: 1 }).toArray();
      const pendMM = pend.reduce((a, x) => a + (x.egAmount || 0), 0);
      await edit(chatId, msgId,
        `🚨 <b>Scam: Reject + Zero + Ban</b>\n\nUser: <code>${target}</code> ${escH(su.firstName || '')}${su.username ? ' (@' + escH(su.username) + ')' : ''}\n` +
        `💰 Balance now: <b>${(su.egBalance || 0).toLocaleString()} $Devine</b> → will be 0\n⏳ Pending withdrawals: <b>${pend.length}</b> (${pendMM.toLocaleString()} $Devine) → rejected, <b>NOT refunded</b>\n🚫 Account: banned for ever (cannot register again)\n\n⚠️ Make sure you have proof. This cannot be undone with one tap.`,
        { reply_markup: { inline_keyboard: [[{ text: '✅ Yes, do it', callback_data: `scamgo_${target}` }], [{ text: '◀️ Cancel', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('scamgo_')) {
      const target = data.slice(7);
      const su = await users.findOne({ telegramId: target }, { projection: { egBalance: 1 } });
      if (!su) { await edit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      const rp = await rejectPending(db, [target], false);                       // 1) reject pending, keep the money
      const seized = (su.egBalance || 0) + rp.mm;
      await users.updateOne({ telegramId: target }, { $set: { egBalance: 0, isBanned: true, bannedAt: new Date(), bannedReason: 'scam', withdrawPending: false } }); // 2) zero + 3) ban
      await markBanned(db, [target]);                                            // permanent: cannot register again
      await edit(chatId, msgId, `🚨 <b>Done</b>\n\nUser <code>${target}</code>\n🚫 Banned for ever\n💸 Balance zeroed — confiscated <b>${seized.toLocaleString()} $Devine</b>\n❌ Pending withdrawals rejected: <b>${rp.rejected}</b> (no refund)`, { reply_markup: { inline_keyboard: [[{ text: '👤 View User', callback_data: `lookupe_${target}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }

    // ── Withdraw: wrong address -> reject + refund + let the user fix the wallet ──
    if (data.startsWith('wd_wrongaddr_')) {
      const wid = data.replace('wd_wrongaddr_', '');
      const claimed = await withdrawals.findOneAndUpdate({ _id: new ObjectId(wid), status: 'pending', payoutStatus: { $nin: ['sending', 'sent'] } }, { $set: { status: 'rejected', processedAt: new Date(), rejectReason: 'wrong_address' } }, { returnDocument: 'before' });
      const w = claimed?.value || claimed;
      if (!w) { await edit(chatId, msgId, 'Already processed (or the USDT was already sent: then use Approve Manually).', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      await users.updateOne({ telegramId: w.telegramId }, { $inc: { egBalance: w.egAmount }, $set: { withdrawPending: false, walletChangeStatus: 'approved' } });
      await edit(chatId, msgId, `⚠️ Rejected (wrong address) + refunded: <code>${w.telegramId}</code>`, { reply_markup: backKb });
      await send(w.telegramId, `⚠️ <b>Withdrawal rejected — wrong address.</b>\n\nYour ${w.egAmount} $Devine was refunded. Open the app → Profile → Withdraw and enter your correct TonKeeper address.`).catch(() => {});
      return res.status(200).json({ ok: true });
    }
    // ── Wallet change: accept / deny ──
    if (data.startsWith('wc_ok_') || data.startsWith('wc_no_')) {
      const ok = data.startsWith('wc_ok_');
      const target = data.slice(6);
      if (ok) await users.updateOne({ telegramId: target, walletChangeStatus: 'pending' }, { $set: { walletChangeStatus: 'approved' } });
      else await users.updateOne({ telegramId: target, walletChangeStatus: 'pending' }, { $unset: { walletChangeStatus: '' } });
      await edit(chatId, msgId, `${ok ? '✅ Wallet change accepted' : '❌ Wallet change denied'}: <code>${target}</code>`, { reply_markup: backKb });
      await send(target, ok ? '✅ <b>Wallet change approved.</b>\n\nOpen Profile → Withdraw and enter your new TonKeeper address.' : '❌ <b>Wallet change denied.</b>').catch(() => {});
      return res.status(200).json({ ok: true });
    }

    // ── Signup Bursts (ported from NEWTUBE) ────────────────────
    if (data === 'a_dbh' || data === 'dbh_fix') {
      await handleDbHealthCallback(data, { db, chatId, msgId, send, edit, backKb });
      return res.status(200).json({ ok: true });
    }
    if (data === 'a_fraud' || data.startsWith('fs_')) {
      await handleFraudCallback(data, { db, chatId, msgId, send, edit, backKb });
      return res.status(200).json({ ok: true });
    }
    if (data === 'a_signups' || data.startsWith('sb_')) {
      await handleSignupCallback(data, { db, chatId, msgId, send, edit, backKb });
      return res.status(200).json({ ok: true });
    }

    // ── Full user panel: lookup_ = send a NEW message (alerts), lookupe_ = edit in place (Back to User buttons) ──
    if (data.startsWith('lookup_') || data.startsWith('lookupe_')) {
      const inPlace = data.startsWith('lookupe_');
      const panel = await userPanel(db, data.slice(inPlace ? 8 : 7));
      if (inPlace) await edit(chatId, msgId, panel.text, { reply_markup: panel.kb });
      else await send(chatId, panel.text, { reply_markup: panel.kb });
      return res.status(200).json({ ok: true });
    }
    const viewKb = (t) => ({ inline_keyboard: [[{ text: '👤 View User', callback_data: `lookupe_${t}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] });

    // ── ☠️ Ban User + All Referrals (step 1 = preview, step 2 = do it). Only DIRECT referrals (1 level) are banned. ──
    if (data.startsWith('banall_')) {
      const target = data.slice(7);
      const total = await users.countDocuments({ referredBy: target });
      const alreadyBanned = await users.countDocuments({ referredBy: target, isBanned: true });
      const toBan = total - alreadyBanned;
      const withActivity = await users.countDocuments({ referredBy: target, isBanned: { $ne: true }, tasksDoneTotal: { $gt: 0 } });
      const tInfo = await users.findOne({ telegramId: target }, { projection: { username: 1, firstName: 1, isBanned: 1 } });
      await edit(chatId, msgId,
        `☠️ <b>Ban User + All Referrals</b>\n\nReferrer: <code>${target}</code> (@${escH(tInfo?.username || 'n/a')})${tInfo?.isBanned ? ' — already banned' : ''}\n` +
        `👥 Total referrals: <b>${total}</b>\n🔒 Already banned: <b>${alreadyBanned}</b>\n⛔ Will be banned now: <b>${toBan}</b> (${withActivity} of them have completed a task)\n\n` +
        `⚠️ Referrer + all ${toBan} referral accounts will be banned permanently. Make sure you have proof — real users invited by this person will be banned too.`,
        { reply_markup: { inline_keyboard: [[{ text: `✅ Yes, ban referrer + ${toBan} referrals`, callback_data: `banallgo_${target}` }], [{ text: '◀️ Cancel', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('banallgo_')) {
      const target = data.slice(9);
      const now = new Date();
      const refIds = (await users.find({ referredBy: target, isBanned: { $ne: true } }).project({ telegramId: 1 }).toArray()).map((d) => d.telegramId);
      if (refIds.length) await users.updateMany({ telegramId: { $in: refIds } }, { $set: { isBanned: true, bannedAt: now, bannedReason: 'referral_network_ban', bannedViaReferrer: target } });
      await users.updateOne({ telegramId: target }, { $set: { isBanned: true, bannedAt: now, bannedReason: 'referral_network_ban' } });
      const allIds = [target, ...refIds];
      for (let i = 0; i < allIds.length; i += 1000) await markBanned(db, allIds.slice(i, i + 1000)); // permanent registry
      const pendingWd = await withdrawals.countDocuments({ telegramId: { $in: allIds }, status: 'pending' });
      await edit(chatId, msgId, `☠️ <b>Done</b>\n\nReferrer <code>${target}</code> banned.\nReferrals newly banned: <b>${refIds.length}</b>` +
        (pendingWd ? `\n\n⚠️ <b>${pendingWd}</b> pending withdrawal(s) from these accounts still need a manual Reject.` : ''), { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── Confiscate balance (zero the spendable $Devine) ──
    if (data.startsWith('zerobal_')) {
      const target = data.slice(8);
      const u = await users.findOne({ telegramId: target }, { projection: { egBalance: 1 } });
      if (!u) { await edit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      const seized = u.egBalance || 0;
      await users.updateOne({ telegramId: target }, { $set: { egBalance: 0 } });
      await edit(chatId, msgId, `💸 Confiscated <b>${seized.toLocaleString()} $Devine</b> from <code>${target}</code> — balance is now 0.`, { reply_markup: viewKb(target) });
      return res.status(200).json({ ok: true });
    }
    // ── Reset referral counters (fake-referral farms) ──
    if (data.startsWith('resetrefs_')) {
      const target = data.slice(10);
      await users.updateOne({ telegramId: target }, { $set: { totalReferred: 0, activeReferrals: 0 } });
      await edit(chatId, msgId, `🔄 Referral counters reset for <code>${target}</code> (count → 0).`, { reply_markup: viewKb(target) });
      return res.status(200).json({ ok: true });
    }
    // ── Clear the multi-account flag (a real shared family device) ──
    if (data.startsWith('clearmaf_')) {
      const target = data.slice(9);
      await users.updateOne({ telegramId: target }, { $set: { multiAccountFlag: false, multiAccountClearedAt: new Date(), multiAccountClearedBy: fromId } });
      await edit(chatId, msgId, `🧹 Multi-account flag cleared for <code>${target}</code>.`, { reply_markup: viewKb(target) });
      return res.status(200).json({ ok: true });
    }
    // ── Quick "Send $Devine" from the user panel (target already known) ──
    if (data.startsWith('quickeg_')) {
      const target = data.slice(8);
      state[fromId] = { step: 'sendeg_amount', targetId: target };
      await edit(chatId, msgId, `💰 How many <b>$Devine</b> to send to <code>${target}</code>? (negative number to deduct)`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }

    // ── 📊 Cycle report: what this user earned since the last approved withdrawal ──
    if (data.startsWith('cycle_')) {
      const target = data.slice(6);
      const tu = await users.findOne({ telegramId: target });
      if (!tu) { await edit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      await edit(chatId, msgId, renderCycleFull(tu, await buildCycleReport(db, tu)), { reply_markup: { inline_keyboard: [
        [{ text: '💸 Withdraw History', callback_data: `wdhist_${target}` }], [{ text: '◀️ Back to User', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }
    // ── 💸 Withdraw history (+ a snapshot of what the user earned in each cycle) ──
    if (data.startsWith('wdhist_')) {
      const target = data.slice(7);
      const all = await withdrawals.find({ telegramId: target }).sort({ createdAt: -1 }).toArray();
      const cnt = (st) => all.filter((x) => x.status === st).length;
      const paidMM = all.filter((x) => x.status === 'approved').reduce((a, x) => a + (x.egAmount || 0), 0);
      let out = `💸 <b>Withdraw History</b>\nUser: <code>${target}</code>\nTotal: <b>${all.length}</b> · ✅ approved <b>${cnt('approved')}</b> (${paidMM.toLocaleString()} $Devine) · ⏳ pending <b>${cnt('pending') + cnt('processing')}</b> · ❌ rejected <b>${cnt('rejected')}</b>\n\n`;
      out += all.length ? all.slice(0, 12).map((x, i) => {
        const icon = x.status === 'approved' ? '✅' : x.status === 'rejected' ? '❌' : '⏳';
        let line = `${i + 1}) ${icon} <b>${fmtBDDateTime(x.createdAt)}</b> — ${(x.egAmount || 0).toLocaleString()} $Devine ($${Number(x.usdtAmount || 0).toFixed(4)}) · ${x.status}`;
        if (x.processedAt && x.status !== 'pending') line += `\n     decided: ${fmtBDDateTime(x.processedAt)}`;
        if (x.cycle) line += `\n     ${renderCycleSnapshotLine(x.cycle)}`;
        return line;
      }).join('\n') : 'No withdrawals.';
      if (out.length > 3900) out = out.slice(0, 3900) + '…';
      await edit(chatId, msgId, out, { reply_markup: { inline_keyboard: [[{ text: '◀️ Back to User', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }

    // ── 👥 A user's referrals (paged) ──
    if (data.startsWith('a_refslist_')) {
      const rest = data.slice(11), cut = rest.lastIndexOf('_');
      const target = rest.slice(0, cut), page = Math.max(0, parseInt(rest.slice(cut + 1), 10) || 0), PER = 15;
      const total = await users.countDocuments({ referredBy: target });
      const list = await users.find({ referredBy: target }).sort({ createdAt: -1 }).skip(page * PER).limit(PER).toArray();
      if (!list.length) { await edit(chatId, msgId, '👥 No referred users found.', { reply_markup: { inline_keyboard: [[{ text: '◀️ Back to User', callback_data: `lookupe_${target}` }]] } }); return res.status(200).json({ ok: true }); }
      let out = `👥 <b>Referrals of <code>${target}</code></b> (${total} total) — page ${page + 1}/${Math.ceil(total / PER)}\n\n`;
      list.forEach((x, i) => {
        out += `<b>${page * PER + i + 1}.</b> <code>${x.telegramId}</code> ${escH(x.firstName || '')} (@${escH(x.username || 'n/a')})${x.isBanned ? ' 🔒 banned' : ''}${x.multiAccountFlag ? ' 🚩' : ''}\n` +
               `   ✅ ${x.tasksDoneTotal || (x.completedTasks || []).length} tasks · 💰 ${(x.egBalance || 0).toLocaleString()} $Devine\n   📅 ${fmtBDDate(x.createdAt)}\n\n`;
      });
      const nav = [];
      if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `a_refslist_${target}_${page - 1}` });
      if ((page + 1) * PER < total) nav.push({ text: 'Next ▶️', callback_data: `a_refslist_${target}_${page + 1}` });
      await edit(chatId, msgId, out.slice(0, 4000), { reply_markup: { inline_keyboard: [
        ...list.map((x) => [{ text: `👤 ${x.firstName || 'User'} (@${x.username || 'n/a'})`, callback_data: `lookup_${x.telegramId}` }]),
        ...(nav.length ? [nav] : []), [{ text: '◀️ Back to User', callback_data: `lookupe_${target}` }]] } });
      return res.status(200).json({ ok: true });
    }
    // ── 👥 All users (newest first) ──
    if (data.startsWith('a_allusers_')) {
      const page = Math.max(0, parseInt(data.slice(11), 10) || 0), PER = 10;
      const total = await users.estimatedDocumentCount();
      const list = await users.find().sort({ createdAt: -1 }).skip(page * PER).limit(PER).toArray();
      if (!list.length) { await edit(chatId, msgId, '📭 No users yet.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      let out = `👥 <b>All Users</b> (${total} total) — page ${page + 1}/${Math.ceil(total / PER)}\n\n`;
      list.forEach((x, i) => { out += `<b>${page * PER + i + 1}.</b> ${escH(x.firstName || 'User')} (@${escH(x.username || 'n/a')})${x.isBanned ? ' 🔒' : ''}\n   ID: <code>${x.telegramId}</code> | 💰 ${(x.egBalance || 0).toLocaleString()} $Devine | 👥 ${x.totalReferred || 0} refs\n\n`; });
      const nav = [];
      if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `a_allusers_${page - 1}` });
      if ((page + 1) * PER < total) nav.push({ text: 'Next ▶️', callback_data: `a_allusers_${page + 1}` });
      await edit(chatId, msgId, out, { reply_markup: { inline_keyboard: [
        ...list.map((x) => [{ text: `👤 ${x.firstName || 'User'} (@${x.username || 'n/a'})`, callback_data: `lookup_${x.telegramId}` }]),
        ...(nav.length ? [nav] : []), [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    // ── Clear a velocity flag ─────────────────────────────────────
    if (data.startsWith('vclear_')) {
      const target = data.slice(7);
      await users.updateOne({ telegramId: target }, { $unset: { velocityFlaggedAt: '', velocityFlaggedReason: '' } });
      await edit(chatId, msgId, `✅ Velocity flag cleared: <code>${target}</code>`, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── Lock / Unlock (bot-pattern alerts) ──────────────────────
    if (/^(un)?lock_/.test(data)) {
      const lk = data.startsWith('lock_');
      const target = data.replace(/^(un)?lock_/, '');
      await users.updateOne({ telegramId: target }, lk
        ? { $set: { accountLocked: true, accountLockedAt: new Date(), accountLockedReason: 'admin' } }
        : { $set: { accountLocked: false }, $unset: { accountLockedAt: '', accountLockedReason: '' } });
      await edit(chatId, msgId, `${lk ? '🔒 Locked' : '🔓 Unlocked'}: <code>${target}</code>`, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── User-created tasks: review queue ────────────────────────
    if (cbIs(data, 'a_review')) {
      const cur = idCursor(cbCur(data));
      const q = { reviewStatus: 'pending_review', ...(cur ? { _id: { $gt: cur } } : {}) };
      const rows = await tasks.find(q).sort({ _id: 1 }).limit(ADM_PAGE + 1).toArray();
      const more = rows.length > ADM_PAGE, list = more ? rows.slice(0, ADM_PAGE) : rows;
      await edit(chatId, msgId, list.length ? `🕐 <b>${list.length} task(s) waiting for review</b>${more ? ' (more on next page)' : ''}` : '🕐 No tasks waiting for review.', { reply_markup: pageKb('a_review', more ? String(list[list.length - 1]._id) : null, !!cur) });
      for (const t of list) {
        await send(chatId, `📋 <b>${escH(t.title)}</b>\n🔗 ${escH(t.link)}\n🔧 ${t.verifyType === 'api' ? 'Channel/Group join (API) · ' + escH(t.channelId) : 'Mini App / link'}\n👥 ${t.maxCompletions} slots · 💰 ${t.reward} $Devine/person\n👤 Creator: <code>${t.createdBy}</code>`,
          { reply_markup: { inline_keyboard: [[{ text: '✅ Approve', callback_data: `tr_ok_${t.id}` }, { text: '❌ Reject', callback_data: `tr_no_${t.id}` }]] } });
      }
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('tr_ok_') || data.startsWith('tr_no_')) {
      const ok = data.startsWith('tr_ok_');
      const id = data.slice(6);
      const r = await tasks.findOneAndUpdate({ id, reviewStatus: 'pending_review' },
        { $set: ok ? { reviewStatus: 'approved', active: true, approvedAt: new Date() } : { reviewStatus: 'rejected', active: false, rejectedAt: new Date() } });
      const t = r?.value !== undefined ? r.value : r;
      if (!t) { await edit(chatId, msgId, 'Already reviewed.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      await edit(chatId, msgId, `${ok ? '✅ Approved' : '❌ Rejected'}: <b>${escH(t.title)}</b>`, { reply_markup: backKb });
      await send(t.createdBy, ok ? `✅ <b>Your task is live!</b>\n\n📋 ${escH(t.title)}\nUsers can now complete it in the Tasks tab.`
        : `❌ <b>Your task was not approved.</b>\n\n📋 ${escH(t.title)}\nPlease contact support for a refund or to fix it.`).catch(() => {});
      return res.status(200).json({ ok: true });
    }

    // ── Task deposits that arrived on-chain but were NOT matched to an order (no task was created) ──
    if (cbIs(data, 'a_unm')) {
      const pg = Math.max(0, Math.min(200, parseInt(cbCur(data), 10) || 0));
      const col = db.collection('unmatchedTonDeposits');
      const rows = await col.find({ resolved: { $ne: true } }).sort({ createdAt: -1 }).skip(pg * ADM_PAGE).limit(ADM_PAGE + 1).toArray();
      const more = rows.length > ADM_PAGE, list = more ? rows.slice(0, ADM_PAGE) : rows;
      const nav = [...(pg > 0 ? [{ text: '⏮ First', callback_data: 'a_unm' }] : []), ...(more ? [{ text: 'Next ▶️', callback_data: `a_unm:${pg + 1}` }] : [])];
      await edit(chatId, msgId, list.length ? `💳 <b>${list.length} unmatched task deposit(s)</b>${more ? ' (more on next page)' : ''}\nMoney arrived but no task was created. Tap <b>Find order</b> under the real one.` : '💳 No unmatched task deposits.',
        { reply_markup: { inline_keyboard: [...(nav.length ? [nav] : []), [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
      for (const d of list) {
        await send(chatId, `⚠️ <b>${(d.amountNanoTon / 1e9).toFixed(4)} TON</b> — ${escH(d.reason)}\n💬 Comment: <code>${escH(d.comment || '(none)')}</code>\n📤 From: <code>${escH(d.source)}</code>\n${d.orderUserId ? `👤 Order user: <code>${escH(d.orderUserId)}</code>\n` : ''}🧾 Tx: <code>${escH(d._id)}</code>`,
          { reply_markup: { inline_keyboard: [[{ text: '🔎 Find order', callback_data: `um_f_${String(d._id).slice(0, 16)}` }]] } });
      }
      return res.status(200).json({ ok: true });
    }
    const umDep = async (prefix) => {
      if (!/^[A-Za-z0-9+/=_-]{8,32}$/.test(prefix)) return null;
      const esc = prefix.split('+').join('[+]');   // prefix is already limited to A-Z a-z 0-9 + / = _ -
      return db.collection('unmatchedTonDeposits').findOne({ _id: { $regex: '^' + esc } });
    };
    if (data.startsWith('um_f_')) {
      const dep = await umDep(data.slice(5));
      if (!dep) { await send(chatId, 'Deposit not found (maybe already resolved).', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      const since = new Date(Date.now() - 14 * 86400000);
      const q = { createdAt: { $gte: since }, status: { $in: ['pending', 'expired'] }, amountNanoTon: { $lte: Math.round(dep.amountNanoTon / 0.97) },
        ...(dep.orderUserId ? { userId: String(dep.orderUserId) } : {}) };
      const orders = await db.collection('taskCreateOrders').find(q).sort({ createdAt: -1 }).limit(8).toArray();
      if (!orders.length) { await send(chatId, `🔎 No unpaid order found for ${(dep.amountNanoTon / 1e9).toFixed(4)} TON in the last 14 days.\nAdd the task manually with ➕ Add Task if the payment is real.`, { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      for (const o of orders) {
        await send(chatId, `🧾 <b>${escH(o.draft?.title)}</b>\n🔗 ${escH(o.draft?.url)}\n👤 User: <code>${escH(o.userId)}</code>\n📦 ${o.taskCount} slots · expected ${(o.amountNanoTon / 1e9).toFixed(4)} TON\n🕒 ${fmtBDDateTime(o.createdAt)} · ${escH(o.status)}${o.cancelledByUser ? ' (cancelled by user)' : ''}`,
          { reply_markup: { inline_keyboard: [[{ text: '✅ Credit this order', callback_data: `um_c_${o._id}_${String(dep._id).slice(0, 16)}` }]] } });
      }
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('um_c_') || data.startsWith('um_y_')) {
      const oid = data.slice(5, 29), hp = data.slice(30);
      let orderId; try { orderId = new ObjectId(oid); } catch { return res.status(200).json({ ok: true }); }
      const dep = await umDep(hp || '');
      if (!dep) { await edit(chatId, msgId, 'Deposit not found (maybe already resolved).', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
      if (data.startsWith('um_c_')) {
        await edit(chatId, msgId, `⚠️ <b>Credit this order?</b>\n\nDeposit: <b>${(dep.amountNanoTon / 1e9).toFixed(4)} TON</b>\nComment: <code>${escH(dep.comment || '(none)')}</code>\nOnly confirm if you checked the payment is real. The task goes to Pending Review.`,
          { reply_markup: { inline_keyboard: [[{ text: '✅ Yes, credit', callback_data: `um_y_${oid}_${hp}` }, { text: '✖️ No', callback_data: 'a_unm' }]] } });
        return res.status(200).json({ ok: true });
      }
      const r = await creditOrderManually(db, orderId, dep);
      await edit(chatId, msgId, r.ok ? `✅ Order credited. ${r.created ? 'The task is now in 🕐 Pending Review.' : 'Its task already existed.'}` : `❌ Not credited: <code>${escH(r.error)}</code>`, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    // ── Admin menu buttons ────────────────────────────────────
    if (data === 'a_menu') {
      await edit(chatId, msgId, '👑 <b>DeVine Spirit Admin Panel</b>\n\nSelect an option:', { reply_markup: adminKb });
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_stats') {
      const today   = new Date(); today.setHours(0,0,0,0);
      const wkAgo = new Date(Date.now() - 7 * 86400000), monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      const inR = (d) => ({ $cond: [{ $gte: ['$processedAt', d] }, 1, 0] }), usdR = (d) => ({ $cond: [{ $gte: ['$processedAt', d] }, '$usdtAmount', 0] });
      // all queries run at the same time (before: one after another = 7x the waiting)
      const [total, newToday, pendingW, taskCnt, egAgg, payAgg, lastRow] = await Promise.all([
        users.estimatedDocumentCount(),
        users.countDocuments({ createdAt: { $gte: today } }),
        withdrawals.countDocuments({ status: 'pending' }),
        tasks.countDocuments({ active: true }),
        totalEgCached(users),
        withdrawals.aggregate([{ $match: { status: 'approved' } }, { $group: { _id: null,
          all: { $sum: 1 }, allUsd: { $sum: '$usdtAmount' }, wk: { $sum: inR(wkAgo) }, wkUsd: { $sum: usdR(wkAgo) }, mo: { $sum: inR(monthStart) }, moUsd: { $sum: usdR(monthStart) } } }]).toArray(),
        withdrawals.find({ serial: { $exists: true } }).sort({ serial: -1 }).limit(1).project({ serial: 1 }).toArray(),
      ]);
      const pay = payAgg[0] || {};
      const lastNo = lastRow[0]?.serial;
      await edit(chatId, msgId,
        `📊 <b>Dashboard</b>\n\n` +
        `👥 Total Users: <b>${total}</b>\n` +
        `🆕 Today Joined: <b>${newToday}</b>\n` +
        `📋 Active Tasks: <b>${taskCnt}</b>\n` +
        `⏳ Pending Withdrawals: <b>${pendingW}</b>\n` +
        `💰 Total $Devine: <b>${egAgg[0]?.t || 0}</b>\n\n` +
        `💸 <b>Paid withdrawals</b>${lastNo ? ` (last number ${wdNo({ serial: lastNo })})` : ''}\n` +
        `📆 Last 7 days: <b>${pay.wk || 0}</b> · $${(pay.wkUsd || 0).toFixed(2)}\n` +
        `🗓 This month: <b>${pay.mo || 0}</b> · $${(pay.moUsd || 0).toFixed(2)}\n` +
        `🧾 All time: <b>${pay.all || 0}</b> · $${(pay.allUsd || 0).toFixed(2)}`,
        { reply_markup: backKb }
      );
      return res.status(200).json({ ok: true });
    }

    if (cbIs(data, 'a_pending')) {
      const cur = idCursor(cbCur(data));
      const q = { status: 'pending', ...(cur ? { _id: { $gt: cur } } : {}) };
      const rows = await withdrawals.find(q).sort({ _id: 1 }).limit(ADM_PAGE + 1).toArray();
      const more = rows.length > ADM_PAGE, list = more ? rows.slice(0, ADM_PAGE) : rows;
      if (!list.length) {
        await edit(chatId, msgId, '✅ No pending withdrawals.', { reply_markup: pageKb('a_pending', null, !!cur) });
        return res.status(200).json({ ok: true });
      }
      await edit(chatId, msgId, `💸 <b>${list.length} pending withdrawal(s)</b>${more ? ' (more on next page)' : ''} — sending details below:`, { reply_markup: pageKb('a_pending', more ? String(list[list.length - 1]._id) : null, !!cur) });
      const infoMap = await loadWdInfo(db, list.map((w) => w.telegramId)); // joined date + total paid, for the whole page in 2 queries
      for (const w of list) {
        await send(chatId,
          `💸 <b>Withdrawal Request ${wdNo(w)}</b>${w.burstFlag ? '  🌊🚩 <b>BURST</b>' : ''}\n\n` +
          `👤 <code>${w.telegramId}</code> (@${w.username || '?'})\n` +
          renderWdInfo(infoMap.get(String(w.telegramId))) +
          `💰 ${w.egAmount} $Devine → <b>${w.usdtAmount} USDT</b>\n` +
          `📤 Method: <b>${w.method}</b>\n` +
          `📍 Address: <code>${w.address}</code>\n` +
          `🕒 Requested (BD time): <b>${fmtBDFull(w.createdAt)}</b>`,
          { reply_markup: wdKb(w) }
        );
      }
      return res.status(200).json({ ok: true });
    }


    if (data === 'a_user') {
      state[fromId] = { step: 'user_lookup' };
      await edit(chatId, msgId, '👤 Send the <b>Telegram numeric ID</b> (or name / @username) of the user:', { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }

    if (cbIs(data, 'a_toprefer')) {
      const pg = Math.max(0, Math.min(500, parseInt(cbCur(data), 10) || 0));
      const rows = await users.find().sort({ totalReferred: -1, _id: 1 }).skip(pg * 10).limit(11).toArray();
      const more = rows.length > 10, top = more ? rows.slice(0, 10) : rows;
      let out = `🏆 <b>All-time Top Referrers</b> — page ${pg + 1}\n\n`;
      top.forEach((u, i) => { out += `${pg * 10 + i + 1}. @${u.username || u.firstName} — <b>${u.totalReferred || 0}</b> refs\n`; });
      const row = [];
      if (pg > 0) row.push({ text: '◀️ Prev', callback_data: `a_toprefer:${pg - 1}` });
      if (more) row.push({ text: 'Next ▶️', callback_data: `a_toprefer:${pg + 1}` });
      await edit(chatId, msgId, top.length ? out : 'No data yet.', { reply_markup: { inline_keyboard: [...(row.length ? [row] : []), [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_weekly') {
      const weekAgo = new Date(Date.now() - 7*24*60*60*1000);
      const pipeline = [
        { $match: { createdAt: { $gte: weekAgo }, referredBy: { $ne: null } } },
        { $group: { _id: '$referredBy', count: { $sum: 1 } } },
        { $sort: { count: -1 } }, { $limit: 20 },
      ];
      const weekly = await users.aggregate(pipeline).toArray();
      let out = '📅 <b>Weekly Top 20 Referrers</b>\n\n';
      // FIX: was one findOne PER referrer (20 database round trips, one after another). Now ONE query for all of them.
      const wu = weekly.length ? await users.find({ telegramId: { $in: weekly.map((w) => w._id) } }, { projection: { telegramId: 1, username: 1, firstName: 1 } }).toArray() : [];
      const wById = new Map(wu.map((x) => [String(x.telegramId), x]));
      for (let i = 0; i < weekly.length; i++) {
        const u = wById.get(String(weekly[i]._id));
        out += `${i+1}. @${u?.username || u?.firstName || weekly[i]._id} — <b>${weekly[i].count}</b> refs\n`;
      }
      await edit(chatId, msgId, out || 'No data this week.', { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_addtask') {
      state[fromId] = { step: 'task_title' };
      await edit(chatId, msgId,
        `📋 <b>Add Task — Step 1/7</b>\n\nEnter the <b>task title</b> (max 80 characters):`,
        { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } }
      );
      return res.status(200).json({ ok: true });
    }

    // Step 2 — category
    if (data.startsWith('tcat_')) {
      const st = state[fromId];
      if (!st || st.step !== 'task_category') return res.status(200).json({ ok: true });
      st.category = data.slice(5);
      st.step = 'task_verify';
      await edit(chatId, msgId,
        `📋 <b>Step 3/7</b>\n\nTitle: ✅ <b>${escH(st.title)}</b>\nCategory: ✅ <b>${CAT_LABEL[st.category]}</b>\n\nHow is this task verified?\n\n` +
        `🔗 <b>Mini App / Link</b>: users open a link and wait (cannot be proven)\n📢 <b>Channel/Group Join (API)</b>: Telegram proves the join. ${TASK_BOT} must be <b>admin</b> there.`,
        { reply_markup: { inline_keyboard: [
          [{ text: '🔗 Mini App / Link', callback_data: 'tver_link' }],
          [{ text: '📢 Channel/Group Join (API)', callback_data: 'tver_api' }],
          [{ text: '◀️ Cancel', callback_data: 'a_menu' }] ] } });
      return res.status(200).json({ ok: true });
    }
    // Step 3 — verify type
    if (data === 'tver_link' || data === 'tver_api') {
      const st = state[fromId];
      if (!st || st.step !== 'task_verify') return res.status(200).json({ ok: true });
      st.verifyType = data === 'tver_api' ? 'api' : 'link';
      st.step = st.verifyType === 'api' ? 'task_channel' : 'task_link';
      await edit(chatId, msgId, st.verifyType === 'api'
        ? `📋 <b>Step 4/7</b>\n\nSend the channel/group <b>@username</b> (or its t.me link).\n\n⚠️ First add ${TASK_BOT} as <b>admin</b> there, or the join cannot be checked.`
        : `📋 <b>Step 4/7</b>\n\nSend the task <b>link</b> (https://...):`,
        { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    // Step 5 — logo skipped
    if (data === 'tlogo_skip') {
      const st = state[fromId];
      if (!st || st.step !== 'task_logo') return res.status(200).json({ ok: true });
      st.step = 'task_reward';
      await edit(chatId, msgId, `📋 <b>Step 6/7</b>\n\nEnter the <b>$Devine reward</b> per user (${rateText(await getCoinsPerUsd(db))}):`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    // Step 8 — confirm
    if (data === 'tconfirm_yes') {
      const st = state[fromId];
      if (!st || st.step !== 'task_confirm') return res.status(200).json({ ok: true });
      delete state[fromId];
      const taskId = 'task_' + Date.now();
      await tasks.insertOne({
        id: taskId, title: st.title, link: st.link, reward: st.reward, maxCompletions: st.maxCompletions,
        category: st.category, verifyType: st.verifyType, channelId: st.channelId || null,
        ...(st.logoFileId ? { logoFileId: st.logoFileId } : {}), ...(st.logoUrl ? { logoUrl: st.logoUrl } : {}),
        type: st.verifyType, active: true, createdAt: new Date(), completedCount: 0,
      });
      await edit(chatId, msgId, `✅ <b>Task created!</b>\n\n📋 ${escH(st.title)}\n${CAT_LABEL[st.category]} · ${st.verifyType === 'api' ? '📢 API join' : '🔗 Link'}\n💰 ${st.reward} $Devine · 👥 ${st.maxCompletions || 'Unlimited'}`, { reply_markup: adminKb });
      return res.status(200).json({ ok: true });
    }
    // Set / remove a logo on an existing task
    if (data.startsWith('task_logo_')) {
      state[fromId] = { step: 'task_setlogo', taskId: data.slice(10) };
      await send(chatId, `🖼 <b>Task logo</b>\n\nSend a <b>photo</b> (square works best) or an <b>image link</b> (https://...).`,
        { reply_markup: { inline_keyboard: [[{ text: '🗑 Remove logo', callback_data: `tlogo_rm_${data.slice(10)}` }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    if (data.startsWith('tlogo_rm_')) {
      delete state[fromId];
      await tasks.updateOne({ id: data.slice(9) }, { $unset: { logoFileId: '', logoUrl: '' } });
      await edit(chatId, msgId, '🗑 Logo removed.', { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    if (cbIs(data, 'a_tasklist')) {
      const cur = idCursor(cbCur(data));
      const q = { active: true, ...(cur ? { _id: { $lt: cur } } : {}) };
      const rows = await tasks.find(q).sort({ _id: -1 }).limit(ADM_PAGE + 1).toArray();
      const more = rows.length > ADM_PAGE, list = more ? rows.slice(0, ADM_PAGE) : rows;
      if (!list.length) {
        await edit(chatId, msgId, '📋 No active tasks.', { reply_markup: pageKb('a_tasklist', null, !!cur) });
        return res.status(200).json({ ok: true });
      }
      await edit(chatId, msgId, `📝 <b>${list.length} active task(s)</b>${more ? ' (more on next page)' : ''} — details below:`, { reply_markup: pageKb('a_tasklist', more ? String(list[list.length - 1]._id) : null, !!cur) });
      for (const t of list) {
        await send(chatId,
          `📋 <b>${escH(t.title)}</b>\n` +
          `${CAT_LABEL[t.category || 'partner']} · ${t.verifyType === 'api' ? '📢 API join ' + escH(t.channelId) : '🔗 Link'}\n` +
          `💰 Reward: <b>${t.reward} $Devine</b>\n` +
          `👥 Completed: <b>${t.completedCount || 0}</b>${t.maxCompletions ? ` / ${t.maxCompletions}` : ' / Unlimited'}\n` +
          `🖼 Logo: <b>${t.logoFileId || t.logoUrl ? 'yes' : 'none'}</b>\n` +
          `🔗 ${escH(t.link || 'No link')}`,
          { reply_markup: { inline_keyboard: [[{ text: '🖼 Set logo', callback_data: `task_logo_${t.id}` }, { text: '🗑 Remove Task', callback_data: `task_del_${t.id}` }]] } }
        );
      }
      return res.status(200).json({ ok: true });
    }

    // ── Remove task ────────────────────────────────────────────
    if (data.startsWith('task_del_')) {
      const taskId = data.replace('task_del_', '');
      await tasks.updateOne({ id: taskId }, { $set: { active: false } });
      await edit(chatId, msgId, `🗑 Task removed: <code>${taskId}</code>`, { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_addpromo') {
      state[fromId] = { step: 'promo_count' };
      await edit(chatId, msgId,
        '🎟 <b>Create Promo Codes</b>\n\nHow many codes to generate?\n(e.g. 5 = 5 unique codes)',
        { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } }
      );
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_broadcast') {
      state[fromId] = { step: 'broadcast_msg' };
      await edit(chatId, msgId, '📢 Type your <b>broadcast message</b>:', { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }

    if (data === 'bc_addlink') {
      const s = state[fromId];
      if (!s || s.step !== 'broadcast_link_choice') return res.status(200).json({ ok: true });
      s.step = 'broadcast_link_url';
      await edit(chatId, msgId, '🔗 Link-er URL den (http:// othoba https:// diye shuru):');
      return res.status(200).json({ ok: true });
    }

    if (data === 'bc_skip') {
      const s = state[fromId];
      if (!s || s.step !== 'broadcast_link_choice') return res.status(200).json({ ok: true });
      const msgText = s.text;
      delete state[fromId];
      await runBroadcast(chatId, users, msgText, null);
      return res.status(200).json({ ok: true });
    }

    // 💱 Coin Price: how many $Devine = $1 (stored in MongoDB, lib/coinRate.js). New withdrawals + the "≈ $" texts in the app use it at once.
    if (data === 'a_rate') {
      const cur = await getCoinsPerUsd(db);
      state[fromId] = { step: 'rate_set' };
      await edit(chatId, msgId,
        `💱 <b>Coin Price</b>\n\nNow: <b>${rateText(cur)}</b>\n(1,000 $Devine = $${(1000 / cur).toFixed(4)})\n\n` +
        `Send the NEW number of $Devine that equal <b>$1</b>.\n• Bigger number = coin is worth LESS\n• Smaller number = coin is worth MORE\n` +
        `Example: <code>10000</code>\nAllowed: ${MIN_COINS_PER_USD.toLocaleString('en')} – ${MAX_COINS_PER_USD.toLocaleString('en')}`,
        { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    if (data === 'a_rate_yes') {
      const st = state[fromId];
      if (!st || st.step !== 'rate_confirm') return res.status(200).json({ ok: true });
      const v = st.value; delete state[fromId];
      const r = await setCoinsPerUsd(db, v, fromId);
      await edit(chatId, msgId, r.ok
        ? `✅ <b>Coin price saved</b>\n\n${rateText(r.old)}  →  <b>${rateText(r.value)}</b>\n\nNew withdrawals use it now. Withdrawal requests that already exist keep their old USDT amount. The app shows the new price within a minute.`
        : '❌ Could not save. Try again.', { reply_markup: backKb });
      return res.status(200).json({ ok: true });
    }

    if (data === 'a_sendeg') {
      state[fromId] = { step: 'sendeg_id' };
      await edit(chatId, msgId, '💰 Enter <b>Telegram ID</b> to send $Devine to:', { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }


    return res.status(200).json({ ok: true });
  }

  // ══════════════════════════════════════════════════════════════
  // TEXT MESSAGES
  // ══════════════════════════════════════════════════════════════
  const msg = update.message;
  // The admin can send a PHOTO as the task logo (steps: new task → logo, or "Set logo" on a task)
  if (msg?.photo && msg.from && String(msg.from.id) === String(ADMIN_ID)) {
    const ps = state[String(msg.from.id)];
    if (ps && (ps.step === 'task_logo' || ps.step === 'task_setlogo')) {
      const pick = msg.photo[1] || msg.photo[0]; // the ~320px size: small and sharp enough for a logo
      if (ps.step === 'task_logo') {
        ps.logoFileId = pick.file_id; ps.step = 'task_reward';
        await send(msg.chat.id, `🖼 Logo saved ✅

📋 <b>Step 6/7</b>

Enter the <b>$Devine reward</b> per user (${rateText(await getCoinsPerUsd(db))}):`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
      } else {
        await tasks.updateOne({ id: ps.taskId }, { $set: { logoFileId: pick.file_id }, $unset: { logoUrl: '' } });
        delete state[String(msg.from.id)];
        await send(msg.chat.id, '🖼 Logo updated ✅', { reply_markup: adminKb });
      }
      return res.status(200).json({ ok: true });
    }
  }
  if (!msg?.text) return res.status(200).json({ ok: true });

  const fromId = String(msg.from.id);
  const chatId = msg.chat.id;
  const text   = msg.text.trim();

  // ── /start ─────────────────────────────────────────────────
  if (text.startsWith('/start')) {
    await users.updateOne({ telegramId: fromId }, { $unset: { botBlocked: '' } }).catch(() => {});
    if (fromId === String(ADMIN_ID)) {
      await send(chatId, `👑 <b>DeVine Spirit Admin Panel</b>\n\nWelcome back, Admin!`, { reply_markup: adminKb });
      return res.status(200).json({ ok: true });
    }

    const user = await users.findOne({ telegramId: fromId });
    const ref  = user?.referCode || '';
    // FIX: a link like t.me/bot?start=CODE put CODE after /start, but the Open button used the plain APP_URL, so the code was thrown away
    // and the inviter / ad source got nothing. Now the code is passed to the Mini App as ?ref=CODE (the app reads it, see getRefCode()).
    const startPayload = (text.split(/\s+/)[1] || '').replace(/^ref[_-]?/i, '');
    const openUrl = /^[A-Za-z0-9]{4,32}$/.test(startPayload) ? `${APP_URL}?ref=${startPayload}` : APP_URL;
    const first = escH(msg?.from?.first_name || 'friend');
    const welcome =
      `🌅 <b>Welcome, ${first}!</b>\n` +
      `━━━━━━━━━━━━━━\n` +
      `✨ <b>DeVine Spirit</b>\n` +
      `<i>Awaken your spirit. Earn real USDT.</i>\n\n` +
      `📅 Collect your daily login bonus\n` +
      `✅ Finish simple tasks for $Devine\n` +
      `💸 Withdraw real USDT (${rateText(await getCoinsPerUsd(db))})\n` +
      `👥 Invite friends: earn up to <b>250 $Devine</b> per friend, <b>15%</b> of their withdrawals, plus <b>5%</b> from your friends' friends\n\n` +
      `👇 <b>Tap below and awaken your spirit!</b>`;
    const kb = { inline_keyboard: [
      [{ text: '🚀 Open DeVine Spirit', web_app: { url: openUrl } }],
      [{ text: '💸 Payment Proofs', url: await getChannelUrl(db) }],
      [{ text: '👥 Share & Earn', url: `https://t.me/share/url?url=${encodeURIComponent(MINI_APP_URL+'?startapp='+ref)}&text=${encodeURIComponent('✨ Join DeVine Spirit! Finish tasks, earn $Devine and withdraw real USDT!')}` }],
    ]};
    // confetti message effect (private chats); if Telegram refuses it, send the same message without the effect
    let sent = await send(chatId, welcome, { reply_markup: kb, message_effect_id: '5046509860389126442', disable_web_page_preview: true });
    if (!sent?.ok) await send(chatId, welcome, { reply_markup: kb, disable_web_page_preview: true });
    return res.status(200).json({ ok: true });
  }

  // ── Admin multi-step flows ──────────────────────────────────
  if (fromId !== String(ADMIN_ID)) return res.status(200).json({ ok: true });

  const s = state[fromId];
  if (!s) {
    await send(chatId, '👑 <b>DeVine Spirit Admin Panel</b>', { reply_markup: adminKb });
    return res.status(200).json({ ok: true });
  }

  // 💸 Payout Management typed steps (search, channel URL, tx hash, amount)
  if (PAYOUT_TEXT_STEPS.includes(s.step)) {
    if (await handlePayoutText(s, text, { db, chatId, fromId, send, edit, state, ObjectId })) return res.status(200).json({ ok: true });
  }

  // User lookup
  if (s.step === 'user_lookup') {
    delete state[fromId];
    const q = String(text || '').trim().replace(/^@/, '');
    if (!/^\d+$/.test(q)) {                // not a number -> search by name / @username
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matches = q ? await users.find({ $or: [{ firstName: re }, { username: re }] }).limit(15).toArray() : [];
      if (!matches.length) { await send(chatId, `❌ No user found matching "${escH(q)}".`, { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }
      let out = `🔍 <b>Search results</b> (${matches.length})\n\nTap a user to see full details & moderation options:\n\n`;
      matches.forEach((x, i) => { out += `<b>${i + 1}.</b> ${escH(x.firstName || 'User')} (@${escH(x.username || 'n/a')})\n   ID: <code>${x.telegramId}</code> | 💰 ${(x.egBalance || 0).toLocaleString()} $Devine | 👥 ${x.totalReferred || 0} refs${x.isBanned ? ' 🔒' : ''}\n`; });
      await send(chatId, out, { reply_markup: { inline_keyboard: [...matches.map((x) => [{ text: `👤 ${x.firstName || 'User'} (@${x.username || 'n/a'})`, callback_data: `lookup_${x.telegramId}` }]), [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
      return res.status(200).json({ ok: true });
    }
    const panel = await userPanel(db, q);
    await send(chatId, panel.text, { reply_markup: panel.kb });
    return res.status(200).json({ ok: true });
  }

  // Send $Devine
  if (s.step === 'rate_set') {
    const v = Number(String(text).replace(/[,\s_]/g, ''));
    if (!Number.isInteger(v) || v < MIN_COINS_PER_USD || v > MAX_COINS_PER_USD) {
      await send(chatId, `❌ Send a whole number between ${MIN_COINS_PER_USD.toLocaleString('en')} and ${MAX_COINS_PER_USD.toLocaleString('en')}, like <code>10000</code>.`);
      return res.status(200).json({ ok: true });
    }
    const cur = await getCoinsPerUsd(db);
    if (v === cur) { delete state[fromId]; await send(chatId, `ℹ️ The price is already <b>${rateText(cur)}</b>. Nothing changed.`, { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }
    s.step = 'rate_confirm'; s.value = v;
    await send(chatId,
      `💱 <b>Change coin price?</b>\n\n${rateText(cur)}  →  <b>${rateText(v)}</b>\n\n` +
      `${v < cur ? '⚠️ Coins become worth MORE: every user balance and every NEW withdrawal is worth more USDT.' : 'Coins become worth LESS: every user balance and every NEW withdrawal is worth less USDT.'}\n` +
      `Example: 100,000 $Devine = $${(100000 / v).toFixed(2)}`,
      { reply_markup: { inline_keyboard: [[{ text: '✅ Yes, change it', callback_data: 'a_rate_yes' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'sendeg_id') {
    s.targetId = text; s.step = 'sendeg_amount';
    await send(chatId, `💰 How many <b>$Devine</b> to send to <code>${text}</code>?`);
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'sendeg_amount') {
    const amt = parseInt(text);
    if (!amt || isNaN(amt)) { await send(chatId, '❌ Invalid number'); return res.status(200).json({ ok: true }); }
    const u = await users.findOne({ telegramId: s.targetId });
    delete state[fromId];
    if (!u) { await send(chatId, '❌ User not found.', { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }
    await users.updateOne({ telegramId: s.targetId }, { $inc: { egBalance: amt, ...(amt > 0 ? cyInc('adminGift', amt) : {}) }, ...(amt > 0 ? { $min: cyMin() } : {}) });
    await send(chatId, `✅ Sent <b>${amt} $Devine</b> to <code>${s.targetId}</code>`, { reply_markup: adminKb });
    await send(s.targetId, `🎁 You received <b>${amt} $Devine</b> from admin!`);
    return res.status(200).json({ ok: true });
  }

  // Broadcast — step 1: capture message text, then ask about a link button
  if (s.step === 'broadcast_msg') {
    s.text = text;
    s.step = 'broadcast_link_choice';
    await send(chatId,
      `📢 <b>Message preview:</b>\n\n${text}\n\n` +
      `Ekta link button add korte chan?`,
      { reply_markup: { inline_keyboard: [
        [{ text: '🔗 Add Link Button', callback_data: 'bc_addlink' }],
        [{ text: '⏭ Skip — Send Now', callback_data: 'bc_skip' }],
      ]}}
    );
    return res.status(200).json({ ok: true });
  }

  // Broadcast — step 2a: waiting for the URL
  if (s.step === 'broadcast_link_url') {
    if (!/^https?:\/\//i.test(text)) {
      await send(chatId, '❌ Link ta http:// othoba https:// diye shuru hote hobe. Abar den:');
      return res.status(200).json({ ok: true });
    }
    s.linkUrl = text;
    s.step = 'broadcast_link_text';
    await send(chatId, `🔗 Button-er upor ki lekha thakbe? (e.g. "Open App")`);
    return res.status(200).json({ ok: true });
  }

  // Broadcast — step 2b: waiting for the button label, then send
  if (s.step === 'broadcast_link_text') {
    const btnText = text;
    const linkUrl = s.linkUrl;
    const msgText = s.text;
    delete state[fromId];
    await runBroadcast(chatId, users, msgText, { inline_keyboard: [[{ text: btnText, url: linkUrl }]] });
    return res.status(200).json({ ok: true });
  }

  // Promo — auto generate
  if (s.step === 'promo_count') {
    const count = parseInt(text);
    if (!count || isNaN(count) || count < 1 || count > 50) { await send(chatId, '❌ Enter a number between 1 and 50:'); return res.status(200).json({ ok: true }); }
    s.count = count; s.step = 'promo_reward';
    await send(chatId, `🎟 Generating <b>${count}</b> codes\n\nEnter <b>$Devine reward</b> per code:`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'promo_reward') {
    s.reward = parseInt(text);
    if (!s.reward || isNaN(s.reward)) { await send(chatId, `❌ Invalid. Enter $Devine reward:`); return res.status(200).json({ ok: true }); }
    s.step = 'promo_maxuses';
    await send(chatId, `Reward: <b>${s.reward} $Devine</b>\n\nMax uses per code? (0 = unlimited):`);
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'promo_maxuses') {
    const maxUses = parseInt(text) || 9999;
    delete state[fromId];
    const expireAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24hr
    const generated = [];
    for (let i = 0; i < s.count; i++) {
      const code = String(Math.floor(100000 + Math.random() * 900000)); // 6-digit
      await promos.insertOne({ code, reward: s.reward, currency: 'mm', maxUses, usedCount: 0, expiresAt: expireAt, createdAt: new Date() });
      generated.push(code);
    }
    const codeList = generated.map((c, i) => `${i+1}. <code>${c}</code>`).join('\n');
    await send(chatId,
      `✅ <b>${s.count} Promo Code(s) Created!</b>\n\n` +
      `💰 Reward: <b>${s.reward} $Devine</b> each\n` +
      `👥 Max uses: <b>${maxUses}</b>\n` +
      `⏰ Expires: <b>24 hours</b>\n\n` +
      `📋 <b>Codes:</b>\n${codeList}`,
      { reply_markup: adminKb }
    );
    // 📢 send the new code(s) to ALL users automatically (runs in the background; you get a summary when done)
    const promoText = `🎁 <b>New Promo Code${generated.length > 1 ? 's' : ''}!</b>\n\n` +
      `${generated.map(c => `<code>${c}</code>`).join('\n')}\n\n` +
      `💰 <b>${s.reward} $Devine</b> each · ⏰ valid 24 hours${maxUses < 9999 ? ` · first ${maxUses} users only` : ''}\n\n` +
      `Open the app → <b>Home</b> → <b>Promo Code</b> and enter ${generated.length > 1 ? 'a code' : 'the code'}.`;
    // 📢 post the same code(s) in the redeem group first (one request, fast), then tell the admin whether it worked
    try {
      // web_app buttons only work in private chats, so the group gets a normal link button to the mini app
      const gr = await send(PROMO_GROUP, promoText, { reply_markup: { inline_keyboard: [[{ text: '🎁 Open DeVine Spirit', url: MINI_APP_URL }]] } });
      if (gr?.ok) await send(chatId, `✅ Also posted in the group ${escH(PROMO_GROUP)}`);
      else await send(chatId, `⚠️ Could not post in the group ${escH(PROMO_GROUP)}: <code>${escH(gr?.description || 'unknown error')}</code>\nMake sure the bot is an admin there and can post messages.`);
    } catch (e) {
      console.error('promo group post failed:', e);
      await send(chatId, `⚠️ Could not post in the group ${escH(PROMO_GROUP)}: <code>${escH(e?.message || 'error')}</code>`).catch(() => {});
    }
    runBroadcast(chatId, users, promoText, { inline_keyboard: [[{ text: '🎁 Open DeVine Spirit', web_app: { url: APP_URL } }]] }, { raw: true }).catch(e => console.error('promo broadcast failed:', e));
    return res.status(200).json({ ok: true });
  }

  // Task creation: title → category → verify → link/channel → logo → reward → quantity → confirm
  const cancelKb = { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] };
  if (s.step === 'task_title') {
    s.title = text.slice(0, 80); s.step = 'task_category';
    await send(chatId, `📋 <b>Step 2/7</b>\n\nTitle: ✅ <b>${escH(s.title)}</b>\n\nPick the <b>category</b>:\n⭐ Exclusive: special / premium tasks\n📅 Daily: users can do it again every day\n🤝 Partner: partner projects`,
      { reply_markup: { inline_keyboard: [[{ text: '⭐ Exclusive', callback_data: 'tcat_exclusive' }, { text: '📅 Daily', callback_data: 'tcat_daily' }], [{ text: '🤝 Partner', callback_data: 'tcat_partner' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
    return res.status(200).json({ ok: true });
  }
  const logoPrompt = () => send(chatId, `🖼 <b>Step 5/7 — Logo</b>\n\nSend a <b>photo</b> or an <b>image link</b> (https://...) to show as the task logo, or skip.`,
    { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip logo', callback_data: 'tlogo_skip' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
  if (s.step === 'task_link') {
    if (!/^https?:\/\/\S+$/i.test(text)) { await send(chatId, '❌ Send a valid link starting with https://', { reply_markup: cancelKb }); return res.status(200).json({ ok: true }); }
    s.link = text; s.channelId = null; s.step = 'task_logo';
    await logoPrompt();
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'task_channel') {
    let name = text.trim().replace(/^@/, '');
    const m = name.match(/t\.me\/([a-zA-Z0-9_]+)/); if (m) name = m[1];
    if (!/^[a-zA-Z0-9_]{4,}$/.test(name)) { await send(chatId, '❌ Send the @username of the channel/group (example: @mychannel).', { reply_markup: cancelKb }); return res.status(200).json({ ok: true }); }
    const chk = await checkBotAdmin('@' + name);
    if (!chk.ok) {
      await send(chatId, `❌ <b>${TASK_BOT} is not an admin in @${escH(name)}</b> (or the name is wrong).\n\nAdd the bot as admin there, then send the @username again.`, { reply_markup: cancelKb });
      return res.status(200).json({ ok: true });
    }
    s.channelId = '@' + name; s.link = `https://t.me/${name}`; s.step = 'task_logo';
    await send(chatId, `✅ Bot is admin in <b>${escH(chk.title || '@' + name)}</b>`);
    await logoPrompt();
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'task_logo') {
    if (!/^https:\/\/\S+$/i.test(text)) { await send(chatId, '❌ Send a photo, an https image link, or press Skip.', { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip logo', callback_data: 'tlogo_skip' }]] } }); return res.status(200).json({ ok: true }); }
    s.logoUrl = text; s.step = 'task_reward';
    await send(chatId, `🖼 Logo saved ✅\n\n📋 <b>Step 6/7</b>\n\nEnter the <b>$Devine reward</b> per user (${rateText(await getCoinsPerUsd(db))}):`, { reply_markup: cancelKb });
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'task_setlogo') {
    if (!/^https:\/\/\S+$/i.test(text)) { await send(chatId, '❌ Send a photo or an https image link.', { reply_markup: cancelKb }); return res.status(200).json({ ok: true }); }
    await tasks.updateOne({ id: s.taskId }, { $set: { logoUrl: text }, $unset: { logoFileId: '' } });
    delete state[fromId];
    await send(chatId, '🖼 Logo updated ✅', { reply_markup: adminKb });
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'task_reward') {
    s.reward = parseInt(text);
    if (!s.reward || isNaN(s.reward) || s.reward < 1) { await send(chatId, '❌ Invalid reward. Enter a number:'); return res.status(200).json({ ok: true }); }
    s.step = 'task_quantity';
    await send(chatId, `📋 <b>Step 7/7</b>\n\nHow many users can complete this task?\n(Enter a number, or <code>0</code> for unlimited):`, { reply_markup: cancelKb });
    return res.status(200).json({ ok: true });
  }
  if (s.step === 'task_quantity') {
    s.maxCompletions = Math.max(0, parseInt(text) || 0);
    s.step = 'task_confirm';
    const preview =
      `📋 <b>Task Preview</b>\n\n` +
      `Title: <b>${escH(s.title)}</b>\n` +
      `Category: <b>${CAT_LABEL[s.category]}</b>\n` +
      `Verify: <b>${s.verifyType === 'api' ? '📢 Channel/Group join (API) ' + escH(s.channelId) : '🔗 Link'}</b>\n` +
      `Link: ${escH(s.link)}\n` +
      `Logo: <b>${s.logoFileId || s.logoUrl ? 'yes' : 'none'}</b>\n` +
      `Reward: <b>${s.reward} $Devine</b>\n` +
      `Max: <b>${s.maxCompletions || 'Unlimited'}</b>`;
    await send(chatId, preview, { reply_markup: { inline_keyboard: [[{ text: '✅ Confirm & publish', callback_data: 'tconfirm_yes' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
    return res.status(200).json({ ok: true });
  }

  // Default — show menu
  await send(chatId, '👑 <b>DeVine Spirit Admin Panel</b>', { reply_markup: adminKb });
  res.status(200).json({ ok: true });
}
