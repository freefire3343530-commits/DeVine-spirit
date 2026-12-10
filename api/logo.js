// FILE PATH: api/logo.js
// Serves a task's logo that the admin sent as a PHOTO in the bot.
//   GET /api/logo?id=<taskId>
// The Telegram file link contains the bot token, so it must never reach the browser. This route fetches the picture
// from Telegram, keeps a small copy in memory, and tells the browser to cache it for 7 days. Result: Telegram is
// asked once per logo and then (almost) never again, so this costs next to no CPU.
import { getDb } from '../lib/mongodb.js';
import { tgApi } from '../lib/tg.js';
import { ObjectId } from 'mongodb';
import { avatarIdFromToken } from '../lib/avatarSig.js';

const cache = new Map();           // fileId -> { buf, type }
const MAX_CACHE = 150;
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };


// ── Friend avatars ───────────────────────────────────────────────────────────────────────────────
//   GET /api/logo?av=<signed id from the friends list>   ->  the friend's real Telegram profile photo (small JPEG)
// The id is opaque and HMAC-signed by api/tasks.js (?type=friends): no Telegram ID in the URL, nobody can ask for an arbitrary user,
// and the bot token never reaches the browser. Photos are cached in memory (and by the browser); "no photo" is remembered for a while
// too, so Telegram is asked once per friend and not on every scroll. The app shows a default avatar when this answers 404.
const AV_OK_MS = 6 * 3600e3, AV_MISS_MS = 3600e3, AV_ERR_MS = 60e3, AV_MAX = 400, AV_BYTES = 300 * 1024;
const avCache = new Map();   // telegramId -> { buf, type, at }
const avMiss = new Map();    // telegramId -> time of the last "no photo / unavailable" answer
const avBusy = new Map();    // telegramId -> Promise (many people can load the same avatar at once: one Telegram call)
const remember = (m, k, v, max) => { if (m.size >= max) m.delete(m.keys().next().value); m.set(k, v); };

async function fetchAvatar(tgId) {
  const r = await tgApi('getUserProfilePhotos', { user_id: Number(tgId), limit: 1 });
  const sizes = r?.ok ? r.result?.photos?.[0] : null;
  if (!Array.isArray(sizes) || !sizes.length) return { miss: true };                 // no photo, or the user hides it
  const pick = sizes.find((x) => (x.width || 0) >= 160) || sizes[sizes.length - 1];  // ~160px: sharp on a 44px avatar, still tiny
  const f = await tgApi('getFile', { file_id: pick.file_id });
  const path = f?.result?.file_path;
  if (!path) return { miss: true };
  const resp = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${path}`, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) return { err: true };
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > AV_BYTES) return { miss: true };
  return { buf, type: TYPES[String(path).split('.').pop().toLowerCase()] || 'image/jpeg' };
}

async function avatar(req, res) {
  const oid = avatarIdFromToken(req.query.av);
  if (!oid) return res.status(404).end();
  const db = await getDb();
  const u = await db.collection('users').findOne({ _id: new ObjectId(oid) }, { projection: { telegramId: 1, isBanned: 1 } });
  if (!u?.telegramId || u.isBanned) return res.status(404).end();
  const id = String(u.telegramId), now = Date.now();

  let hit = avCache.get(id);
  if (hit && now - hit.at > AV_OK_MS) { avCache.delete(id); hit = null; }
  if (!hit) {
    const missAt = avMiss.get(id);
    if (missAt && now - missAt < AV_MISS_MS) { res.setHeader('Cache-Control', 'public, max-age=600'); res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); return res.status(404).end(); }
    let job = avBusy.get(id);
    if (!job) { job = fetchAvatar(id).catch(() => ({ err: true })).finally(() => avBusy.delete(id)); avBusy.set(id, job); }
    const r = await job;
    if (r.buf) { hit = { buf: r.buf, type: r.type, at: now }; remember(avCache, id, hit, AV_MAX); }
    else {
      remember(avMiss, id, r.err ? now - (AV_MISS_MS - AV_ERR_MS) : now, 2000);   // a Telegram hiccup is retried after 1 min, a missing photo after 1 h
      res.setHeader('Cache-Control', 'public, max-age=60'); res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.status(404).end();
    }
  }
  res.setHeader('Content-Type', hit.type);
  res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.status(200).end(hit.buf);
}

export default async function handler(req, res) {
  if (req.query?.av !== undefined) return avatar(req, res);   // friend avatar (see above); the task-logo code below is unchanged
  const id = String(req.query?.id || '');
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) return res.status(400).end();
  const db = await getDb();
  const task = await db.collection('tasks').findOne({ id }, { projection: { logoFileId: 1 } });
  if (!task?.logoFileId) return res.status(404).end();

  let hit = cache.get(task.logoFileId);
  if (!hit) {
    const f = await tgApi('getFile', { file_id: task.logoFileId });
    const path = f?.result?.file_path;
    if (!path) return res.status(404).end();
    const r = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${path}`);
    if (!r.ok) return res.status(502).end();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 600 * 1024) return res.status(413).end();
    hit = { buf, type: TYPES[String(path).split('.').pop().toLowerCase()] || 'image/jpeg' };
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(task.logoFileId, hit);
  }
  res.setHeader('Content-Type', hit.type);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.status(200).end(hit.buf);
}
