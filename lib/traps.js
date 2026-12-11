// FILE PATH: lib/traps.js
// The old "trap" system was REMOVED (see scripts/unlock-auto-locked.js): it locked real users by mistake.
// api/farm.js and api/withdraw.js still import these two names, so they stay here as harmless no-ops:
//   trapHit()        -> logs only, NEVER locks or bans anybody
//   decoyFieldsIn()  -> always [] (a request is never treated as "tampered")
export async function trapHit(_db, tgId, kind, detail = '') {
  console.warn(`[trap ignored] user=${tgId} kind=${kind} ${String(detail).slice(0, 80)}`);
  return false;
}
export const decoyFieldsIn = () => [];
