// FILE PATH: lib/payoutFlag.js
// ONE place that decides "is automatic USDT payout ON?" (used by api/bot.js and lib/tonPayout.js). No heavy imports, so the bot can load it at once.
// Before, the check was `TON_PAYOUT_ENABLED === '1'`: a value like `true`, `1 ` (trailing space) or "1" (with quotes) counted as OFF,
// and tapping Approve then approved the withdrawal WITHOUT sending any money. This reader ignores spaces / quotes and also accepts true / yes / on.
const clean = (v) => String(v ?? '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();

export const mnemonicWords = () => clean(process.env.TON_PAYOUT_MNEMONIC).split(/\s+/).filter(Boolean);

// -> { on: boolean, why: string }   why = the exact reason when it is OFF (shown to the admin)
export function autoPayState() {
  const raw = clean(process.env.TON_PAYOUT_ENABLED);
  if (!['1', 'true', 'yes', 'on'].includes(raw.toLowerCase()))
    return { on: false, why: raw ? `TON_PAYOUT_ENABLED is "${raw.slice(0, 20)}" (must be 1)` : 'TON_PAYOUT_ENABLED is not set on the server (must be 1)' };
  const n = mnemonicWords().length;
  if (!n) return { on: false, why: 'TON_PAYOUT_MNEMONIC is not set on the server' };
  if (n !== 24) return { on: false, why: `TON_PAYOUT_MNEMONIC has ${n} words (must be exactly 24)` };
  return { on: true, why: '' };
}
