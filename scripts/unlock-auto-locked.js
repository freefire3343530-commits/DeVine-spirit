// One-time cleanup: unlock every account that the OLD automatic systems locked by mistake
// (including the removed trap system), and delete all leftover trap data from the database.
// Admin locks (reason 'admin') and signup_burst locks are NOT touched.
// Run once:  MONGODB_URI="..." DB_NAME="..." node scripts/unlock-auto-locked.js
import { MongoClient } from 'mongodb';
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) { console.error('Set MONGODB_URI first'); process.exit(1); }
const c = await MongoClient.connect(uri);
const db = c.db(process.env.DB_NAME || 'tonedge');
const users = db.collection('users');

const r = await users.updateMany(
  { accountLocked: true, accountLockedReason: { $in: ['trap', 'bot_pattern', 'ip_signup_velocity'] } },
  { $set: { accountLocked: false, humanRequired: false }, $unset: { accountLockedAt: '', accountLockedReason: '' } }
);
console.log('Unlocked accounts:', r.modifiedCount);

// remove leftover data of the old trap system
const t = await users.updateMany(
  { $or: [{ trapHits: { $exists: true } }, { trapLog: { $exists: true } }, { lastTrapAt: { $exists: true } }, { lastTrapAlertAt: { $exists: true } }] },
  { $unset: { trapHits: '', trapLog: '', lastTrapAt: '', lastTrapAlertAt: '' } }
);
console.log('Users cleaned of trap fields:', t.modifiedCount);
await users.dropIndex('trapHits_1').catch(() => console.log('users.trapHits index: already gone'));
await db.collection('trapEvents').drop().catch(() => console.log('trapEvents collection: already gone'));
await c.close();
