/**
 * Millions Listing Portal — shared Vercel Blob API
 *
 * GET  /api/portal  -> current shared queue + activity log (auth required)
 * POST /api/portal  -> login | logout | upsertRequest | upsertTraining | replaceState | clearAll
 * PUT  /api/portal  -> same mutations, used when a listing changes status
 *
 * Photos sent as data URLs are stored as their own blobs under portal/images/.
 * No passwords, API keys, or tokens belong in this file.
 */

const crypto = require('crypto');
const { list, put, get, del } = require('@vercel/blob');
const names = require('../lib/name-index');

/* Data files. The Blob store is public, so each file is stored under an unguessable name (see secretPath). */
const STATE_FILE = 'portal/state';
const ACTIVITY_FILE = 'portal/activity-log';
const ATTEMPTS_FILE = 'portal/login-attempts';
const TITLE_INDEX_FILE = 'portal/title-index';
const IMAGE_PREFIX = 'portal/images/';
const TITLE_INDEX_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const THUMB_LIMIT = 150 * 1024;
const ACTIVITY_CAP = 20000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const BOT_ACTOR_NAME = 'TL - Listing (bot)';
const CORS_HEADERS = 'Content-Type, Authorization, x-portal-key';

function nowIso() {
  return new Date().toISOString();
}

function emptyState() {
  return { requests: [], trainingLog: [], updatedAt: nowIso() };
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    if (req.body && typeof req.body === 'object') {
      resolve(req.body);
      return;
    }
    if (typeof req.body === 'string') {
      try { resolve(JSON.parse(req.body || '{}')); } catch (e) { reject(new Error('Request body must be JSON.')); }
      return;
    }
    var chunks = [];
    var size = 0;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request is too large. Please use a smaller photo.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      var raw = Buffer.concat(chunks).toString('utf8') || '{}';
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Request body must be JSON.')); }
    });
    req.on('error', reject);
  });
}

function headerValue(req, name) {
  var headers = req.headers || {};
  var value = headers[name] || headers[name.toLowerCase()] || '';
  if (Array.isArray(value)) value = value[0];
  return String(value || '');
}

function clientIp(req) {
  var forwarded = headerValue(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  var real = headerValue(req, 'x-real-ip');
  if (real) return real.trim();
  return (req.socket && req.socket.remoteAddress) || '';
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function timingSafeEqualText(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function b64urlEncode(value) {
  var buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(value) {
  var str = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

function sessionKey() {
  return String(process.env.PORTAL_PASSCODE || '') + ':session';
}

function signToken(name) {
  var payload = b64urlEncode(JSON.stringify({ name: name, iat: Date.now() }));
  var sig = crypto.createHmac('sha256', sessionKey()).update(payload).digest();
  return payload + '.' + b64urlEncode(sig);
}

function readToken(token) {
  var raw = String(token || '');
  var parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  var expected = crypto.createHmac('sha256', sessionKey()).update(parts[0]).digest();
  var given;
  try { given = b64urlDecode(parts[1]); } catch (e) { return null; }
  if (given.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(given, expected)) return null;
  var parsed;
  try { parsed = JSON.parse(b64urlDecode(parts[0]).toString('utf8')); } catch (e) { return null; }
  var name = String(parsed && parsed.name || '').trim();
  var iat = Number(parsed && parsed.iat);
  if (name.length < 2 || name.length > 40) return null;
  if (!isFinite(iat) || iat <= 0) return null;
  if (Date.now() - iat > TOKEN_TTL_MS) return null;
  if (iat - Date.now() > 5 * 60 * 1000) return null;
  return { name: name, iat: iat, kind: 'user' };
}

function readBearer(req) {
  var header = headerValue(req, 'authorization');
  var m = /^Bearer\s+(\S+)$/i.exec(header);
  return m ? m[1] : '';
}

function authenticate(req) {
  var passcode = process.env.PORTAL_PASSCODE;
  if (passcode) {
    var token = readBearer(req);
    if (token) {
      var session = readToken(token);
      if (session) return session;
    }
  }
  var botKey = process.env.PORTAL_BOT_KEY;
  var givenKey = headerValue(req, 'x-portal-key');
  if (botKey && givenKey && timingSafeEqualText(givenKey, botKey)) {
    return { name: BOT_ACTOR_NAME, kind: 'bot' };
  }
  return null;
}

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function validName(name) {
  return name.length >= 2 && name.length <= 40;
}

function parseDataUrl(value) {
  var m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(value || ''));
  if (!m) return null;
  return { contentType: m[1].toLowerCase(), buffer: Buffer.from(m[2].replace(/\s+/g, ''), 'base64') };
}

function extFor(contentType) {
  if (contentType.indexOf('png') >= 0) return 'png';
  if (contentType.indexOf('webp') >= 0) return 'webp';
  if (contentType.indexOf('gif') >= 0) return 'gif';
  return 'jpg';
}

async function uploadDataUrl(dataUrl, pathnameBase) {
  var parsed = parseDataUrl(dataUrl);
  if (!parsed) return dataUrl;
  var pathname = pathnameBase + '.' + extFor(parsed.contentType);
  var blob = await put(pathname, parsed.buffer, {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: parsed.contentType
  });
  return blob.url;
}

async function persistRequestImages(request) {
  var req = Object.assign({}, request || {});
  var id = String(req.id || 'request').replace(/[^A-Za-z0-9_-]/g, '') || 'request';
  var urls = Array.isArray(req.imageUrls) ? req.imageUrls.slice() : [];
  for (var i = 0; i < urls.length; i++) {
    if (parseDataUrl(urls[i])) {
      urls[i] = await uploadDataUrl(urls[i], IMAGE_PREFIX + id + '-' + i);
    }
  }
  req.imageUrls = urls;
  if (parseDataUrl(req.thumbnail)) {
    req.thumbnail = await uploadDataUrl(req.thumbnail, IMAGE_PREFIX + id + '-thumb');
  } else if (!req.thumbnail && urls.length) {
    req.thumbnail = urls[0];
  }
  if (typeof req.thumbnail === 'string' && req.thumbnail.length > THUMB_LIMIT && parseDataUrl(req.thumbnail)) {
    req.thumbnail = await uploadDataUrl(req.thumbnail, IMAGE_PREFIX + id + '-thumb');
  }
  return req;
}

function secretPath(file) {
  var secret = process.env.BLOB_READ_WRITE_TOKEN || process.env.PORTAL_BOT_KEY || '';
  if (!secret) return file + '.json';
  return file + '-' + crypto.createHmac('sha256', secret).update(file).digest('hex').slice(0, 40) + '.json';
}

/* Finds a data file by its pattern, so it is still found if the secret behind its name is ever changed. */
async function findFiles(file) {
  var listed = await list({ prefix: file });
  var blobs = listed && listed.blobs ? listed.blobs : [];
  var wanted = secretPath(file);
  var secretName = /^-[0-9a-f]{40}\.json$/;
  var current = null;
  var legacy = null;
  blobs.forEach(function (blob) {
    if (blob.pathname === file + '.json') { legacy = blob; return; }
    if (!secretName.test(blob.pathname.slice(file.length))) return;
    if (!current || blob.pathname === wanted || (current.pathname !== wanted && new Date(blob.uploadedAt) > new Date(current.uploadedAt))) current = blob;
  });
  if (wanted === file + '.json') { current = current || legacy; legacy = null; }
  return { current: current, legacy: legacy };
}

async function readBlobText(blob, fallbackPath) {
  try {
    var res = await fetch(blob.url + (blob.url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
    if (res.ok) return await res.text();
  } catch (e) {}
  var got = await get(blob.pathname || fallbackPath, { access: 'public', useCache: false });
  if (!got || !got.stream) throw new Error('Could not read the shared portal data.');
  var reader = got.stream.getReader();
  var chunks = [];
  while (true) {
    var step = await reader.read();
    if (step.done) break;
    chunks.push(Buffer.from(step.value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(blob) {
  var text = await readBlobText(blob, blob.pathname);
  try {
    return JSON.parse(text);
  } catch (e) {
    /* Never treat an unreadable file as empty: the next save would then wipe the real list. */
    throw new Error('Could not read the shared portal data. Nothing was changed. Please try again.');
  }
}

/* Moves a data file from its old, guessable name. The old file is deleted only after the new copy is confirmed. */
async function moveLegacyFile(file, found, addMissing) {
  var old = await readJson(found.legacy);
  if (!found.current) {
    var text = JSON.stringify(old);
    await put(secretPath(file), text, { access: 'public', addRandomSuffix: false, allowOverwrite: false, contentType: 'application/json' });
    var copy = (await findFiles(file)).current;
    if (!copy || JSON.stringify(await readJson(copy)) !== text) throw new Error('Could not confirm the copied portal data.');
  } else if (addMissing) {
    var merged = addMissing(await readJson(found.current), old);
    if (merged) {
      await saveJsonBlob({ pathname: found.current.pathname, etag: found.current.etag, exists: true }, merged);
      var saved = (await findFiles(file)).current;
      if (!saved || addMissing(await readJson(saved), old)) throw new Error('Could not confirm the merged portal data.');
    }
  }
  await del(found.legacy.url, found.legacy.etag ? { ifMatch: found.legacy.etag } : undefined);
}

async function loadJsonBlob(file, fallback, addMissing) {
  var found = await findFiles(file);
  for (var attempt = 0; found.legacy && attempt < 2; attempt++) {
    try {
      await moveLegacyFile(file, found, addMissing);
    } catch (e) {
      console.error('Could not move ' + file + ' yet: ' + (e && e.message ? e.message : e));
    }
    found = await findFiles(file);
  }
  var blob = found.current || found.legacy;
  if (!blob) return { data: fallback, file: { pathname: secretPath(file), etag: null, exists: false } };
  return { data: await readJson(blob), file: { pathname: blob.pathname, etag: blob.etag || null, exists: true } };
}

async function saveJsonBlob(target, payload) {
  var options = {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: target.exists,
    contentType: 'application/json'
  };
  if (target.etag) options.ifMatch = target.etag;
  await put(target.pathname, JSON.stringify(payload), options);
  return payload;
}

function isPreconditionError(err) {
  var name = err && err.name ? String(err.name) : '';
  var message = String(err && err.message || '');
  return name.indexOf('Precondition') >= 0 || message.indexOf('ifMatch') >= 0 || message.indexOf('ETag') >= 0 || message.indexOf('already exists') >= 0;
}

function addMissingRows(current, old, idPrefix, pad, stamp) {
  var added = false;
  (Array.isArray(old) ? old : []).forEach(function (row) {
    if (!row || !row.id) return;
    for (var i = 0; i < current.length; i++) {
      var r = current[i];
      if (!r || String(r[stamp] || '') !== String(row[stamp] || '')) continue;
      if (r.id !== row.id && !(row[stamp] && r.store === row.store)) continue;
      /* Same record in both files: keep the newer version of it. */
      if (String(row.updatedAt || '') > String(r.updatedAt || '')) {
        current[i] = Object.assign({}, row, { id: r.id });
        added = true;
      }
      return;
    }
    var same = findById(current, row.id);
    current.push(same ? Object.assign({}, row, { id: nextId(current, idPrefix, pad) }) : row);
    added = true;
  });
  return added;
}

function addMissingState(current, old) {
  current.requests = Array.isArray(current.requests) ? current.requests : [];
  current.trainingLog = Array.isArray(current.trainingLog) ? current.trainingLog : [];
  var requests = addMissingRows(current.requests, old && old.requests, 'REQ-', 0, 'createdAt');
  var notes = addMissingRows(current.trainingLog, old && old.trainingLog, 'TRN-', 3, 'at');
  return requests || notes ? current : null;
}

function addMissingActivity(current, old) {
  var entries = Array.isArray(current.entries) ? current.entries : [];
  var missing = (old && Array.isArray(old.entries) ? old.entries : []).filter(function (row) { return row && row.id && !findById(entries, row.id); });
  if (!missing.length) return null;
  current.entries = entries.concat(missing).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, ACTIVITY_CAP);
  return current;
}

async function loadState() {
  var loaded = await loadJsonBlob(STATE_FILE, emptyState(), addMissingState);
  var parsed = loaded.data && typeof loaded.data === 'object' ? loaded.data : {};
  return {
    state: {
      requests: Array.isArray(parsed.requests) ? parsed.requests.map(normalizeRequest) : [],
      trainingLog: Array.isArray(parsed.trainingLog) ? parsed.trainingLog : (Array.isArray(parsed.training) ? parsed.training : []),
      updatedAt: parsed.updatedAt || nowIso()
    },
    file: loaded.file
  };
}

async function saveState(state, file) {
  var payload = {
    requests: state.requests || [],
    trainingLog: state.trainingLog || [],
    updatedAt: nowIso()
  };
  await saveJsonBlob(file, payload);
  return payload;
}

function normalizeActivity(entry) {
  var row = entry && typeof entry === 'object' ? entry : {};
  return {
    id: String(row.id || ''),
    at: row.at || nowIso(),
    name: String(row.name || ''),
    action: String(row.action || ''),
    requestId: String(row.requestId || ''),
    store: String(row.store || ''),
    productTitle: String(row.productTitle || ''),
    fromStatus: String(row.fromStatus || ''),
    toStatus: String(row.toStatus || ''),
    details: String(row.details || ''),
    ip: String(row.ip || '')
  };
}

async function loadActivity() {
  var loaded = await loadJsonBlob(ACTIVITY_FILE, { entries: [] }, addMissingActivity);
  var parsed = loaded.data && typeof loaded.data === 'object' ? loaded.data : {};
  var entries = Array.isArray(parsed.entries) ? parsed.entries : (Array.isArray(parsed) ? parsed : []);
  return {
    entries: entries.map(normalizeActivity).filter(function (row) { return row.id; }),
    file: loaded.file
  };
}

function newActivityId() {
  return 'ACT-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

function makeActivity(fields) {
  return normalizeActivity(Object.assign({
    id: newActivityId(),
    at: nowIso()
  }, fields || {}));
}

async function appendActivity(entries) {
  var incoming = (entries || []).map(normalizeActivity).filter(function (row) { return row.action; });
  if (!incoming.length) return [];
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadActivity();
    var next = incoming.concat(loaded.entries).slice(0, ACTIVITY_CAP);
    try {
      await saveJsonBlob(loaded.file, { entries: next, updatedAt: nowIso() });
      return next;
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not save the activity log.');
}

async function loadAttempts() {
  var loaded = await loadJsonBlob(ATTEMPTS_FILE, { byIp: {} });
  var parsed = loaded.data && typeof loaded.data === 'object' ? loaded.data : {};
  return {
    byIp: parsed.byIp && typeof parsed.byIp === 'object' ? parsed.byIp : {},
    file: loaded.file
  };
}

function pruneAttempts(byIp, now) {
  var next = {};
  Object.keys(byIp || {}).forEach(function (ip) {
    var times = Array.isArray(byIp[ip]) ? byIp[ip].map(Number).filter(function (t) { return isFinite(t) && now - t < LOGIN_WINDOW_MS; }) : [];
    if (times.length) next[ip] = times;
  });
  return next;
}

async function recentFailCount(ip) {
  var loaded = await loadAttempts();
  var now = Date.now();
  var times = Array.isArray(loaded.byIp[ip]) ? loaded.byIp[ip] : [];
  return times.map(Number).filter(function (t) { return isFinite(t) && now - t < LOGIN_WINDOW_MS; }).length;
}

async function recordLoginFail(ip) {
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadAttempts();
    var now = Date.now();
    var byIp = pruneAttempts(loaded.byIp, now);
    var times = Array.isArray(byIp[ip]) ? byIp[ip].slice() : [];
    times.push(now);
    byIp[ip] = times;
    try {
      await saveJsonBlob(loaded.file, { byIp: byIp, updatedAt: nowIso() });
      return times.length;
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not record the sign-in attempt.');
}

async function clearLoginFails(ip) {
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadAttempts();
    var byIp = pruneAttempts(loaded.byIp, Date.now());
    if (!byIp[ip]) return;
    delete byIp[ip];
    try {
      await saveJsonBlob(loaded.file, { byIp: byIp, updatedAt: nowIso() });
      return;
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not update sign-in attempts.');
}

function normalizeRequest(request) {
  var req = Object.assign({}, request || {});
  req.draftUrl = req.draftUrl || '';
  req.liveUrl = req.liveUrl || '';
  req.shopifyUrl = req.shopifyUrl || '';
  req.zopoxoUrl = req.zopoxoUrl || '';
  req.approver = req.approver || '';
  req.approvedAt = req.approvedAt || '';
  req.liveAt = req.liveAt || '';
  req.requestedBy = req.requestedBy || '';
  req.remakeBy = req.remakeBy || '';
  req.models = Array.isArray(req.models) ? req.models.map(function (m) { return String(m || '').trim(); }).filter(Boolean) : (req.models ? String(req.models).split('|').map(function (m) { return m.trim(); }).filter(Boolean) : []);
  req.brands = Array.isArray(req.brands) ? req.brands.map(function (b) { return String(b || '').trim(); }).filter(Boolean) : (req.brands ? String(req.brands).split('|').map(function (b) { return b.trim(); }).filter(Boolean) : []);
  if (req.duplicateCheck && typeof req.duplicateCheck === 'object' && !Array.isArray(req.duplicateCheck)) {
    req.duplicateCheck = Object.assign({}, req.duplicateCheck);
  } else if (req.duplicateCheck == null || req.duplicateCheck === '') {
    delete req.duplicateCheck;
  }
  return req;
}

function keepFilled(next, prev, key) {
  if (!prev) return;
  if ((next[key] == null || next[key] === '') && prev[key]) next[key] = prev[key];
}

function keepFilledList(next, prev, incoming, key) {
  if (!prev) return;
  if (incoming && Object.prototype.hasOwnProperty.call(incoming, key)) return;
  if (Array.isArray(prev[key]) && prev[key].length) next[key] = prev[key].slice();
}

function isApprovedStatus(status) {
  var value = String(status || '');
  return value === 'Approved' || value === 'Approved → Publishing';
}

function stampActor(request, previous, actor) {
  var req = normalizeRequest(request);
  var name = actor && actor.name ? actor.name : '';
  if (!previous) {
    req.requestedBy = name;
    return req;
  }
  req.requestedBy = previous.requestedBy || name;
  var nextStatus = String(req.status || '');
  var prevStatus = String(previous.status || '');
  if (isApprovedStatus(nextStatus) && !isApprovedStatus(prevStatus)) {
    req.approver = name;
    if (!req.approvedAt) req.approvedAt = nowIso();
  } else if (previous.approver) {
    req.approver = previous.approver;
  }
  if (nextStatus === 'Remake Requested' && prevStatus !== 'Remake Requested') {
    req.remakeBy = name;
    if (!req.remakeAt) req.remakeAt = nowIso();
  } else if (previous.remakeBy) {
    req.remakeBy = previous.remakeBy;
  }
  return req;
}

function mergeById(list, item) {
  var next = Array.isArray(list) ? list.slice() : [];
  if (!item || !item.id) return next;
  var found = false;
  for (var i = 0; i < next.length; i++) {
    if (String(next[i].id) === String(item.id)) {
      var merged = normalizeRequest(item);
      var prev = next[i] || {};
      keepFilled(merged, prev, 'draftUrl');
      keepFilled(merged, prev, 'liveUrl');
      keepFilled(merged, prev, 'shopifyUrl');
      keepFilled(merged, prev, 'zopoxoUrl');
      keepFilled(merged, prev, 'approver');
      keepFilled(merged, prev, 'approvedAt');
      keepFilled(merged, prev, 'liveAt');
      keepFilled(merged, prev, 'requestedBy');
      keepFilled(merged, prev, 'remakeBy');
      keepFilledList(merged, prev, item, 'models');
      keepFilledList(merged, prev, item, 'brands');
      if (!(item && Object.prototype.hasOwnProperty.call(item, 'duplicateCheck')) && prev.duplicateCheck) {
        merged.duplicateCheck = prev.duplicateCheck;
      }
      next[i] = merged;
      found = true;
      break;
    }
  }
  if (!found) next.push(normalizeRequest(item));
  return next;
}

function nextId(list, prefix, pad) {
  var max = prefix === 'REQ-' ? 100 : 0;
  (list || []).forEach(function (row) {
    var m = new RegExp('^' + prefix + '(\\d+)$').exec(row && row.id ? String(row.id) : '');
    if (m) max = Math.max(max, Number(m[1]));
  });
  var n = String(max + 1);
  if (pad) while (n.length < pad) n = '0' + n;
  return prefix + n;
}

function assignRequestId(state, request) {
  var req = Object.assign({}, request || {});
  var existing = (state.requests || []).filter(function (r) { return String(r.id) === String(req.id); })[0];
  if (!req.id || (existing && String(existing.createdAt || '') !== String(req.createdAt || ''))) {
    req.id = nextId(state.requests, 'REQ-', 0);
  }
  return req;
}

/* The portal sends a request again when the first reply never arrived. Do not store it twice. */
function alreadySubmitted(state, request, actor) {
  if (!request.createdAt || request.updatedAt !== request.createdAt || request.status !== 'Pending') return false;
  return (state.requests || []).some(function (r) {
    return r.createdAt === request.createdAt && r.requestedBy === (actor && actor.name) && r.store === request.store;
  });
}

function assignTrainingId(state, entry) {
  var item = Object.assign({}, entry || {});
  var repeat = (state.trainingLog || []).filter(function (t) { return item.at && t.at === item.at && t.requestId === item.requestId; })[0];
  if (repeat) {
    item.id = repeat.id;
    return item;
  }
  var existing = (state.trainingLog || []).filter(function (t) { return String(t.id) === String(item.id); })[0];
  if (!item.id || (existing && String(existing.at || '') !== String(item.at || ''))) {
    item.id = nextId(state.trainingLog, 'TRN-', 3);
  }
  return item;
}

function findById(list, id) {
  var key = String(id || '');
  for (var i = 0; i < (list || []).length; i++) {
    if (String(list[i].id) === key) return list[i];
  }
  return null;
}

function productTitleOf(request) {
  if (!request) return '';
  return String(request.productTitle || request.designName || '');
}

function fail(message, status) {
  var err = new Error(message);
  err.status = status || 400;
  return err;
}

var titleIndexRefresh = null;

async function loadTitleIndex() {
  var loaded = await loadJsonBlob(TITLE_INDEX_FILE, names.emptyIndex());
  var data = loaded.data && typeof loaded.data === 'object' ? loaded.data : names.emptyIndex();
  if (!data.byKey || typeof data.byKey !== 'object') data.byKey = {};
  return { index: data, file: loaded.file };
}

async function saveTitleIndex(index, file) {
  try {
    await saveJsonBlob(file, index);
  } catch (err) {
    if (!isPreconditionError(err)) throw err;
  }
  return index;
}

async function refreshTitleIndex() {
  if (titleIndexRefresh) return titleIndexRefresh;
  titleIndexRefresh = (async function () {
    var loaded = await loadTitleIndex();
    if (names.indexIsFresh(loaded.index, TITLE_INDEX_TTL_MS) && loaded.index.titleCount) return loaded.index;
    var built = await names.buildTitleIndex();
    var latest = await loadTitleIndex();
    await saveTitleIndex(built, latest.file);
    return built;
  })().finally(function () { titleIndexRefresh = null; });
  return titleIndexRefresh;
}

function scheduleTitleIndexRefresh() {
  refreshTitleIndex().catch(function (err) {
    console.error('Could not refresh the store title index: ' + (err && err.message ? err.message : err));
  });
}

async function currentTitleIndex(options) {
  var opts = options || {};
  var loaded = { index: names.emptyIndex(), file: null };
  try { loaded = await loadTitleIndex(); } catch (e) { loaded = { index: names.emptyIndex(), file: null }; }
  var hasCache = !!(loaded.index && loaded.index.byKey && loaded.index.updatedAt);
  var fresh = names.indexIsFresh(loaded.index, TITLE_INDEX_TTL_MS);
  if (hasCache && fresh) return loaded.index;
  if (opts.waitIfMissing && !hasCache) {
    try { return await refreshTitleIndex(); } catch (e) { return loaded.index; }
  }
  scheduleTitleIndexRefresh();
  return loaded.index;
}

function requestNameOf(request) {
  return String((request && (request.designName || request.productTitle)) || '').trim();
}

async function assertUniqueName(request, previous, state, actor) {
  if (previous) return;
  var name = requestNameOf(request);
  if (!name) {
    if (actor && actor.kind === 'bot') return;
    throw fail('Please enter a design name.');
  }
  var index = await currentTitleIndex({ waitIfMissing: false });
  var hit = names.findDuplicateName(name, {
    requests: state.requests,
    index: index,
    excludeId: request.id
  });
  if (hit) throw fail(hit.message, 409);
}

function assertNewRequestFields(request, previous, actor) {
  if (previous) return;
  if (actor && actor.kind === 'bot') return;
  var name = requestNameOf(request);
  if (!name) throw fail('Please enter a design name.');
  if (!Array.isArray(request.brands) || !request.brands.length) throw fail('Pick at least one brand.');
}

function requestChanged(before, after) {
  if (!before || !after) return true;
  var keys = ['store', 'designName', 'productTitle', 'referenceUrl', 'series', 'price', 'notes', 'priority', 'status', 'draftUrl', 'liveUrl', 'shopifyUrl', 'zopoxoUrl', 'botNotes', 'approver', 'remakeRemarks', 'issueCategory', 'sku', 'podStock'];
  if (JSON.stringify(before.brands || []) !== JSON.stringify(after.brands || [])) return true;
  if (JSON.stringify(before.duplicateCheck || null) !== JSON.stringify(after.duplicateCheck || null)) return true;
  for (var i = 0; i < keys.length; i++) {
    if (String(before[keys[i]] == null ? '' : before[keys[i]]) !== String(after[keys[i]] == null ? '' : after[keys[i]])) return true;
  }
  return JSON.stringify(before.imageUrls || []) !== JSON.stringify(after.imageUrls || []);
}

async function applyAction(state, body, actor) {
  var action = body && body.action;
  if (action === 'upsertRequest') {
    if (!body.request || typeof body.request !== 'object') throw new Error('Missing request.');
    if (alreadySubmitted(state, body.request, actor)) return state;
    var request = assignRequestId(state, body.request);
    var previous = findById(state.requests, request.id);
    request = stampActor(request, previous, actor);
    request = normalizeRequest(request);
    assertNewRequestFields(request, previous, actor);
    await assertUniqueName(request, previous, state, actor);
    request = await persistRequestImages(request);
    state.requests = mergeById(state.requests, request);
    return state;
  }
  if (action === 'upsertTraining') {
    var entry = body.entry || body.training;
    if (!entry || typeof entry !== 'object') throw new Error('Missing feedback note.');
    entry = assignTrainingId(state, entry);
    entry.by = actor && actor.name ? actor.name : (entry.by || '');
    state.trainingLog = mergeById(state.trainingLog, entry);
    return state;
  }
  if (action === 'replaceState') {
    var requests = Array.isArray(body.requests) ? body.requests : [];
    var trainingLog = Array.isArray(body.trainingLog) ? body.trainingLog : (Array.isArray(body.training) ? body.training : []);
    var stored = [];
    for (var i = 0; i < requests.length; i++) stored.push(normalizeRequest(await persistRequestImages(requests[i])));
    state.requests = stored;
    state.trainingLog = trainingLog;
    return state;
  }
  if (action === 'clearAll') {
    state.requests = [];
    state.trainingLog = [];
    return state;
  }
  throw new Error('Unknown action.');
}

function requestMap(list) {
  var map = {};
  (list || []).forEach(function (row) {
    if (row && row.id) map[String(row.id)] = row;
  });
  return map;
}

function isWaitingStatus(status) {
  var value = String(status || '');
  return value === 'Waiting' || value === 'Pending';
}

function webhookEvents(previousRequests, nextRequests) {
  var previous = requestMap(previousRequests);
  var events = [];
  (nextRequests || []).forEach(function (request) {
    if (!request || !request.id) return;
    var before = previous[String(request.id)];
    if (!before) {
      events.push({ event: 'new_request', request: request });
      return;
    }
    var prevStatus = String(before.status || '');
    var nextStatus = String(request.status || '');
    if (prevStatus === nextStatus) return;
    if (isApprovedStatus(nextStatus)) events.push({ event: 'approved', request: request });
    else if (nextStatus === 'Remake Requested') events.push({ event: 'remake_requested', request: request });
    else if (isWaitingStatus(nextStatus)) events.push({ event: 'waiting', request: request });
  });
  return events;
}

function webhookPayload(event, request) {
  return {
    event: event,
    requestId: request.id || '',
    productTitle: request.productTitle || request.designName || '',
    store: request.store || '',
    status: request.status || '',
    approver: request.approver || '',
    approvedAt: request.approvedAt || '',
    requestedBy: request.requestedBy || '',
    zopoxoUrl: request.zopoxoUrl || '',
    shopifyUrl: request.shopifyUrl || '',
    timestamp: nowIso()
  };
}

async function deliverWebhook(event, request) {
  var url = process.env.PORTAL_WEBHOOK_URL;
  if (!url) return;
  var bodyStr = JSON.stringify(webhookPayload(event, request));
  var headers = { 'Content-Type': 'application/json' };
  var secret = process.env.PORTAL_WEBHOOK_SECRET;
  if (secret) {
    var ts = Math.floor(Date.now() / 1000);
    var sig = crypto.createHmac('sha256', secret).update(ts + '.' + bodyStr).digest('hex');
    headers['X-Portal-Signature'] = 't=' + ts + ',v1=' + sig;
  }
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, 4000);
  try {
    await fetch(url, { method: 'POST', headers: headers, body: bodyStr, signal: controller.signal });
  } catch (e) {
    // Webhook delivery must never fail the portal save.
  } finally {
    clearTimeout(timer);
  }
}

async function deliverWebhooks(previousRequests, nextRequests) {
  var events = webhookEvents(previousRequests, nextRequests);
  for (var i = 0; i < events.length; i++) {
    await deliverWebhook(events[i].event, events[i].request);
  }
}

function activityForMutation(body, previousState, saved, actor, ip) {
  var action = body && body.action;
  var name = actor && actor.name ? actor.name : '';
  var entries = [];
  if (action === 'clearAll') {
    entries.push(makeActivity({
      name: name,
      action: 'Cleared all data',
      details: 'All requests and feedback notes were cleared.',
      ip: ip
    }));
    return entries;
  }
  if (action === 'replaceState') {
    entries.push(makeActivity({
      name: name,
      action: 'Replaced portal data',
      details: (saved.requests || []).length + ' requests and ' + (saved.trainingLog || []).length + ' feedback notes are now stored.',
      ip: ip
    }));
    return entries;
  }
  if (action === 'upsertTraining') {
    var incoming = body.entry || body.training || {};
    var savedEntry = findById(saved.trainingLog, incoming.id) || incoming;
    var previousEntry = findById(previousState.trainingLog, savedEntry.id);
    entries.push(makeActivity({
      name: name,
      action: previousEntry ? 'Updated feedback note' : 'Added feedback note',
      requestId: savedEntry.requestId || '',
      store: savedEntry.store || '',
      productTitle: savedEntry.product || '',
      details: savedEntry.remarks || savedEntry.status || '',
      ip: ip
    }));
    return entries;
  }
  if (action !== 'upsertRequest') return entries;

  var previousMap = requestMap(previousState.requests);
  var nextMap = requestMap(saved.requests);
  Object.keys(nextMap).forEach(function (id) {
    var after = nextMap[id];
    var before = previousMap[id];
    if (!before) {
      entries.push(makeActivity({
        name: name,
        action: 'Submitted request',
        requestId: after.id,
        store: after.store || '',
        productTitle: productTitleOf(after),
        fromStatus: '',
        toStatus: after.status || '',
        details: after.notes || '',
        ip: ip
      }));
      return;
    }
    var prevStatus = String(before.status || '');
    var nextStatus = String(after.status || '');
    if (prevStatus !== nextStatus) {
      var statusAction = 'Changed status';
      var details = prevStatus + ' → ' + nextStatus;
      if (isApprovedStatus(nextStatus)) {
        statusAction = 'Approved';
        details = 'Approved by ' + (after.approver || name);
      } else if (nextStatus === 'Remake Requested') {
        statusAction = 'Sent back with changes';
        details = after.remakeRemarks || details;
      } else if (nextStatus === 'Live') {
        statusAction = 'Marked live';
      } else if (nextStatus === 'Draft Ready') {
        statusAction = 'Draft ready';
      }
      entries.push(makeActivity({
        name: name,
        action: statusAction,
        requestId: after.id,
        store: after.store || '',
        productTitle: productTitleOf(after),
        fromStatus: prevStatus,
        toStatus: nextStatus,
        details: details,
        ip: ip
      }));
    } else if (requestChanged(before, after)) {
      entries.push(makeActivity({
        name: name,
        action: 'Edited request',
        requestId: after.id,
        store: after.store || '',
        productTitle: productTitleOf(after),
        fromStatus: prevStatus,
        toStatus: nextStatus,
        details: 'Request details were updated.',
        ip: ip
      }));
    }
  });
  return entries;
}

async function mutate(body, actor, ip) {
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadState();
    var previousState = {
      requests: loaded.state.requests.slice(),
      trainingLog: loaded.state.trainingLog.slice(),
      updatedAt: loaded.state.updatedAt
    };
    var next = await applyAction({
      requests: loaded.state.requests.slice(),
      trainingLog: loaded.state.trainingLog.slice(),
      updatedAt: loaded.state.updatedAt
    }, body, actor);
    try {
      var saved = await saveState(next, loaded.file);
      var activity = [];
      try {
        var log = activityForMutation(body, previousState, saved, actor, ip);
        activity = log.length ? await appendActivity(log) : undefined;
      } catch (e) {
        /* The request itself is saved, so a log problem must not report it as failed. */
        try { activity = (await loadActivity()).entries; } catch (err) { activity = undefined; }
      }
      return { saved: saved, previousRequests: previousState.requests, activity: activity };
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not save because another update landed at the same time. Please try again.');
}

async function handleLogin(req, res, body, ip) {
  if (!process.env.PORTAL_PASSCODE) {
    send(res, 500, { ok: false, error: 'Sign-in is not configured on the server.' });
    return;
  }
  var name = normalizeName(body && body.name);
  if (!validName(name)) {
    send(res, 400, { ok: false, error: 'Please enter your name (2–40 characters).' });
    return;
  }
  var fails = 0;
  try { fails = await recentFailCount(ip); } catch (e) { fails = 0; }
  if (fails >= LOGIN_MAX_FAILS) {
    try {
      await appendActivity([makeActivity({
        name: name,
        action: 'Sign-in failed',
        details: 'Too many tries. Wait 10 minutes.',
        ip: ip
      })]);
    } catch (e) {}
    send(res, 429, { ok: false, error: 'Too many tries. Wait 10 minutes.' });
    return;
  }
  var passcode = String(body && body.passcode != null ? body.passcode : '');
  var ok = timingSafeEqualText(passcode, process.env.PORTAL_PASSCODE);
  if (!ok) {
    try { await recordLoginFail(ip); } catch (e) {}
    try {
      await appendActivity([makeActivity({
        name: name,
        action: 'Sign-in failed',
        details: 'The passcode was not accepted.',
        ip: ip
      })]);
    } catch (e) {}
    send(res, 401, { ok: false, error: "That passcode isn't right. Try again." });
    return;
  }
  try { await clearLoginFails(ip); } catch (e) {}
  var token = signToken(name);
  var activity = [];
  try {
    activity = await appendActivity([makeActivity({
      name: name,
      action: 'Signed in',
      details: 'Signed in to the portal.',
      ip: ip
    })]);
  } catch (e) {}
  send(res, 200, { ok: true, name: name, token: token, activity: activity });
}

async function handleLogout(res, actor, ip) {
  var activity = [];
  try {
    activity = await appendActivity([makeActivity({
      name: actor.name,
      action: 'Signed out',
      details: 'Signed out of the portal.',
      ip: ip
    })]);
  } catch (e) {}
  send(res, 200, { ok: true, activity: activity });
}

var attemptsChecked = false;

async function portalPayload() {
  var loaded = await loadState();
  if (!attemptsChecked) {
    /* Once per server start: makes sure this file has its secret name too, without waiting for the next sign-in. */
    attemptsChecked = true;
    try { await loadAttempts(); } catch (e) {}
  }
  var activity = [];
  try {
    activity = (await loadActivity()).entries;
  } catch (e) {
    activity = [];
  }
  return {
    ok: true,
    requests: loaded.state.requests,
    trainingLog: loaded.state.trainingLog,
    updatedAt: loaded.state.updatedAt,
    activity: activity
  };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
    res.end();
    return;
  }
  var ip = clientIp(req);
  try {
    if (req.method === 'POST' || req.method === 'PUT') {
      var body = await readBody(req);
      if (body && body.action === 'login') {
        await handleLogin(req, res, body, ip);
        return;
      }
      var actor = authenticate(req);
      if (!actor) {
        send(res, 401, { ok: false, error: 'Please sign in.' });
        return;
      }
      if (body && body.action === 'logout') {
        await handleLogout(res, actor, ip);
        return;
      }
      if (body && body.action === 'activity') {
        send(res, 200, await portalPayload());
        return;
      }
      var result = await mutate(body || {}, actor, ip);
      var saved = result.saved;
      try {
        await deliverWebhooks(result.previousRequests, saved.requests);
      } catch (e) {}
      send(res, 200, {
        ok: true,
        requests: saved.requests,
        trainingLog: saved.trainingLog,
        updatedAt: saved.updatedAt,
        activity: result.activity
      });
      return;
    }
    if (req.method === 'GET') {
      if (!authenticate(req)) {
        send(res, 401, { ok: false, error: 'Please sign in.' });
        return;
      }
      var url = new URL(req.url || '/', 'http://localhost');
      if (url.searchParams.get('action') === 'checkName') {
        var name = String(url.searchParams.get('name') || '').trim();
        var excludeId = String(url.searchParams.get('excludeId') || '').trim();
        if (!name) {
          send(res, 200, { ok: true, duplicate: false, name: '' });
          return;
        }
        var loadedState = await loadState();
        var index = await currentTitleIndex({ waitIfMissing: true });
        var hit = names.findDuplicateName(name, {
          requests: loadedState.state.requests,
          index: index,
          excludeId: excludeId
        });
        send(res, 200, {
          ok: true,
          duplicate: !!hit,
          name: name,
          match: hit || null,
          message: hit ? hit.message : '',
          indexReady: !!(index && index.updatedAt)
        });
        return;
      }
      scheduleTitleIndexRefresh();
      send(res, 200, await portalPayload());
      return;
    }
    send(res, 405, { ok: false, error: 'Use GET, POST, or PUT.' });
  } catch (err) {
    send(res, err && err.status ? err.status : 500, { ok: false, error: String(err && err.message ? err.message : err) });
  }
};
