/**
 * Duplicate design and name matches for the listing portal.
 * Accepts structured duplicateOf rows and the older duplicateCheck.match string.
 */

var REQ107_ID = 'REQ-107';
var REQ107_DUPLICATE_OF = [
  { name: 'Dark Smoke - Crystal', store: 'millioncases.com', url: 'https://millioncases.com/products/dark-smoke-crystal' },
  { name: 'Dark Smoke - Prisma', store: 'boldacc.co', url: 'https://boldacc.co/products/dark-smoke-prisma' },
  { name: 'Dark Smoke - Prisma', store: 'alphacases.in', url: 'https://alphacases.in/products/dark-smoke-prisma-3' }
];

function trim(value) {
  return String(value == null ? '' : value).trim();
}

function storeFromUrl(url) {
  try {
    return new URL(String(url || '')).hostname.replace(/^www\./i, '');
  } catch (e) {
    return '';
  }
}

function cleanUrl(url) {
  return trim(url).replace(/[),.;]+$/g, '');
}

function normalizeMatch(row) {
  if (row == null || row === '') return null;
  if (typeof row === 'string') {
    var parsed = parseMatchString(row);
    return parsed.length ? parsed[0] : null;
  }
  if (typeof row !== 'object' || Array.isArray(row)) return null;
  var name = trim(row.name || row.title || row.productTitle || row.match);
  var url = cleanUrl(row.url || row.link || row.href || '');
  var store = trim(row.store || row.website || '');
  if (!store && url) store = storeFromUrl(url);
  if (!name && !url) return null;
  return { name: name, store: store, url: url };
}

function parseMatchString(raw) {
  var text = trim(raw);
  if (!text) return [];
  var parts = text.split(/\n+|\s+\|\s+|\s*;\s*/).map(trim).filter(Boolean);
  var out = [];
  parts.forEach(function (part) {
    var nameUsed = /^Name already used(?: on ([^:]+))?:\s*(.+)$/i.exec(part);
    if (nameUsed) {
      var usedName = trim(nameUsed[2]);
      var usedUrl = '';
      var usedUrlMatch = /(https?:\/\/[^\s]+)/i.exec(usedName);
      if (usedUrlMatch) {
        usedUrl = cleanUrl(usedUrlMatch[1]);
        usedName = trim(usedName.replace(usedUrlMatch[1], '').replace(/[—–-]\s*$/, ''));
      }
      out.push({
        name: usedName,
        store: trim(nameUsed[1] || '') || storeFromUrl(usedUrl),
        url: usedUrl
      });
      return;
    }
    var dashed = /^(.*?)\s+[—–-]\s+(https?:\/\/\S+)\s*$/i.exec(part);
    if (dashed) {
      var dashUrl = cleanUrl(dashed[2]);
      out.push({ name: trim(dashed[1]), store: storeFromUrl(dashUrl), url: dashUrl });
      return;
    }
    var urlOnly = /^(https?:\/\/\S+)$/i.exec(part);
    if (urlOnly) {
      var onlyUrl = cleanUrl(urlOnly[1]);
      out.push({ name: '', store: storeFromUrl(onlyUrl), url: onlyUrl });
      return;
    }
    var embedded = /(https?:\/\/[^\s]+)/i.exec(part);
    if (embedded) {
      var found = cleanUrl(embedded[1]);
      var leftover = trim(part.replace(embedded[1], '').replace(/[—–-]\s*$/, ''));
      out.push({ name: leftover, store: storeFromUrl(found), url: found });
      return;
    }
    out.push({ name: part, store: '', url: '' });
  });
  return out;
}

function normalizeDuplicateOf(value) {
  var list = [];
  if (Array.isArray(value)) {
    value.forEach(function (row) {
      var item = normalizeMatch(row);
      if (item) list.push(item);
    });
  } else if (typeof value === 'string' && trim(value)) {
    list = parseMatchString(value);
  } else if (value && typeof value === 'object') {
    var one = normalizeMatch(value);
    if (one) list.push(one);
  }
  return list;
}

function uniqueNames(matches) {
  var seen = {};
  var names = [];
  (matches || []).forEach(function (row) {
    var name = trim(row && row.name);
    if (!name) return;
    var key = name.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    names.push(name);
  });
  return names;
}

function issueCategoryOf(request) {
  return trim(request && request.issueCategory).toLowerCase();
}

function duplicateStatusOf(request) {
  var check = request && request.duplicateCheck;
  if (!check || typeof check !== 'object') return '';
  return trim(check.status).toLowerCase();
}

function isNameDuplicate(request) {
  if (!request) return false;
  var cat = issueCategoryOf(request);
  if (cat === 'duplicate name' || cat.indexOf('duplicate name') >= 0 || cat.indexOf('name already used') >= 0) return true;
  var status = duplicateStatusOf(request);
  if (status === 'name' || status === 'name_duplicate' || status === 'duplicate_name') return true;
  var match = request.duplicateCheck && typeof request.duplicateCheck === 'object' ? trim(request.duplicateCheck.match) : '';
  if (/^name already used/i.test(match)) return true;
  if (request.nameDuplicate) return true;
  return false;
}

function isDesignDuplicate(request) {
  if (!request) return false;
  var cat = issueCategoryOf(request);
  if (cat === 'duplicate design' || cat.indexOf('duplicate design') >= 0) return true;
  if (duplicateStatusOf(request) === 'duplicate' && !isNameDuplicate(request)) return true;
  if (normalizeDuplicateOf(request.duplicateOf).length && !isNameDuplicate(request)) return true;
  return false;
}

function resolveDuplicateOf(request) {
  if (!request) return [];
  var structured = normalizeDuplicateOf(request.duplicateOf);
  if (structured.length) return structured;
  var check = request.duplicateCheck;
  if (check && typeof check === 'object') {
    var fromMatches = normalizeDuplicateOf(check.matches || check.duplicateOf);
    if (fromMatches.length) return fromMatches;
    var fromMatch = parseMatchString(check.match);
    if (fromMatch.length) return fromMatch;
  }
  if (request.nameDuplicate) {
    var named = normalizeDuplicateOf(request.nameDuplicate);
    if (named.length) return named;
  }
  return [];
}

function req107HasKnownMatches(matches) {
  var urls = {};
  (matches || []).forEach(function (row) {
    if (row && row.url) urls[String(row.url).replace(/\/+$/, '').toLowerCase()] = true;
  });
  return REQ107_DUPLICATE_OF.every(function (row) {
    return urls[row.url.replace(/\/+$/, '').toLowerCase()];
  });
}

function applyKnownBackfill(request) {
  if (!request || String(request.id) !== REQ107_ID) return false;
  var current = normalizeDuplicateOf(request.duplicateOf);
  if (req107HasKnownMatches(current)) return false;
  request.duplicateOf = REQ107_DUPLICATE_OF.map(function (row) {
    return { name: row.name, store: row.store, url: row.url };
  });
  return true;
}

function applyDuplicateFields(request) {
  var req = request && typeof request === 'object' ? request : {};
  var resolved = resolveDuplicateOf(req);
  if (resolved.length) req.duplicateOf = resolved;
  else if (req.duplicateOf == null || req.duplicateOf === '') delete req.duplicateOf;
  else req.duplicateOf = normalizeDuplicateOf(req.duplicateOf);
  applyKnownBackfill(req);
  if (Array.isArray(req.duplicateOf) && !req.duplicateOf.length) delete req.duplicateOf;
  return req;
}

module.exports = {
  REQ107_ID: REQ107_ID,
  REQ107_DUPLICATE_OF: REQ107_DUPLICATE_OF,
  storeFromUrl: storeFromUrl,
  normalizeMatch: normalizeMatch,
  parseMatchString: parseMatchString,
  normalizeDuplicateOf: normalizeDuplicateOf,
  uniqueNames: uniqueNames,
  isNameDuplicate: isNameDuplicate,
  isDesignDuplicate: isDesignDuplicate,
  resolveDuplicateOf: resolveDuplicateOf,
  applyKnownBackfill: applyKnownBackfill,
  applyDuplicateFields: applyDuplicateFields
};
