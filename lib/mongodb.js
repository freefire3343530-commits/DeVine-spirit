// FILE PATH: lib/mongodb.js
// One shared MongoDB connection for the whole server. Every api/*.js file does:  import { getDb } from '../lib/mongodb.js';
// Needs the env var MONGODB_URI (Render -> Environment). Database name: tonedge
import { MongoClient } from 'mongodb';
import { ensureAllIndexes } from './indexes.js';

const DB_NAME = 'tonedge';

let clientPromise = null;
let indexesStarted = false;
let criticalPromise = null;

// The two UNIQUE indexes that money safety depends on (one account per Telegram id, one wallet per account) are created
// BEFORE the first request is served. Before, they appeared only 30s after boot, and in that window the
// "insert wins, the others get E11000" protection did not exist. Same keys/options as lib/indexes.js, so nothing conflicts.
async function ensureCriticalIndexes(db) {
  try {
    await db.collection('users').createIndex({ telegramId: 1 }, { unique: true });
    await db.collection('users').createIndex({ lockedWalletAddress: 1 }, { unique: true, partialFilterExpression: { lockedWalletAddress: { $type: 'string' } } });
  } catch (e) { console.error('CRITICAL: unique index could not be created (duplicate data?):', e.message); }
}

// A cold (just woken) free-tier server is starved for CPU while it loads its modules, so the FIRST connect can time out even though
// the database is fine; a fresh attempt a moment later connects in well under a second. Retrying here means the admin never has to
// "tap again" and the mini-app does not show an error for what is only a slow wake-up.
const CONNECT_ATTEMPTS = 3;
async function connectWithRetry() {
  let lastErr;
  for (let i = 1; i <= CONNECT_ATTEMPTS; i++) {
    const client = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 10, minPoolSize: 2, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 30000 });
    try { await client.connect(); return client; }
    catch (e) {
      lastErr = e;
      try { await client.close(); } catch { /* nothing to close */ }
      console.error(`MongoDB connect attempt ${i}/${CONNECT_ATTEMPTS} failed:`, String(e?.message || e).slice(0, 200));
      if (i < CONNECT_ATTEMPTS) await new Promise((r) => setTimeout(r, 800 * i));
    }
  }
  throw lastErr;
}

export async function getDb() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  if (!clientPromise) {
    clientPromise = connectWithRetry().catch((err) => { clientPromise = null; throw err; }); // retry on next call if every attempt fails
  }
  const client = await clientPromise;
  const db = client.db(DB_NAME);
  if (!criticalPromise) criticalPromise = ensureCriticalIndexes(db);
  await criticalPromise;
  if (!indexesStarted) {
    indexesStarted = true;
    // background, never blocks a request; delayed so the ~40 createIndex calls don't compete with the first real requests
    setTimeout(() => ensureAllIndexes(db).catch((e) => console.error('ensureAllIndexes failed:', e.message)), 30000).unref?.();
  }
  return db;
}
