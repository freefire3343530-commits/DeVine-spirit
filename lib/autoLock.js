// FILE PATH: lib/autoLock.js
// ⏳ TEMPORARY AUTO-LOCKS. A lock set by an AUTOMATIC detector (bot pattern, failed human check ...) heals by itself after
// AUTO_LOCK_MINUTES, so a real user who was caught by mistake is never stuck. If he really is a script, the detector simply
// locks him again on the next bad pattern. Admin locks (reason 'admin') and signup_burst locks are NEVER auto-released.
// Set AUTO_LOCK_MINUTES=0 in the env to switch the self-healing off.
export const AUTO_LOCK_REASONS = ['bot_pattern', 'human_fail', 'trap', 'ip_signup_velocity'];
const MINUTES = () => { const n = Number(process.env.AUTO_LOCK_MINUTES); return Number.isFinite(n) ? n : 120; };

// Pass the user doc. Returns the (possibly refreshed) user doc. One cheap check, one write only when a lock really expired.
export async function releaseExpiredLock(users, user) {
  try {
    if (!user || !user.accountLocked || user.isBanned) return user;
    const ttl = MINUTES();
    if (ttl <= 0 || !AUTO_LOCK_REASONS.includes(user.accountLockedReason)) return user;
    const at = user.accountLockedAt ? new Date(user.accountLockedAt).getTime() : 0;
    if (at && Date.now() - at < ttl * 60000) return user;   // still inside the lock time
    await users.updateOne(
      { telegramId: user.telegramId, accountLocked: true, accountLockedReason: { $in: AUTO_LOCK_REASONS } },
      { $set: { accountLocked: false, humanRequired: false, humanFails: 0 }, $unset: { accountLockedAt: '', accountLockedReason: '' } }
    );
    return await users.findOne({ telegramId: user.telegramId }) || user;
  } catch (e) { console.error('releaseExpiredLock:', e.message); return user; }
}
