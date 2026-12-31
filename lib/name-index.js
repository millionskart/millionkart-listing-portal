/**
 * Design-name uniqueness for the listing portal.
 * Names are compared after lowercasing and stripping case/cover, shell words, and punctuation.
 */

var TITLE_STORES = [
  'boldacc.co',
  'alphacases.in',
  'prettyplz.in',
  'millioncases.com',
  'casedekho.com',
  'peeperly.in'
];

var SHELL_PHRASES = [
  'anti yellow clear case',
  'anti-yellow clear case',
  'patina leather series',
  'pastel pop series',
  'mirror muse series',
  'metallic series',
  'minimal series',
  'shadow series',
  'rainbow series',
  'phantom series',
  'patina series',
  'glaze series',
  'cloud series',
  'spectra series',
  'spectra',
  'prisma',
  'fusion',
  'vogue',
  'regalia',
  'crystal',
  'glaze',
  'lumea',
  'signature'
];

var STOP_WORDS = { case: true, cover: true, series: true, shell: true };

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function stripShellSuffix(title) {
  var value = String(title || '').trim();
  var idx = value.lastIndexOf(' - ');
  if (idx <= 0) return value;
  return value.slice(0, idx).trim() || value;
}

function normalizeDesignName(value) {
  var text = stripShellSuffix(value).toLowerCase();
  text = text.replace(/&/g, ' and ');
  text = text.replace(/[^a-z0-9]+/g, ' ').trim();
  if (!text) return '';
  SHELL_PHRASES.forEach(function (phrase) {
    var needle = phrase.replace(/[^a-z0-9]+/g, ' ').trim();
    if (!needle) return;
    text = (' ' + text + ' ').replace(new RegExp(' ' + needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' ', 'g'), ' ').trim();
  });
  var tokens = text.split(/\s+/).filter(function (word) {
    return word && !STOP_WORDS[word];
  });
  var key = tokens.join(' ').trim();
  if (key) return key;
  return String(stripShellSuffix(value) || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function namesMatch(a, b) {
  var left = normalizeDesignName(a);
  var right = normalizeDesignName(b);
  return !!(left && right && left === right);
}

function requestNames(request) {
  var names = [];
  if (!request) return names;
  if (request.designName) names.push(String(request.designName));
  if (request.productTitle) names.push(String(request.productTitle));
  return names;
}

function findPortalDuplicate(name, requests, excludeId) {
  var key = normalizeDesignName(name);
  if (!key) return null;
  var skip = excludeId == null ? '' : String(excludeId);
  for (var i = 0; i < (requests || []).length; i++) {
    var row = requests[i];
    if (!row) continue;
    if (skip && String(row.id) === skip) continue;
    var labels = requestNames(row);
    for (var j = 0; j < labels.length; j++) {
      if (normalizeDesignName(labels[j]) === key) {
        return {
          source: 'portal',
          store: row.store || '',
          title: labels[j],
          requestId: row.id || '',
          message: 'Name already used on a portal request: ' + labels[j]
        };
      }
    }
  }
  return null;
}

function findStoreDuplicate(name, index) {
  var key = normalizeDesignName(name);
  if (!key || !index || !index.byKey) return null;
  var hits = index.byKey[key];
  if (!hits || !hits.length) return null;
  var hit = hits[0];
  return {
    source: 'store',
    store: hit.store || '',
    title: hit.title || '',
    message: 'Name already used on ' + (hit.store || 'a store') + ': ' + (hit.title || name)
  };
}

function findDuplicateName(name, options) {
  var opts = options || {};
  var portalHit = findPortalDuplicate(name, opts.requests, opts.excludeId);
  if (portalHit) return portalHit;
  return findStoreDuplicate(name, opts.index);
}

function emptyIndex() {
  return { updatedAt: '', byKey: {}, stores: {}, titleCount: 0 };
}

function addTitle(index, store, title) {
  var key = normalizeDesignName(title);
  if (!key) return;
  if (!index.byKey[key]) index.byKey[key] = [];
  var list = index.byKey[key];
  for (var i = 0; i < list.length; i++) {
    if (list[i].store === store && list[i].title === title) return;
  }
  list.push({ store: store, title: title });
  index.titleCount = (index.titleCount || 0) + 1;
}

async function fetchJson(url, fetchImpl) {
  var fetchFn = fetchImpl || fetch;
  var lastError = null;
  for (var attempt = 0; attempt < 5; attempt++) {
    try {
      var res = await fetchFn(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'MillionsListingPortal/1.0' }
      });
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error('Store catalog returned ' + res.status);
        await sleep(400 * Math.pow(2, attempt));
        continue;
      }
      if (!res.ok) throw new Error('Store catalog returned ' + res.status);
      return await res.json();
    } catch (err) {
      lastError = err;
      await sleep(400 * Math.pow(2, attempt));
    }
  }
  throw lastError || new Error('Could not read the store catalog.');
}

async function fetchStoreTitles(store, fetchImpl) {
  var titles = [];
  for (var page = 1; page <= 80; page++) {
    var url = 'https://' + store + '/products.json?limit=250&page=' + page;
    var data = await fetchJson(url, fetchImpl);
    var products = data && Array.isArray(data.products) ? data.products : [];
    if (!products.length) break;
    products.forEach(function (product) {
      var title = product && product.title ? String(product.title).trim() : '';
      if (title) titles.push(title);
    });
    /* Keep going until a page is empty, as specified. A short page is not always the last one. */
  }
  return titles;
}

async function buildTitleIndex(fetchImpl) {
  var index = emptyIndex();
  index.updatedAt = new Date().toISOString();
  for (var i = 0; i < TITLE_STORES.length; i++) {
    var store = TITLE_STORES[i];
    try {
      var titles = await fetchStoreTitles(store, fetchImpl);
      index.stores[store] = titles.length;
      titles.forEach(function (title) { addTitle(index, store, title); });
    } catch (err) {
      index.stores[store] = { error: String(err && err.message ? err.message : err) };
    }
  }
  return index;
}

function indexIsFresh(index, maxAgeMs) {
  if (!index || !index.updatedAt || !index.byKey) return false;
  var age = Date.now() - new Date(index.updatedAt).getTime();
  return isFinite(age) && age >= 0 && age < (maxAgeMs || 6 * 60 * 60 * 1000);
}

module.exports = {
  TITLE_STORES: TITLE_STORES,
  stripShellSuffix: stripShellSuffix,
  normalizeDesignName: normalizeDesignName,
  namesMatch: namesMatch,
  findPortalDuplicate: findPortalDuplicate,
  findStoreDuplicate: findStoreDuplicate,
  findDuplicateName: findDuplicateName,
  emptyIndex: emptyIndex,
  addTitle: addTitle,
  fetchStoreTitles: fetchStoreTitles,
  buildTitleIndex: buildTitleIndex,
  indexIsFresh: indexIsFresh
};
