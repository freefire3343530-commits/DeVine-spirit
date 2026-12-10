// FILE PATH: lib/avatarSig.js
// Signs the opaque avatar id handed out with the friends list (api/tasks.js ?type=friends) and checks it in api/logo.js ?av=.
// Why: the picture URL must NOT contain a Telegram ID, and nobody may ask for the picture of an arbitrary user. Only ids
// that the server itself put into a friends list carry a valid signature (key derived from BOT_TOKEN, never sent out).
import crypto from 'crypto';

export const avatarSig = (id) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('avatar:' + process.env.BOT_TOKEN).digest()).update(String(id)).digest('hex').slice(0, 24);

// token = "<24 hex user _id>.<24 hex signature>"  ->  the _id, or null when the token is malformed / forged
export function avatarIdFromToken(token) {
  const m = /^([a-f0-9]{24})\.([a-f0-9]{24})$/.exec(typeof token === 'string' ? token : '');
  if (!m || !process.env.BOT_TOKEN) return null;
  const a = Buffer.from(avatarSig(m[1])), b = Buffer.from(m[2]);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? m[1] : null;
}
