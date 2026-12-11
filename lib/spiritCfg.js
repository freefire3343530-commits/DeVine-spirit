// FILE PATH: lib/spiritCfg.js
// ONE place for the Spirit shop + reward table ($Devine). Used by api/daily.js (buy / free spirit) and api/farm.js (reward claim).
// The Gram Edge Farm system now runs the Spirits: 5 Spirits = 5 farms, each pays a FIXED reward once per cycle.
//   price  = buy price in $Devine (0 = free plan)
//   reward = $Devine paid on every claim (always 100%: showering is only for fun and never changes it)
//   hours  = hours between two claims (each Spirit has its own timer)
// Keep this table in sync with SPIRIT_CFG in index.html (the app only uses it to show prices/timers; the SERVER pays).
export const SPIRIT_CFG = {
  leaf: { price: 0,     reward: 60,   hours: 2  },   // Spirit 1 (free)
  moon: { price: 500,   reward: 100,  hours: 4  },   // Spirit 2 Lunaling
  fire: { price: 1500,  reward: 500,  hours: 8  },   // Spirit 3 Emberling
  sun:  { price: 5000,  reward: 700,  hours: 12 },   // Spirit 4 Sunling
  star: { price: 15000, reward: 1000, hours: 24 },   // Spirit 5 Starling
};
export const SPIRIT_IDS = Object.keys(SPIRIT_CFG);

// true  = a Spirit is ready to claim right after it is claimed (free) / bought (same as Gram Edge Farm).
// false = the first cycle starts at that moment (old DeVine behaviour).
export const FIRST_CLAIM_READY = true;

// 📺 Which ad a Spirit's reward claim needs (the SERVER enforces it, the app only follows):
//   INT_SPIRITS  -> Adsgram INTERSTITIAL ad (block int-60809). No timer, no watch-time rule, no bot-pattern lock: the Spirit's own
//                   cycle timer already allows only ONE claim per cycle, so there is nothing to farm.
//   all others   -> the big REWARDED ad (Adsgram block 60919 with S2S proof, or GigaPub).
// The 3 lower Spirits (Leaf, Moon, Fire) use interstitial ads; the 2 big Spirits (Sun, Star) use rewarded ads.
export const INT_SPIRITS = ['leaf', 'moon', 'fire'];
