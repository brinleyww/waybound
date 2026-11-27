// Invented town names. Every name is a coined stem plus an ending that hints at where the town
// stands (coast, river, lake, hills, woods, open country); each climate has its own sound.

import { CLIMATE, rngInt, rngFloat } from '../core/index.js';

/** Where a town stands, most specific first. */
export const SETTING = Object.freeze({ COAST: 0, RIVER: 1, LAKE: 2, HILLS: 3, WOODS: 4, PLAIN: 5 });

const TEMPERATE = {
  stems: [
    'Aldren', 'Brennoc', 'Corvin', 'Duskel', 'Elvarn', 'Fennic', 'Garrin', 'Hesk', 'Ivrel', 'Jorn', 'Kest', 'Lornic',
    'Mirr', 'Nethra', 'Osk', 'Pellam', 'Quarric', 'Ruskel', 'Sorvin', 'Tarvid', 'Ulvric', 'Vesp', 'Wendrel', 'Yarven',
    'Zellic', 'Arnet', 'Brask', 'Caldor', 'Dornic', 'Eskar', 'Farvel', 'Grimel', 'Hollek', 'Ister', 'Kellen',
    'Marrel', 'Nyth', 'Orrin', 'Pennark', 'Ravik', 'Sedgel', 'Thorrin', 'Umbrin', 'Varn', 'Wickel', 'Thistel',
    'Bramor', 'Cindrel', 'Dappen', 'Emble',
  ],
  ends: [
    ['haven', 'mouth', 'hythe', 'strand', 'quay'],
    ['ford', 'brook', 'bridge', 'wath', 'bourne'],
    ['mere', 'water', 'pool', 'holm'],
    ['fell', 'wold', 'combe', 'crag', 'tor'],
    ['holt', 'shaw', 'hurst', 'grove', 'wood'],
    ['wick', 'moor', 'stead', 'dale', 'thorpe', 'gate', 'cross', 'field', 'by', 'ham'],
  ],
  join: '',
};

const ARID = {
  stems: [
    'Azm', 'Bask', 'Dhar', 'Esh', 'Farr', 'Ghal', 'Hazr', 'Isk', 'Jabr', 'Khar', 'Lazu', 'Mesq', 'Nazr', 'Orum',
    'Qad', 'Rask', 'Sahr', 'Tamr', 'Uzm', 'Vash', 'Yezr', 'Zahr', 'Amz', 'Barq', 'Dzel', 'Ferr', 'Gomr', 'Hirz',
    'Jund', 'Kelb', 'Lurz', 'Mozr', 'Nubr', 'Oxar', 'Pazh', 'Qirn', 'Ruzb', 'Sindr', 'Tolq', 'Zerv',
  ],
  ends: [
    ['ara', 'amar', 'esha', 'ouna'],
    ['adi', 'awan', 'ehr', 'oud'],
    ['aya', 'ezan', 'ima'],
    ['azar', 'akar', 'ebel', 'orra'],
    ['asha', 'emet', 'ilan'],
    ['an', 'ir', 'um', 'ett', 'oun', 'esh', 'ad', 'abar', 'iz', 'ak'],
  ],
  join: '',
};

const TROPICAL = {
  stems: [
    'Ama', 'Bala', 'Coro', 'Deni', 'Eku', 'Fano', 'Gali', 'Hiri', 'Ipo', 'Jaru', 'Kalo', 'Luma', 'Mako', 'Nalu',
    'Oro', 'Pali', 'Rumi', 'Sava', 'Tiko', 'Ulu', 'Vana', 'Wairo', 'Xoco', 'Yara', 'Zamo', 'Abu', 'Beko', 'Cumi',
    'Dolo', 'Emba', 'Fiju', 'Goma', 'Hulo', 'Iza', 'Koto', 'Lani', 'Miro', 'Noka', 'Opa', 'Puno',
  ],
  ends: [
    ['mar', 'porto', 'baia', 'nui'],
    ['rio', 'wai', 'ribe', 'guara'],
    ['lago', 'loa', 'tika'],
    ['monte', 'pico', 'cumbe', 'tepu'],
    ['selva', 'mata', 'bosco'],
    ['pora', 'tica', 'mba', 'hari', 'vera', 'taka', 'lu', 'ni', 'ra', 'nga'],
  ],
  join: '',
};

const SETS = { [CLIMATE.TEMPERATE]: TEMPERATE, [CLIMATE.ARID]: ARID, [CLIMATE.TROPICAL]: TROPICAL };

// Real places these tables can spell (or could before their stems were changed). Never handed out.
export const REAL_NAMES = new Set([
  'yarrowford', 'cinderford', 'farlow', 'garrowby', 'hollinwood', 'tarnby', 'elmerby', 'marrowby', 'netherby',
  'kestby', 'lornby', 'wendham', 'ulverston', 'sedgefield', 'kesteven', 'ruskington', 'brennham', 'osk',
  'kharan', 'dharan', 'nazran', 'zahran', 'qadir', 'azmir', 'kharak', 'farrah', 'iskan', 'jundan',
  'balanga', 'ipora', 'gomara', 'amani', 'lumani', 'tikora', 'kalomo', 'palira', 'deniz', 'corora', 'yarani',
  'mirora', 'kotora', 'savana', 'ulunga', 'opalu', 'balani', 'emban', 'hiriya', 'nalura', 'zamora', 'oropora',
]);

function compose(set, stem, end) {
  // Avoid a doubled letter at the seam ("Fenn" + "ness") and a vowel pile-up ("Ama" + "ara").
  const last = stem[stem.length - 1].toLowerCase(), first = end[0];
  const vowel = (c) => 'aeiou'.includes(c);
  let s = stem;
  if (last === first || (vowel(last) && vowel(first))) s = stem.slice(0, -1);
  if (s.length < 2) s = stem;
  return s + set.join + end;
}

/**
 * A name not yet in `used` (a Set of lower-case names, updated here).
 * @param {object} rng forked generator @param {number} climate CLIMATE @param {number} setting SETTING
 * @param {Set<string>} used
 */
export function townName(rng, climate, setting, used) {
  const set = SETS[climate] || TEMPERATE;
  for (let tries = 0; tries < 200; tries++) {
    // Mostly an ending that fits the place, sometimes a neutral one; after many clashes anything goes.
    const group = tries < 60 && rngFloat(rng) < 0.7 ? setting : tries < 120 ? SETTING.PLAIN : rngInt(rng, set.ends.length);
    const ends = set.ends[group] || set.ends[SETTING.PLAIN];
    const name = compose(set, set.stems[rngInt(rng, set.stems.length)], ends[rngInt(rng, ends.length)]);
    const key = name.toLowerCase();
    if (used.has(key) || REAL_NAMES.has(key)) continue;
    used.add(key);
    return name;
  }
  // Every combination is taken (only possible with absurd town counts): number the last resort.
  for (let n = 2; ; n++) {
    const name = compose(set, set.stems[n % set.stems.length], set.ends[SETTING.PLAIN][0]) + ' ' + n;
    if (!used.has(name.toLowerCase())) { used.add(name.toLowerCase()); return name; }
  }
}
