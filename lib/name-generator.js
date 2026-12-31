/**
 * Premium two-word design names for the listing portal.
 * Names come from curated English word lists. No paid AI is used.
 */

var names = require('./name-index');

var FIRST_WORDS = [
  'Amber', 'Ivory', 'Velvet', 'Satin', 'Silk', 'Pearl', 'Opal', 'Jade', 'Coral',
  'Maple', 'Cedar', 'Willow', 'Hazel', 'Olive', 'Saffron', 'Copper', 'Bronze',
  'Marble', 'Linen', 'Honey', 'Cocoa', 'Mocha', 'Almond', 'Vanilla', 'Cinder',
  'Ember', 'Frost', 'Misty', 'Lunar', 'Solar', 'Arctic', 'Nordic', 'Coastal',
  'Meadow', 'Golden', 'Silver', 'Quiet', 'Gentle', 'Noble', 'Calm', 'Soft',
  'Pale', 'Deep', 'Bright', 'Warm', 'Still', 'Hidden', 'Distant', 'Silent',
  'Lucid', 'Vivid', 'Mellow', 'Serene', 'Radiant', 'Polished', 'Gilded',
  'Painted', 'Woven', 'Dusky', 'Twilight', 'Autumn', 'Winter', 'Summer',
  'Spring', 'Morning', 'Evening', 'Northern', 'Southern', 'Eastern', 'Western',
  'River', 'Ocean', 'Forest', 'Garden', 'Cloud', 'Dawn', 'Dusk', 'Moonlit',
  'Starlit', 'Sunlit', 'Hazy', 'Muted', 'Sheer', 'Fine', 'Pure', 'Clear'
];

var SECOND_WORDS = [
  'Bloom', 'Dusk', 'Dawn', 'Tide', 'Vale', 'Grove', 'Hollow', 'Ridge', 'Peak',
  'Shore', 'Bay', 'Cove', 'Field', 'Meadow', 'Garden', 'Orchard', 'Harbor',
  'Haven', 'Nest', 'Wing', 'Feather', 'Petal', 'Blossom', 'Leaf', 'Fern',
  'Moss', 'Stone', 'Pebble', 'Brook', 'Stream', 'Rain', 'Snow', 'Light',
  'Glow', 'Gleam', 'Shine', 'Haze', 'Veil', 'Shade', 'Echo', 'Song', 'Note',
  'Chord', 'Muse', 'Tale', 'Dream', 'Wish', 'Grace', 'Charm', 'Rest', 'Path',
  'Trail', 'Gate', 'Arch', 'Bridge', 'Lantern', 'Candle', 'Spark', 'Flame',
  'Halo', 'Aura', 'Drift', 'Breeze', 'Whisper', 'Murmur', 'Hour', 'Moment',
  'Season', 'Horizon', 'Skyline', 'Outline', 'Pattern', 'Motif', 'Canvas',
  'Sketch', 'Study', 'Form', 'Line', 'Curve', 'Arc', 'Fold', 'Pleat',
  'Thread', 'Weave', 'Linen', 'Silk', 'Pearl', 'Amber', 'Ivory'
];

var BLOCKED_WORDS = {
  apple: true, samsung: true, google: true, amazon: true, nike: true, adidas: true,
  gucci: true, chanel: true, dior: true, prada: true, louis: true, vuitton: true,
  sony: true, disney: true, marvel: true, pokemon: true, barbie: true, lego: true,
  rolex: true, cartier: true, tiffany: true, hermes: true, burberry: true,
  versace: true, armani: true, zara: true, supreme: true, iphone: true, galaxy: true,
  pixel: true, tesla: true, microsoft: true, meta: true, facebook: true, instagram: true,
  youtube: true, netflix: true, spotify: true, starbucks: true, mcdonalds: true,
  taylor: true, swift: true, beyonce: true, rihanna: true, zendaya: true, drake: true,
  bieber: true, kardashian: true, jenner: true, messi: true, ronaldo: true,
  boldacc: true, alphacases: true, prettyplz: true, million: true, millions: true,
  millionskart: true, peeperly: true, casedekho: true, zopoxo: true, shopify: true,
  crystal: true, glaze: true, lumea: true, spectra: true, prisma: true, fusion: true,
  vogue: true, regalia: true, patina: true, signature: true, case: true, cover: true, series: true, shell: true
};

function titleCaseWord(word) {
  var text = String(word || '').trim().toLowerCase();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function compactNameKey(value) {
  return names.normalizeDesignName(value).replace(/\s+/g, '');
}

function looseNameKey(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isBlockedWord(word) {
  return !!BLOCKED_WORDS[String(word || '').toLowerCase()];
}

function formatGeneratedName(first, second) {
  return titleCaseWord(first) + ' ' + titleCaseWord(second);
}

function candidateNames() {
  var out = [];
  var seen = {};
  for (var i = 0; i < FIRST_WORDS.length; i++) {
    for (var j = 0; j < SECOND_WORDS.length; j++) {
      var first = FIRST_WORDS[i];
      var second = SECOND_WORDS[j];
      if (!first || !second) continue;
      if (first.toLowerCase() === second.toLowerCase()) continue;
      if (isBlockedWord(first) || isBlockedWord(second)) continue;
      var name = formatGeneratedName(first, second);
      var key = compactNameKey(name);
      if (!key || seen[key]) continue;
      seen[key] = true;
      out.push(name);
    }
  }
  return out;
}

var ALL_CANDIDATES = candidateNames();

function shuffle(list, randomFn) {
  var next = (list || []).slice();
  var rand = typeof randomFn === 'function' ? randomFn : Math.random;
  for (var i = next.length - 1; i > 0; i--) {
    var j = Math.floor(rand() * (i + 1));
    var tmp = next[i];
    next[i] = next[j];
    next[j] = tmp;
  }
  return next;
}

function collectTakenKeys(options) {
  var opts = options || {};
  var taken = {};
  function add(value) {
    var compact = compactNameKey(value);
    var loose = looseNameKey(value);
    var normalized = names.normalizeDesignName(value);
    if (compact) taken[compact] = true;
    if (loose) taken['loose:' + loose] = true;
    if (normalized) taken['norm:' + normalized] = true;
  }
  (opts.requests || []).forEach(function (row) {
    if (!row) return;
    if (opts.excludeId && String(row.id) === String(opts.excludeId)) return;
    if (row.designName) add(row.designName);
    if (row.productTitle) add(row.productTitle);
  });
  (opts.extraNames || []).forEach(add);
  (opts.reservedNames || []).forEach(add);
  (opts.usedNames || []).forEach(add);
  (opts.excludeNames || []).forEach(add);
  var index = opts.index;
  if (index && index.byKey) {
    Object.keys(index.byKey).forEach(function (key) {
      if (key) taken['norm:' + key] = true;
      var compact = String(key || '').replace(/\s+/g, '');
      if (compact) taken[compact] = true;
      var hits = index.byKey[key] || [];
      hits.forEach(function (hit) {
        if (hit && hit.title) add(hit.title);
      });
    });
  }
  return taken;
}

function nameIsTaken(name, taken) {
  var compact = compactNameKey(name);
  var loose = looseNameKey(name);
  var normalized = names.normalizeDesignName(name);
  if (compact && taken[compact]) return true;
  if (loose && taken['loose:' + loose]) return true;
  if (normalized && taken['norm:' + normalized]) return true;
  return false;
}

function isGeneratedName(name) {
  var parts = String(name || '').trim().split(/\s+/);
  if (parts.length !== 2) return false;
  var first = titleCaseWord(parts[0]);
  var second = titleCaseWord(parts[1]);
  return FIRST_WORDS.indexOf(first) >= 0 && SECOND_WORDS.indexOf(second) >= 0 && first.toLowerCase() !== second.toLowerCase();
}

function suggestUniqueName(options) {
  var opts = options || {};
  var taken = collectTakenKeys(opts);
  var pool = shuffle(ALL_CANDIDATES, opts.random);
  for (var i = 0; i < pool.length; i++) {
    if (!nameIsTaken(pool[i], taken)) return pool[i];
  }
  return '';
}

module.exports = {
  FIRST_WORDS: FIRST_WORDS,
  SECOND_WORDS: SECOND_WORDS,
  BLOCKED_WORDS: BLOCKED_WORDS,
  ALL_CANDIDATES: ALL_CANDIDATES,
  compactNameKey: compactNameKey,
  looseNameKey: looseNameKey,
  formatGeneratedName: formatGeneratedName,
  candidateNames: candidateNames,
  collectTakenKeys: collectTakenKeys,
  nameIsTaken: nameIsTaken,
  isGeneratedName: isGeneratedName,
  suggestUniqueName: suggestUniqueName
};
