// FILE PATH: lib/refReward.js
// REFERRAL SYSTEM v4  (total 1,400 $Devine per friend + 15% withdrawal commission)
//
//  1st generation (the people YOU invited) -> each reward is paid to you ONCE per friend:
//     join                          +100   (paid at signup in api/user.js)
//     buys Spirit No.2 (moon)       +100   (api/daily.js buySpirit)
//     buys Spirit No.3 (fire)       +200   (api/daily.js buySpirit)
//     buys Spirit No.4 (sun)        +300   (api/daily.js buySpirit)
//     buys Spirit No.5 (star)       +500   (api/daily.js buySpirit)
//     watches 10 Adsgram ads        +200   (api/ads.js daily_adsgram)
//     ----------------------------------
//     TOTAL                          1,400
//  (v3 paid 'friend finishes 10 tasks' + 'buys 1 Spirit' + 'buys Spirit No.3' at 300 each: replaced in v4.
//   Friends who had ALREADY finished every v3 step (refProg.done, v:2) are not paid again under the new steps.
//   The old flag 'ads' is reused: a friend already paid for the ads step is not paid for it twice.)
//  Withdrawal commission: 15% of every APPROVED withdrawal of a direct friend (paid in api/bot.js).
//  2nd generation (friends of your friends) -> GEN2_PCT of every approved withdrawal (set it to 0 to switch it off).
//
// CPU / DB safety: refCheck() works only on the user document the caller ALREADY has (the result of its own update),
// so a normal event costs 0 extra DB calls. DB is touched only when a reward is newly reached:
// 1 write on the friend (flags) + 1 write on the referrer ($Devine). Once all flags are set, refProg.done stops every check.
import { cyInc, cyMin } from './cycleStats.js';

// ===== EDIT HERE: reward per step ($Devine) =====
export const REF = { join: 100, sp2: 100, sp3: 200, sp4: 300, sp5: 500, ads: 200 };
// ===============================================
export const GEN1_PCT = 0.15; // % of a direct friend's approved withdrawal paid to you
export const GEN2_PCT = 0; // 2nd generation commission REMOVED (was 0.05). 0 = off; api/bot.js skips the payout when this is 0.

// ===== EDIT HERE: what a friend must do =====
export const NEED = {
  ads: 10,            // Adsgram rewarded ads watched (network daily_adsgram)
};
// Which Spirit each step needs (ids from lib/spiritCfg.js: leaf = No.1 free, moon = 2, fire = 3, sun = 4, star = 5)
export const REF_SPIRIT = { sp2: 'moon', sp3: 'fire', sp4: 'sun', sp5: 'star' };
// ============================================

// Steps paid by refCheck() (join is paid at signup, so it is not in this list)
const STEPS = ['sp2', 'sp3', 'sp4', 'sp5', 'ads'];
export const REF_STEPS = STEPS;
export const REF_TOTAL = Object.values(REF).reduce((s, v) => s + v, 0); // 1400

function reached(u, m) {
  if (REF_SPIRIT[m]) return (u.spirits || []).includes(REF_SPIRIT[m]);
  if (m === 'ads') return (u.adsgramAdTotal || 0) >= NEED.ads;
  return false;
}

// A friend just became ACTIVE (first completed task): only counts it on the referrer (shown in the admin panel). No payout.
async function refActive(db, u) {
  const users = db.collection('users');
  const flag = await users.findOneAndUpdate(
    { telegramId: u.telegramId, 'refProg.active': { $ne: true } },
    { $set: { 'refProg.active': true } }
  );
  if (!(flag?.value || (flag && flag._id))) return;
  await users.updateOne(
    { telegramId: u.referredBy, isBanned: { $ne: true }, accountLocked: { $ne: true } },
    { $inc: { activeReferrals: 1 } }
  );
}

// u = the friend's user document AFTER the event (task done / ad watched / spirit bought)
export async function refCheck(db, u) {
  try {
    const p = u?.refProg;                       // only friends who joined through a referral link have refProg
    if (!p || !u.referredBy || u.accountLocked || u.isBanned) return;   // fake / locked friends never pay the referrer
    if (!p.active && (u.tasksDoneTotal || 0) >= 1) await refActive(db, u);
    if (p.done && p.v === 2) return;            // every step already paid
    const hit = STEPS.filter((m) => !p[m] && reached(u, m));
    if (!hit.length) return;                    // nothing new: zero DB calls

    const users = db.collection('users');
    const total = hit.reduce((s, m) => s + REF[m], 0);
    const set = {};
    for (const m of hit) set[`refProg.${m}`] = true;
    if (STEPS.every((m) => p[m] || hit.includes(m))) { set['refProg.done'] = true; set['refProg.v'] = 2; }

    // flip the flags first (atomic, so a double event can never pay twice), then pay
    const flag = await users.findOneAndUpdate(
      { telegramId: u.telegramId, $and: hit.map((m) => ({ [`refProg.${m}`]: { $ne: true } })) },
      { $set: set, $inc: { refBonusGenerated: total } }
    );
    if (!(flag?.value || (flag && flag._id))) return;
    const inc = { egBalance: total, totalRefEarnedEG: total, ...cyInc('refStep', total) };
    for (const m of hit) { inc[`refStats.${m}.n`] = 1; inc[`refStats.${m}.mm`] = REF[m]; }   // Invite page: friends done + $Devine per step
    await users.updateOne(
      { telegramId: u.referredBy, isBanned: { $ne: true }, accountLocked: { $ne: true } },
      { $inc: inc, $min: cyMin() }
    );
  } catch (e) { console.error('refCheck failed:', e); }
}
