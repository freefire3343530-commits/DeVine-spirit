// 📺 DAILY ADS (Tasks tab) — LIVE. Mounted in server.js.
//   daily_adsgram_task : Adsgram Task block  task-60920   15 / day   (pinned on top of Tasks)
//   daily_gigapub      : GigaPub rewarded ad (id 9406)    10 / day   30 $Devine
//   daily_adsgram      : ONE sequence of 10 ads per day, strictly in order, ALL on REWARDED block 60919 (S2S proof, timer, bot checks).
//                        Rewards by ad number: 100, 90, 85, 75, 70, 60, 50, 50, 25, 25  (= 580 $Devine). Edit `rewards` below.
//                        Progress = adTasks.<day>.daily_adsgram (saved in the DB); every paid ad is also written to the `adsgramRewardLog` collection.
// FILE PATH: api/ads.js
// (GitHub repo te ei path e file ta rakhbe: api/ads.js)

import { cyInc, cyMin } from '../lib/cycleStats.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { bdTodayKey } from '../lib/dateUtils.js';
import crypto from 'crypto';
import { refCheck } from '../lib/refReward.js';
import { detectBotPattern, lockForBotPattern, AD_CLAIM_HISTORY_KEEP } from '../lib/botGuard.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';
import { humanNeeded } from '../lib/humanCheck.js';

// Anti-cheat (ported from NEWTUBE): the app must call action:'start' when an ad is tapped; the server signs
// the start time. A claim is only paid if the signed token is genuine, one-time, fresh, and the ad was on screen long enough.
const MIN_WATCH_SECONDS = 5;      // min ad on-screen time (short video ads exist, so a real ad is never rejected)
const VIEW_TOLERANCE_SECONDS = 1.5;
const COOLDOWN_SECONDS = 5;       // min gap between two claims (same gap as the Spirit claim in api/farm.js)
const TOKEN_MAX_AGE_SECONDS = 300;
const signStart = (tgId, network, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('adtoken:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:${network}:${t}`).digest('hex');

// Play → Ad Tasks. Each network has its own daily watch limit and $Devine
// reward per ad (100,000 $Devine = $1). Counters reset every day at Bangladesh midnight (bdTodayKey).
const ADSGRAM_SEQ = [100, 90, 85, 75, 70, 60, 50, 50, 25, 25];   // exactly 10 ads, paid strictly in this order
const seqSum = (n) => ADSGRAM_SEQ.slice(0, n).reduce((a, b) => a + b, 0);
const AD_NETWORKS = {
  // ===== Tasks → Daily ads (EDIT HERE: limit = times per day, reward = $Devine per ad) =====
  // Adsgram Task block (task-60920): user completes an Adsgram task, no video view time needed.
  daily_adsgram_task: { label: 'Adsgram Task', limit: 15, reward: 40, minWatch: 3, noView: true, tokenMaxAge: 1800, s2s: true, pool: 'daily_adsgram_task' },
  // GigaPub rewarded ad (script id 9406)
  // noTimeCheck: GigaPub has NO minimum watch-time rule (no "watch X seconds or no reward"). The ad's own completion is enough.
  daily_gigapub:      { label: 'GigaPub Ad',   limit: 10, reward: 30, noTimeCheck: true },
  // Adsgram rewarded video (block id 60919). Same block as the Spirit reward claim, so its credits come from the shared 'care' pool (api/adcredit.js).
  // All 10 daily ads use the rewarded block 60919 (S2S-checked).
  // rewards[i] = $Devine paid for ad number i+1. The server alone decides the amount from the saved progress (the app never sends one).
  daily_adsgram:      { label: 'Adsgram Ad',   limit: 10, reward: 100, rewards: ADSGRAM_SEQ, s2s: true, pool: 'care', s2sRequired: true },
  // =====================================================================================
};


// ===== ADSGRAM S2S (server-to-server reward confirmation) — OPT-IN, OFF = nothing changes =====
// Adsgram calls a "Reward URL" itself when a user FINISHES an ad. We store one "credit"; the app is only paid when a fresh credit exists.
//   Block 60919 (rewarded video; also used by the Spirit claim)  -> Reward URL: https://<server>/api/adcredit?userid=[userId]&secret=<ADSGRAM_S2S_SECRET>
//                                                                   switch on with  CARE_AD_S2S=1  (pool 'care', shared with api/farm.js)
//   Task block task-60920                                         -> Reward URL: https://<server>/api/ads?s2s=1&network=daily_adsgram_task&userid=[userId]&secret=<ADSGRAM_S2S_SECRET>
//                                                                   switch on with  TASK_AD_S2S=1
// Env (Render):  ADSGRAM_S2S_SECRET = long random text (also written inside the Reward URLs in the Adsgram dashboard)
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const s2sEnforced = (network, cfg) => {
  if (cfg.s2sRequired) return true;   // FAIL-CLOSED: no Adsgram server confirmation = no reward, whatever the env flags say
  if (!cfg.s2s || !process.env.ADSGRAM_S2S_SECRET) return false;
  return cfg.pool === 'care' ? process.env.CARE_AD_S2S === '1' : process.env.TASK_AD_S2S === '1';
};
// Can this network's reward be verified at all right now? (secret configured)  required + not configured => reward stays LOCKED
const s2sReady = (cfg) => !cfg.s2sRequired || !!process.env.ADSGRAM_S2S_SECRET;
let s2sIndexDone = false;
let rewardLogIndexDone = false;
async function handleS2S(req, res) {
  const secret = process.env.ADSGRAM_S2S_SECRET;
  if (!secret) return res.status(503).json({ error: 's2s_not_configured' });
  if (!safeEq(req.query.secret || '', secret)) return res.status(403).json({ error: 'forbidden' });
  const network = String(req.query.network || '');
  const cfg = AD_NETWORKS[network];
  if (!cfg || !cfg.s2s || cfg.pool !== network) return res.status(400).json({ error: 'invalid_network' }); // block 60919 reports to /api/adcredit instead
  const userid = String(req.query.userid || '');
  if (!/^\d{3,15}$/.test(userid)) return res.status(400).json({ error: 'invalid_userid' });
  const db = await getDb();
  const col = db.collection('adsgramS2S');
  if (!s2sIndexDone) { s2sIndexDone = true; col.createIndex({ at: 1 }, { expireAfterSeconds: 86400 }).catch(() => {}); } // credits auto-delete after 1 day
  const open = await col.countDocuments({ telegramId: userid, network, used: false });
  if (open >= 20) return res.status(200).json({ ok: true, ignored: true });
  await col.insertOne({ telegramId: userid, network, used: false, at: new Date() });
  return res.status(200).json({ ok: true });
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET' && req.query?.s2s) {
    try { return await handleS2S(req, res); }
    catch (err) { console.error('ads s2s error:', err); return res.status(500).json({ error: 'Server error' }); }
  }

  const telegramId = req.query?.telegramId || req.body?.telegramId;
  const initData   = req.query?.initData   || req.body?.initData || '';

  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  const tgUser = verifyTelegramInit(initData);
  if (!tgUser || String(tgUser.id) !== String(telegramId)) {
    return res.status(403).json({ error: 'Invalid Telegram session' });
  }

  const tgId = String(telegramId);
  const today = bdTodayKey();

  try {
    const db = await getDb();
    const users = db.collection('users');
    const user = await users.findOne({ telegramId: tgId });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account banned' });

    if (req.method === 'GET') {
      const watchedToday = user.adTasks?.[today] || {};
      const status = Object.entries(AD_NETWORKS).map(([key, cfg]) => ({
        network: key,
        label: cfg.label,
        reward: cfg.reward,
        limit: cfg.limit,
        watched: watchedToday[key] || 0,
        ...(cfg.s2sRequired ? { locked: !s2sReady(cfg) } : {}),
        ...(cfg.rewards ? { openSignal: process.env.AD_OPEN_SIGNAL !== '0' } : {}),
        ...(cfg.rewards ? { rewards: cfg.rewards, earned: seqSum(Math.min(watchedToday[key] || 0, cfg.rewards.length)) } : {}),
      }));
      return res.status(200).json({ success: true, networks: status });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { network, action, startTime, signature, viewMs, opened, openedBy } = req.body;
    const decoys = decoyFieldsIn(req.body); // 🪤 the app never sends a reward / amount field with an ad
    if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `ads: ${decoys.join(',')}`); return res.status(400).json({ error: 'Bad request' }); }
    const cfg = AD_NETWORKS[network];
    if (!cfg) { await trapHit(db, tgId, 'bad_ad_network', String(network).slice(0, 40)); return res.status(400).json({ error: 'Invalid network' }); }
    if (user.accountLocked) return res.status(403).json({ error: 'account_locked' });
    if (humanNeeded(user, 'claim')) return res.status(403).json({ error: 'human_check_required' }); // 🧑 bot fighter

    // Reward verification is mandatory for this network. If it cannot work (no ADSGRAM_S2S_SECRET), nothing is shown and nothing is paid.
    if (!s2sReady(cfg)) return res.status(503).json({ error: 'verification_unavailable' });

    // step 1: tap -> server issues a signed start token
    if (action === 'start') {
      const t = Date.now();
      return res.status(200).json({ success: true, startTime: t, signature: signStart(tgId, network, t) });
    }

    // step 2: claim -> verify token, timing, cooldown, bot pattern
    if (!startTime || !signature) return res.status(400).json({ error: 'missing_ad_token' });
    const startNum = Number(startTime);
    if (signStart(tgId, network, startNum) !== signature) return res.status(400).json({ error: 'invalid_ad_token' });
    const elapsed = (Date.now() - startNum) / 1000;
    if (!(elapsed >= 0)) return res.status(400).json({ error: 'invalid_ad_token' });
    const maxAge = cfg.tokenMaxAge || TOKEN_MAX_AGE_SECONDS;
    const minWatch = cfg.minWatch || MIN_WATCH_SECONDS;
    if (elapsed > maxAge) return res.status(400).json({ error: 'ad_token_expired' });
    if (!cfg.noTimeCheck && elapsed < minWatch) return res.status(400).json({ error: 'watch_time_too_short' });
    const view = Number(viewMs) / 1000;
    if (!cfg.noView && !cfg.noTimeCheck) {
      if (!Number.isFinite(view) || view < MIN_WATCH_SECONDS) return res.status(400).json({ error: 'watch_time_too_short' });
      if (view > elapsed + VIEW_TOLERANCE_SECONDS) return res.status(400).json({ error: 'invalid_view_time' });
    }
    if (user.lastAdClaimAt && Date.now() - new Date(user.lastAdClaimAt).getTime() < COOLDOWN_SECONDS * 1000)
      return res.status(400).json({ error: 'ad_cooldown' });

    const sample = { s: startNum, c: Date.now(), w: Math.round(elapsed * 10) / 10, v: Math.round(((cfg.noView || !Number.isFinite(view)) ? elapsed : view) * 10) / 10 };
    if (!cfg.noView) {
      const hit = detectBotPattern([...(user.recentAdClaims || []), sample]);
      if (hit) {
        const lk = await lockForBotPattern(db, tgId, hit, `Network: ${network}`, [...(user.recentAdClaims || []), sample]);
        if (lk === true) return res.status(403).json({ error: 'account_locked' });
        if (lk === 'human') return res.status(403).json({ error: 'human_check_required' });
      }
    }

    // Ad-open signal (api: the Adsgram SDK has no click event, see index.html adOpenWatch): the app must report that the user opened / tapped the ad.
    // Checked BEFORE the S2S credit is reserved, so a refused claim never burns a credit. Set AD_OPEN_SIGNAL=0 on the server to switch this check off.
    if (cfg.rewards && process.env.AD_OPEN_SIGNAL !== '0' && opened !== true) return res.status(400).json({ error: 'ad_not_opened' });

    // Adsgram S2S: only pay when Adsgram's own server confirmed this ad (credit created by handleS2S). Reserve it atomically.
    let credit = null;
    if (s2sEnforced(network, cfg)) {
      const r = await db.collection('adsgramS2S').findOneAndUpdate(
        { telegramId: tgId, network: cfg.pool || network, used: false, at: { $gte: new Date(startNum), $lte: new Date() } },   // credit must be minted by Adsgram AFTER this ad's start token (both stamps are server time, so no slack is needed)
        { $set: { used: true, usedAt: new Date() } },
        { sort: { at: 1 }, returnDocument: 'before' }
      );
      credit = r?.value || r;
      if (!credit || !credit._id) return res.status(409).json({ error: 's2s_pending' }); // callback not here yet — app retries
    }
    const releaseCredit = () => credit ? db.collection('adsgramS2S').updateOne({ _id: credit._id }, { $set: { used: false } }).catch(() => {}) : null;

    const path = `adTasks.${today}.${network}`;

    // Sequential rewards: the amount is fixed by how many ads this user already finished today (saved in the DB).
    // The update below only succeeds if that count is STILL the same, so two parallel / repeated claims can never pay the same ad twice.
    const seenCount = user.adTasks?.[today]?.[network] || 0;
    const reward = cfg.rewards ? cfg.rewards[seenCount] : cfg.reward;
    if (!(reward > 0) || seenCount >= cfg.limit) { await releaseCredit(); return res.status(400).json({ error: `Daily limit reached for ${cfg.label}` }); }
    const countOk = cfg.rewards
      ? (seenCount === 0 ? { $or: [{ [path]: { $exists: false } }, { [path]: 0 }] } : { [path]: seenCount })
      : { $or: [{ [path]: { $exists: false } }, { [path]: { $lt: cfg.limit } }] };

    // Atomic: only succeeds if today's count for this network is still
    // what we just read (and under the daily limit) at the moment of the update.
    const result = await users.findOneAndUpdate(
      {
        telegramId: tgId,
        $and: [
          countOk,
          { $or: [{ lastAdStartUsed: { $exists: false } }, { lastAdStartUsed: { $lt: startNum } }] }, // token is one-time
        ],
      },
      {
        $inc: { egBalance: reward, [path]: 1, totalAdsWatched: 1, ...(network === 'daily_adsgram_task' ? { adsgramTaskTotal: 1 } : {}), ...(network === 'daily_adsgram' ? { adsgramAdTotal: 1 } : {}), ...cyInc(network, reward) },
        $min: cyMin(), // cycle report counters (lib/cycleStats.js)
        $set: { lastAdClaimAt: new Date(), lastAdStartUsed: startNum },
        ...(cfg.noView ? {} : { $push: { recentAdClaims: { $each: [sample], $slice: -AD_CLAIM_HISTORY_KEEP } } }),
      },
      { returnDocument: 'after' }
    );
    const updated = result?.value || result;
    if (!updated) {
      await releaseCredit();
      return res.status(cfg.rewards ? 409 : 400).json({ error: cfg.rewards ? 'ad_progress_changed' : `Daily limit reached for ${cfg.label}` });
    }
    const watched = updated.adTasks?.[today]?.[network] || 0;

    // Reward history (one row per paid ad). Unique (user, day, ad number) = a second belt against duplicate payouts.
    if (cfg.rewards) {
      try {
        const log = db.collection('adsgramRewardLog');
        if (!rewardLogIndexDone) { rewardLogIndexDone = true; log.createIndex({ telegramId: 1, day: 1, adNo: 1 }, { unique: true }).catch(() => {}); log.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 86400 }).catch(() => {}); }
        await log.insertOne({ telegramId: tgId, day: today, adNo: watched, reward, s2s: !!credit, openedBy: String(openedBy || '').replace(/[^a-z]/gi, '').slice(0, 8), at: new Date() });
      } catch (e) { if (e?.code !== 11000) console.error('adsgramRewardLog error:', e?.message); }
    }

    // Prune adTasks day-keys older than 30 days — once a day's counters are
    // read here, nothing ever looks at them again, so left alone this
    // object grows by one key per day forever. Cheap: only writes when
    // there's actually something stale (string comparison works because
    // the keys are YYYY-MM-DD, which sorts lexically like a real date).
    const cutoffKey = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const staleKeys = Object.keys(updated.adTasks || {}).filter(k => k < cutoffKey);
    if (staleKeys.length) {
      const unset = {};
      for (const k of staleKeys) unset[`adTasks.${k}`] = '';
      await users.updateOne({ telegramId: tgId }, { $unset: unset });
    }

    if (network === 'daily_adsgram' || network === 'daily_adsgram_task') await refCheck(db, updated); // referral rewards: friend watched 10 Adsgram ads / finished 10 Adsgram tasks
    return res.status(200).json({
      success: true, reward, watched, limit: cfg.limit,
      ...(cfg.rewards ? { completed: watched >= cfg.limit, earned: seqSum(watched), nextReward: cfg.rewards[watched] || 0 } : {}),
    });
  } catch (err) {
    console.error('ads.js error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}
