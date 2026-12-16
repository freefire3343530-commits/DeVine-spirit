// FILE PATH: lib/spiritCfg.js
// ONE place for the Spirit shop + reward table ($Devine). Used by api/daily.js (buy / free spirit) and api/farm.js (reward claim).
// The Gram Edge Farm system now runs the Spirits: 5 Spirits = 5 farms, each pays a FIXED reward once per cycle.
//   price  = buy price in $Devine (0 = free plan)
//   reward = $Devine paid on every claim (always 100%: showering is only for fun and never changes it)
//   hours  = hours between two claims (each Spirit has its own timer)
// Keep this table in sync with SPIRIT_CFG in index.html (the app only uses it to show prices/timers; the SERVER pays).
export const SPIRIT_CFG = {
  leaf: { price: 0,     reward: 30,   hours: 2  },   // Spirit 1 (free)
  moon: { price: 500,   reward: 60,   hours: 4  },   // Spirit 2 Lunaling
  fire: { price: 1500,  reward: 150,  hours: 8  },   // Spirit 3 Emberling
  sun:  { price: 5000,  reward: 300,  hours: 12 },   // Spirit 4 Sunling
  star: { price: 15000, reward: 500,  hours: 24 },   // Spirit 5 Starling
};
export const SPIRIT_IDS = Object.keys(SPIRIT_CFG);

// true  = a Spirit is ready to claim right after it is claimed (free) / bought (same as Gram Edge Farm).
// false = the first cycle starts at that moment (old DeVine behaviour).
export const FIRST_CLAIM_READY = true;

// 📺 Which ad a Spirit's reward claim needs (the SERVER enforces it, the app only follows):
//   INT_SPIRITS  -> Adsgram INTERSTITIAL "init" ad (block int-60809), checked exactly like the small farms of Gram Edge Farm:
//                   signed token + 10 s timing + ad time sent by the app + cooldown + bot-pattern check (see api/farm.js).
//   all others   -> the big REWARDED ad (Adsgram block 60919 with S2S proof, or GigaPub).
// The 3 lower Spirits (Leaf, Moon, Fire) use interstitial ads; the 2 big Spirits (Sun, Star) use rewarded ads.
export const INT_SPIRITS = ['leaf', 'moon', 'fire'];
