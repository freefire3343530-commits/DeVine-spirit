// One-time cleanup: unlock every account that the OLD automatic systems locked by mistake.
// Admin locks (reason 'admin') and signup_burst locks are NOT touched.
// Run once:  MONGODB_URI="..." DB_NAME="..." node scripts/unlock-auto-locked.js
import { MongoClient } from 'mongodb';
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) { console.error('Set MONGODB_URI first'); process.exit(1); }
const c = await MongoClient.connect(uri);
const db = c.db(process.env.DB_NAME || 'tonedge');
const r = await db.collection('users').updateMany(
  { accountLocked: true, accountLockedReason: { $in: ['trap', 'bot_pattern', 'ip_signup_velocity'] } },
  { $set: { accountLocked: false, trapHits: 0, humanRequired: false }, $unset: { accountLockedAt: '', accountLockedReason: '' } }
);
console.log('Unlocked accounts:', r.modifiedCount);
await c.close();
