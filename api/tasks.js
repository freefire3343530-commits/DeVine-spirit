// FILE PATH: api/tasks.js
// (GitHub repo te ei path e file ta rakhbe: api/tasks.js)

import { cyInc, cyMin } from '../lib/cycleStats.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { ObjectId } from 'mongodb';
import crypto from 'crypto';
import { isMember } from '../lib/tg.js';
import { bdTodayKey } from '../lib/dateUtils.js';
import { refCheck, REF, REF_TOTAL, REF_STEPS } from '../lib/refReward.js';
import { avatarSig } from '../lib/avatarSig.js';

// Pagination (cursor style): the app asks for ONE small page at a time and gets a `nextCursor` back.
//  - never skip(): "give me 20 after this one" uses the index and costs the same on page 1 or page 500
//  - we fetch PAGE+1 rows only to learn if there is a next page, so no countDocuments() is needed
//  - only the fields the screen needs are read (projection)
const PAGE = 20;
const REF_CURSOR = /^\d{10,14}_[a-f0-9]{24}$/;
const ID_CURSOR = /^[a-f0-9]{24}$/;
const TASK_MIN_WAIT_SECONDS = 7; // the app makes people wait 8s before Claim; the server enforces a little less to allow for lag
const signTask = (tgId, taskId, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('taskstart:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:${taskId}:${t}`).digest('hex');


// ── Public friends list (Invite tab) ─────────────────────────────────────────────────────────────
// READ ONLY. It never pays or changes anything: it only shows what lib/refReward.js + api/user.js already stored.
// Only public fields leave the server: display name, @username, join date, reward amounts, the friend's own referral counters.
// NEVER returned: telegramId, referCode, balances, IPs, fraud / lock / ban flags, tokens. The avatar is an opaque signed id.
const FRIENDS_MAX = 20;
const cleanName = (v, max) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim()).slice(0, max).join('');
const whole = (n) => { n = Number(n); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; };

// What THIS friend paid the referrer, split by step. Steps come from the paid-flags lib/refReward.js sets (flag is flipped
// right before the payment, so a flag means "paid"). refBonusGenerated is the real total that was credited; anything it holds beyond
// the known steps is the join reward (or a reward of an older referral version, shown as "Other"), so the lines always add up.
function friendParts(f) {
  const p = f.refProg || {};
  const parts = [];
  let steps = 0;
  for (const m of REF_STEPS) if (p[m]) { parts.push({ k: m, v: REF[m] }); steps += REF[m]; }
  const gen = typeof f.refBonusGenerated === 'number' ? whole(f.refBonusGenerated) : null;
  let rest = gen === null ? (p.join ? REF.join : 0) : Math.max(0, gen - steps);
  if (rest > 0 && p.join) { const j = Math.min(rest, REF.join); parts.unshift({ k: 'join', v: j }); rest -= j; }
  if (rest > 0) parts.push({ k: 'other', v: rest });
  return { parts, total: parts.reduce((s, x) => s + x.v, 0) };
}

const BOT_LINK = 'http://t.me/DeVine_spirit_bot/OpenPlay';
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  const telegramId = req.query.telegramId || req.body?.telegramId;
  const initData = req.query.initData || req.body?.initData;

  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  // initData is now REQUIRED — previously optional, letting anyone read/claim
  // for any telegramId with no proof of identity.
  const tgUser = verifyTelegramInit(initData);
  if (!tgUser || String(tgUser.id) !== String(telegramId)) {
    return res.status(403).json({ error: 'Invalid Telegram session' });
  }

  try {
    const db = await getDb();
    const users = db.collection('users');
    const tasksCol = db.collection('tasks');

    const user = await users.findOne({ telegramId: String(telegramId) });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account banned' });

    if (req.method === 'GET') {
      const { type } = req.query;

      if (type === 'friends') {
        // One small page of the people who joined through MY link, newest first. Cursor = "<createdAt ms>_<_id>" (uses the
        // users.referredBy+createdAt index; no skip(), no countDocuments()). Banned accounts are left out.
        const lim = Math.min(FRIENDS_MAX, Math.max(1, parseInt(req.query.limit, 10) || 10));
        const q = { referredBy: String(telegramId), isBanned: { $ne: true } };
        const cur = String(req.query.after || '');
        if (cur) {
          if (!REF_CURSOR.test(cur)) return res.status(400).json({ error: 'bad_request' });
          const [ms, oid] = cur.split('_');
          const at = new Date(Number(ms));
          q.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: new ObjectId(oid) } }];
        }
        const rows = await users.find(q).sort({ createdAt: -1, _id: -1 }).limit(lim + 1)
          .project({ firstName: 1, username: 1, createdAt: 1, refProg: 1, refBonusGenerated: 1, totalReferred: 1, totalRefEarnedEG: 1 }).toArray();
        const hasMore = rows.length > lim;
        const page = hasMore ? rows.slice(0, lim) : rows;
        const last = page[page.length - 1];
        const friends = page.map((f) => {
          const { parts, total } = friendParts(f);
          const un = cleanName(f.username, 40).replace(/^@/, '');
          return {
            av: `${f._id}.${avatarSig(f._id)}`,
            name: cleanName(f.firstName, 48) || 'User',
            username: /^[A-Za-z0-9_]{3,32}$/.test(un) ? un : '',
            joinedAt: f.createdAt instanceof Date ? f.createdAt.getTime() : null,
            total, parts,
            referred: whole(f.totalReferred),
            earned: whole(f.totalRefEarnedEG),
          };
        });
        return res.status(200).json({
          success: true, friends, totalReferred: user.totalReferred || 0,
          nextCursor: hasMore && last?.createdAt instanceof Date ? `${last.createdAt.getTime()}_${last._id}` : null,
        });
      }

      if (type === 'refer') {
        // Only counters stored on the user document: no list of friends, no extra query (cheap + private)
        const st = user.refStats || {};
        const pick = (k) => ({ n: st[k]?.n || 0, mm: Math.round((st[k]?.mm || 0) * 100) / 100 });
        return res.status(200).json({
          success: true,
          referCode: user.referCode,
          referLink: `${BOT_LINK}?startapp=${user.referCode}`,
          totalReferred: user.totalReferred || 0,
          totalRefEarnedEG: user.totalRefEarnedEG || 0,
          activeReferrals: user.activeReferrals || 0,
          rewards: REF,
          rewardTotal: REF_TOTAL,
          steps: { join: pick('join'), sp2: pick('sp2'), sp3: pick('sp3'), sp4: pick('sp4'), sp5: pick('sp5'), ads: pick('ads'), g1: pick('g1'), g2: pick('g2') },
        });
      }

      // ── task list: one category at a time, newest first, one page at a time ──
      // cursor = the _id of the last task of the previous page
      const cat = String(req.query.cat || 'all');
      const tq = { active: true };
      if (cat === 'exclusive' || cat === 'daily') tq.category = cat;
      else if (cat === 'partner') tq.category = { $in: ['partner', null] }; // tasks made before categories existed count as partner
      // hide what this user already finished: normal tasks forever, daily tasks until tomorrow
      const dDone = user.dailyDone || {}, dToday = bdTodayKey();
      const finished = [...(user.completedTasks || []), ...Object.keys(dDone).filter((k) => dDone[k] === dToday)];
      if (finished.length) tq.id = { $nin: finished };
      const tAfter = String(req.query.after || '');
      if (ID_CURSOR.test(tAfter)) tq._id = { $lt: new ObjectId(tAfter) };
      const rows = await tasksCol.find(tq).sort({ _id: -1 }).limit(PAGE + 1)
        .project({ id: 1, title: 1, reward: 1, link: 1, category: 1, verifyType: 1, logoUrl: 1, logoFileId: 1 }).toArray();
      const hasMore = rows.length > PAGE;
      const pageRows = hasMore ? rows.slice(0, PAGE) : rows;
      const done = new Set(user.completedTasks || []);
      const dd = user.dailyDone || {};
      const today = bdTodayKey();
      const result = pageRows.map(t => {
        const category = t.category || 'partner';
        return {
          id: t.id, title: t.title, reward: t.reward, link: t.link || '',
          category, verifyType: t.verifyType || 'link',
          logo: t.logoUrl || null, hasLogo: !!t.logoFileId,
          completed: category === 'daily' ? dd[t.id] === today : done.has(t.id), // daily tasks come back every day
        };
      });
      return res.status(200).json({ success: true, tasks: result, nextCursor: hasMore ? String(pageRows[pageRows.length - 1]._id) : null });
    }

    if (req.method === 'POST') {
      const { taskId, action, startTime, signature } = req.body;
      if (!taskId) return res.status(400).json({ error: 'taskId required' });
      if (typeof taskId !== 'string' || taskId.length > 100) return res.status(400).json({ error: 'bad_request' }); // never let an object ({"$ne":..}) reach a Mongo filter

      const task = await tasksCol.findOne({ id: taskId, active: true });
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (user.accountLocked) return res.status(403).json({ error: 'Account under review.' });

      const isApi = task.verifyType === 'api';        // Channel/Group join: Telegram itself is the proof
      const isDaily = task.category === 'daily';      // can be done once every day
      const today = bdTodayKey();
      const alreadyDone = isDaily ? user.dailyDone?.[taskId] === today : (user.completedTasks || []).includes(taskId);
      if (alreadyDone) return res.status(400).json({ error: isDaily ? 'Done for today. Come back tomorrow!' : 'Task already completed.' });

      // step 1 (link tasks): the app opens the task and gets a signed start token
      if (action === 'start') {
        if (isApi) return res.status(200).json({ success: true, api: true });
        const t = Date.now();
        return res.status(200).json({ success: true, startTime: t, signature: signTask(telegramId, taskId, t) });
      }

      // step 2: prove it
      let startNum = null;
      if (isApi) {
        if (!task.channelId) return res.status(500).json({ error: 'Task is not set up correctly.' });
        if (!(await isMember(telegramId, task.channelId))) return res.status(400).json({ error: 'not_member' });
      } else {
        if (!startTime || !signature) return res.status(400).json({ error: 'missing_task_token' });
        startNum = Number(startTime);
        if (signTask(telegramId, taskId, startNum) !== signature) return res.status(400).json({ error: 'invalid_task_token' });
        const elapsed = (Date.now() - startNum) / 1000;
        if (!(elapsed >= 0)) return res.status(400).json({ error: 'invalid_task_token' });
        if (elapsed < TASK_MIN_WAIT_SECONDS) return res.status(400).json({ error: 'claimed_too_fast' });
        if (elapsed > 600) return res.status(400).json({ error: 'task_token_expired' });
        if ((user.taskTok?.[taskId] || 0) >= startNum) return res.status(400).json({ error: 'task_token_already_used' });
      }

      // Reserve one of the task's limited slots first (user-created tasks are capped by what the creator paid for).
      const slotRes = task.maxCompletions
        ? await tasksCol.findOneAndUpdate(
            { id: taskId, active: true, $expr: { $lt: [{ $ifNull: ['$completedCount', 0] }, '$maxCompletions'] } },
            { $inc: { completedCount: 1 } }, { returnDocument: 'after' })
        : await tasksCol.findOneAndUpdate({ id: taskId, active: true }, { $inc: { completedCount: 1 } }, { returnDocument: 'after' });
      const slot = slotRes?.value !== undefined ? slotRes.value : slotRes;
      if (!slot) return res.status(400).json({ error: 'Task is full or no longer available.' });
      if (slot.maxCompletions && slot.completedCount >= slot.maxCompletions)
        await tasksCol.updateOne({ id: taskId }, { $set: { active: false, completedAt: new Date() } });

      // Atomic claim: only succeeds if this task is not already done (today, for daily tasks) and the start token was never used.
      const tokOk = startNum ? { [`taskTok.${taskId}`]: { $not: { $gte: startNum } } } : {};
      const tokSet = startNum ? { [`taskTok.${taskId}`]: startNum } : {};
      const result = await users.findOneAndUpdate(
        isDaily
          ? { telegramId: String(telegramId), [`dailyDone.${taskId}`]: { $ne: today }, ...tokOk }
          : { telegramId: String(telegramId), completedTasks: { $ne: taskId }, ...tokOk },
        isDaily
          ? { $inc: { egBalance: task.reward, tasksDoneTotal: 1, ...cyInc('task', task.reward) }, $min: cyMin(), $set: { [`dailyDone.${taskId}`]: today, ...tokSet } }
          : { $inc: { egBalance: task.reward, tasksDoneTotal: 1, ...cyInc('task', task.reward) }, $min: cyMin(), $set: tokSet, $push: { completedTasks: taskId } },
        { returnDocument: 'after' }
      );
      const updated = result?.value || result;
      if (!updated) {
        await tasksCol.updateOne({ id: taskId }, { $inc: { completedCount: -1 } }); // give the slot back
        // FIX: re-open the task ONLY if it was closed automatically because it had become full (completedAt is set only then).
        // Before, this always set active:true, which switched an admin-disabled / rejected task back ON after any failed claim.
        await tasksCol.updateOne({ id: taskId, completedAt: { $exists: true }, maxCompletions: { $gt: 0 }, $expr: { $lt: ['$completedCount', '$maxCompletions'] } }, { $set: { active: true }, $unset: { completedAt: '' } });
        return res.status(400).json({ error: 'Task already completed.' });
      }

      await refCheck(db, updated); // referral reward step check (friend finished a task)
      return res.status(200).json({ success: true, reward: task.reward, balance: updated.egBalance });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('tasks.js error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}
