// FILE PATH: lib/humanCheck.js
// 🧑 Human check ("Tap the Apple") — the library used by api/human.js, api/farm.js, api/ads.js, api/withdraw.js and lib/botGuard.js.
// (Before: this file by mistake held a copy of api/human.js, which imported itself + a missing lib/autoLock.js,
//  so the whole server crashed at start-up with "Exited with status 1".)
//
//   HUMAN                      -> settings
//   humanNeeded(user, action)  -> true while botGuard has flagged the user (user.humanRequired) and he has not passed the check yet
//   makeChallenge(tgId)        -> { token, question, options }   (stateless: the token is signed, nothing is stored)
//   checkAnswer(tgId, token, answer) -> { ok:true, nonce } | { ok:false, reason:'bad_token'|'expired'|'too_fast'|'wrong' }
//   lockForHumanFail(db, user) -> locks the account after too many wrong answers and tells the admin
import crypto from 'crypto';
import { tgSend } from './tg.js';

export const HUMAN = {
  LOCK_AFTER_FAILS: 6,                 // wrong answers in a row before the account is locked for review
  SKIP_BOTGUARD_MS: 6 * 3600 * 1000,   // after passing, botGuard does not ask again for 6 hours
  TOKEN_TTL_MS: 2 * 60 * 1000,         // a question is valid for 2 minutes
  MIN_SOLVE_MS: 250,                   // faster than this is not a human tap
};

const CHOICES = [
  ['🍎', 'Apple'], ['🍌', 'Banana'], ['🍇', 'Grapes'], ['🍓', 'Strawberry'], ['🍊', 'Orange'],
  ['🍒', 'Cherries'], ['🍉', 'Watermelon'], ['🍍', 'Pineapple'], ['🥝', 'Kiwi'], ['🍑', 'Peach'],
];

const secretKey = () => crypto.createHash('sha256').update('human:' + (process.env.BOT_TOKEN || 'no-token')).digest();
const sign = (s) => crypto.createHmac('sha256', secretKey()).update(s).digest('hex');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// the answer is NOT inside the token (only a keyed hash of it), so a script cannot just read it
const answerHash = (tgId, nonce, t, emoji) => sign(`ans|${tgId}|${nonce}|${t}|${emoji}`);

export function humanNeeded(user, _action) {
  return !!user && user.humanRequired === true && !user.accountLocked && !user.isBanned;
}

export function makeChallenge(tgId) {
  const pool = [...CHOICES].sort(() => Math.random() - 0.5).slice(0, 6);
  const [emoji, name] = pool[Math.floor(Math.random() * pool.length)];
  const nonce = crypto.randomBytes(8).toString('hex');
  const t = Date.now();
  const body = b64({ u: String(tgId), n: nonce, t, h: answerHash(tgId, nonce, t, emoji) });
  return {
    token: `${body}.${sign('tok|' + body)}`,
    question: `Tap the ${name} ${emoji}`,
    options: pool.map((c) => c[0]),
  };
}

export function checkAnswer(tgId, token, answer) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig || !safeEq(sig, sign('tok|' + body))) return { ok: false, reason: 'bad_token' };
    const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (String(d.u) !== String(tgId)) return { ok: false, reason: 'bad_token' };
    const age = Date.now() - Number(d.t);
    if (!Number.isFinite(age) || age > HUMAN.TOKEN_TTL_MS || age < 0) return { ok: false, reason: 'expired' };
    if (age < HUMAN.MIN_SOLVE_MS) return { ok: false, reason: 'too_fast' };
    if (!safeEq(answerHash(tgId, d.n, d.t, String(answer || '')), d.h)) return { ok: false, reason: 'wrong' };
    return { ok: true, nonce: d.n };
  } catch {
    return { ok: false, reason: 'bad_token' };
  }
}

export async function lockForHumanFail(db, user) {
  const tgId = String(user?.telegramId || '');
  if (!tgId) return false;
  const r = await db.collection('users').findOneAndUpdate(
    { telegramId: tgId, accountLocked: { $ne: true } },
    { $set: { accountLocked: true, accountLockedAt: new Date(), accountLockedReason: 'human_fail' } }
  );
  const adminId = process.env.ADMIN_ID;
  if (r && adminId) {
    tgSend(adminId,
      `🧑 <b>Human check failed ${HUMAN.LOCK_AFTER_FAILS}x</b>\n\nUser: <code>${tgId}</code>${user.username ? ' (@' + String(user.username).replace(/[&<>]/g, '') + ')' : ''}\nThe account is now 🔒 locked.`,
      { reply_markup: { inline_keyboard: [[{ text: '🔓 Unlock', callback_data: `unlock_${tgId}` }, { text: '🚫 Ban User', callback_data: `ban_${tgId}` }]] } }
    ).catch(() => {});
  }
  return !!r;
}
