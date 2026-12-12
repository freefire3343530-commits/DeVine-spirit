// FILE PATH: lib/tonPay.js
// TON DEPOSIT helper (users pay TON to create a task) — used ONLY by api/payments.js.
// (Before: this file by mistake held a copy of lib/tonPayout.js, so api/payments.js could not load and the whole server
//  crashed at start-up with "Exited with status 1". The real auto-payout code lives in lib/tonPayout.js and is untouched.)
//
// Render env:  TON_RECEIVE_ADDRESS  (REQUIRED, the wallet that receives the payments, UQ... / EQ...)
//              TONCENTER_API_KEY    (optional but recommended, free from @tonapibot)
import crypto from 'crypto';
import { parseTonAddress } from './tonAddr.js';

export const TON_RECEIVE_ADDRESS = String(process.env.TON_RECEIVE_ADDRESS || '').trim();

const TONCENTER = 'https://toncenter.com/api/v2';
const diag = { apiKeyRejectedByToncenter: false, lastError: null, lastOkAt: null };

export const tonAddressLooksValid = (addr = TON_RECEIVE_ADDRESS) => !!parseTonAddress(addr);

// safe to show to the admin: never contains the API key
export function tonDiag() {
  const k = String(process.env.TONCENTER_API_KEY || '').trim();
  return {
    addressSet: !!TON_RECEIVE_ADDRESS,
    addressLooksValid: tonAddressLooksValid(),
    addressPreview: TON_RECEIVE_ADDRESS ? `${TON_RECEIVE_ADDRESS.slice(0, 6)}…${TON_RECEIVE_ADDRESS.slice(-4)}` : null,
    apiKeySet: !!k,
    apiKeyRejectedByToncenter: diag.apiKeyRejectedByToncenter,
    lastError: diag.lastError,
    lastOkAt: diag.lastOkAt,
  };
}

// memo / comment the user must send with the payment, e.g. TC7K2M9QXA (A-Z + 2-9, no look-alike characters; payments.js matches tokens starting with "TC")
export function randomTonMemo(prefix = 'TC') {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return String(prefix).toUpperCase() + s;
}

// ton://transfer/<address>?amount=<nanoTON>&text=<memo>  (opens Tonkeeper / any TON wallet with everything filled in)
export function buildTonDeepLink(amountNanoTon, memo) {
  return `ton://transfer/${encodeURIComponent(TON_RECEIVE_ADDRESS)}?amount=${Math.round(Number(amountNanoTon))}&text=${encodeURIComponent(String(memo))}`;
}

async function callToncenter(limit, useKey, opts = {}) {
  const url = new URL(`${TONCENTER}/getTransactions`);
  url.searchParams.set('address', TON_RECEIVE_ADDRESS);
  url.searchParams.set('limit', String(limit));
  if (!opts.noArchival) url.searchParams.set('archival', 'false');
  const headers = {};
  const key = String(process.env.TONCENTER_API_KEY || '').trim();
  if (useKey && key) headers['X-API-Key'] = key;
  return fetch(url, { headers, signal: AbortSignal.timeout(15000) });
}

// FALLBACK: toncenter v3 (a different backend). Answer is converted to the v2 shape the rest of the code expects.
async function fetchV3(limit, useKey) {
  const url = new URL('https://toncenter.com/api/v3/transactions');
  url.searchParams.set('account', TON_RECEIVE_ADDRESS);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('sort', 'desc');
  const headers = {};
  const key = String(process.env.TONCENTER_API_KEY || '').trim();
  if (useKey && key) headers['X-API-Key'] = key;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`toncenter v3 http ${r.status}`);
  const j = await r.json().catch(() => null);
  if (!j || !Array.isArray(j.transactions)) throw new Error('toncenter v3 bad answer');
  return j.transactions.map((t) => {
    const m = t.in_msg;
    const text = m?.message_content?.decoded?.type === 'text_comment' ? String(m.message_content.decoded.comment || '') : '';
    return { transaction_id: { hash: t.hash || null }, in_msg: m ? { source: m.source || '', value: m.value || '0', message: text } : null };
  });
}

// newest transactions of the receiving wallet (toncenter v2 format: { transaction_id:{hash}, in_msg:{ source, value, message } }).
// The returned array also has a `.provider` property. Order of attempts (first success wins):
//   1) v2, limit as asked   2) v2, limit 30 without `archival`   3) v3.   If the API key is refused (401/403) each step retries once WITHOUT a key.
export async function fetchRecentTonTransactions(limit = 100) {
  if (!TON_RECEIVE_ADDRESS) throw new Error('TON_RECEIVE_ADDRESS not set');
  const hasKey = !!String(process.env.TONCENTER_API_KEY || '').trim();
  const attempts = [
    { name: 'toncenter', run: (k) => callToncenter(limit, k) },
    { name: 'toncenter', run: (k) => callToncenter(Math.min(limit, 30), k, { noArchival: true }) },
  ];
  let lastErr = null;
  for (const a of attempts) {
    try {
      let r = await a.run(true);
      if (hasKey && (r.status === 401 || r.status === 403)) { diag.apiKeyRejectedByToncenter = true; r = await a.run(false); }
      else if (hasKey && r.ok) diag.apiKeyRejectedByToncenter = false;
      if (!r.ok) throw new Error(`toncenter http ${r.status}`);
      const j = await r.json().catch(() => null);
      if (!j?.ok || !Array.isArray(j.result)) throw new Error(`toncenter bad answer: ${String(j?.error || 'no result').slice(0, 120)}`);
      diag.lastError = null; diag.lastOkAt = new Date().toISOString();
      const out = j.result; out.provider = a.name; return out;
    } catch (e) { lastErr = e; if (/http 42[29]/.test(String(e?.message))) break; }   // bad address / rate limit: another v2 try will not help
  }
  try {
    let out;
    try { out = await fetchV3(limit, true); } catch (e) { if (hasKey) out = await fetchV3(limit, false); else throw e; }
    diag.lastError = null; diag.lastOkAt = new Date().toISOString();
    out.provider = 'toncenter-v3'; return out;
  } catch (e3) {
    diag.lastError = `${String(lastErr?.message || lastErr)} | v3: ${String(e3?.message || e3)}`.slice(0, 200);
    throw new Error(diag.lastError);
  }
}
