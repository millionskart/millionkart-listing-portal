/**
 * Millions Listing Portal — shared Postgres API (Neon Postgres)
 *
 * GET  /api/portal  -> current shared queue + activity log (auth required)
 * Requests may include duplicateOf: [{ name, store, url }] when a design or name repeats an existing listing.
 * GET  /api/portal?action=image&id=... -> public image bytes (no auth)
 * GET  /api/portal?action=checkName&name=... -> design-name uniqueness check (auth required)
 * GET  /api/portal?action=suggestName&store=...&series=... -> unique generated design name (auth required)
 * POST /api/portal  -> login | logout | upsertRequest | upsertTraining | replaceState | clearAll | uploadImage | importActivity
 * PUT  /api/portal  -> same mutations, used when a listing changes status
 *
 * Photos sent as data URLs are stored in Postgres (portal_images) and served via GET /api/portal?action=image&id=...
 * No passwords, API keys, or tokens belong in this file.
 */

const crypto = require('crypto');
const { Pool } = require('pg');
const names = require('../lib/name-index');
const generator = require('../lib/name-generator');
const duplicates = require('../lib/duplicate-match');

/* Data files. The Blob store is public, so each file is stored under an unguessable name (see secretPath). */
const STATE_FILE = 'portal/state';
const ACTIVITY_FILE = 'portal/activity-log';
const ATTEMPTS_FILE = 'portal/login-attempts';
const TITLE_INDEX_FILE = 'portal/title-index';
const RESERVED_NAMES_FILE = 'portal/reserved-names';
const USED_NAMES_FILE = 'portal/used-names';
const IMAGE_PREFIX = 'portal/images/';
const TITLE_INDEX_TTL_MS = 60 * 60 * 1000;
const RESERVATION_TTL_MS = 15 * 60 * 1000;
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

var pgPool = null;
var schemaReady = null;
var currentBaseUrl = 'https://listing.millionskart.com';

function requestBaseUrl(req) {
  var host = headerValue(req, 'x-forwarded-host') || headerValue(req, 'host');
  if (!host) return 'https://listing.millionskart.com';
  var proto = headerValue(req, 'x-forwarded-proto') || 'https';
  return proto + '://' + host;
}

function getPool() {
  if (pgPool) return pgPool;
  var conn = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING || '';
  if (!conn) throw new Error('Database is not configured (missing DATABASE_URL).');
  var isLocal = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(conn);
  pgPool = new Pool({
    connectionString: conn,
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    ssl: isLocal ? false : { rejectUnauthorized: false }
  });
  pgPool.on('error', function (err) {
    console.error('Postgres pool error: ' + (err && err.message ? err.message : err));
  });
  return pgPool;
}

function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async function () {
    var pool = getPool();
    await pool.query(
      'CREATE TABLE IF NOT EXISTS portal_kv (' +
      '  key TEXT PRIMARY KEY,' +
      '  data JSONB NOT NULL,' +
      '  version INTEGER NOT NULL DEFAULT 1,' +
      '  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()' +
      ')'
    );
    await pool.query(
      'CREATE TABLE IF NOT EXISTS portal_images (' +
      '  id TEXT PRIMARY KEY,' +
      '  content_type TEXT NOT NULL,' +
      '  data BYTEA NOT NULL,' +
      '  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()' +
      ')'
    );
  })().catch(function (err) {
    schemaReady = null;
    throw err;
  });
  return schemaReady;
}

function safeImageId(raw) {
  var cleaned = String(raw || '').replace(/^portal\/images\//, '').replace(/[^A-Za-z0-9._-]/g, '');
  if (!cleaned || cleaned.length > 120) return '';
  return cleaned;
}

function queryParam(req, name) {
  if (req && req.query && req.query[name] != null && req.query[name] !== '') {
    var value = req.query[name];
    return String(Array.isArray(value) ? value[0] : value);
  }
  try {
    return new URL(req.url || '/', 'http://localhost').searchParams.get(name) || '';
  } catch (e) {
    return '';
  }
}

function blobImageId(url) {
  var raw = String(url || '');
  if (!/\.blob\.vercel-storage\.com/i.test(raw)) return '';
  try {
    var parsed = new URL(raw);
    var base = decodeURIComponent((parsed.pathname || '').split('/').pop() || '');
    return safeImageId(base);
  } catch (e) {
    return '';
  }
}

function publicImageUrl(id) {
  return currentBaseUrl + '/api/portal?action=image&id=' + encodeURIComponent(id);
}

async function saveImageBytes(id, contentType, buffer) {
  await ensureSchema();
  await getPool().query(
    'INSERT INTO portal_images (id, content_type, data, updated_at) VALUES ($1, $2, $3, now()) ' +
    'ON CONFLICT (id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_at = now()',
    [id, contentType, buffer]
  );
  return publicImageUrl(id);
}

async function existingImageIds(ids) {
  var wanted = (ids || []).filter(Boolean);
  var have = {};
  if (!wanted.length) return have;
  await ensureSchema();
  var result = await getPool().query('SELECT id FROM portal_images WHERE id = ANY($1::text[])', [wanted]);
  (result.rows || []).forEach(function (row) {
    if (row && row.id) have[row.id] = true;
  });
  return have;
}

async function rewriteBlobImageUrls(requests) {
  var list = Array.isArray(requests) ? requests : [];
  var ids = [];
  function consider(url) {
    var id = blobImageId(url);
    if (id && ids.indexOf(id) < 0) ids.push(id);
  }
  list.forEach(function (request) {
    if (!request) return;
    consider(request.thumbnail);
    (Array.isArray(request.imageUrls) ? request.imageUrls : []).forEach(consider);
  });
  if (!ids.length) return list;
  var have = {};
  try { have = await existingImageIds(ids); } catch (e) { return list; }
  return list.map(function (request) {
    if (!request) return request;
    var next = Object.assign({}, request);
    var thumbId = blobImageId(next.thumbnail);
    if (thumbId && have[thumbId]) next.thumbnail = publicImageUrl(thumbId);
    if (Array.isArray(next.imageUrls)) {
      next.imageUrls = next.imageUrls.map(function (url) {
        var id = blobImageId(url);
        return id && have[id] ? publicImageUrl(id) : url;
      });
    }
    return next;
  });
}

async function uploadDataUrl(dataUrl, pathnameBase) {
  var parsed = parseDataUrl(dataUrl);
  if (!parsed) return dataUrl;
  var id = safeImageId(pathnameBase + '.' + extFor(parsed.contentType));
  if (!id) throw new Error('Invalid image identifier.');
  return saveImageBytes(id, parsed.contentType, parsed.buffer);
}

async function serveImage(res, rawId) {
  var id = safeImageId(rawId);
  if (!id) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Invalid image id.' }));
    return;
  }
  await ensureSchema();
  var result = await getPool().query('SELECT content_type, data FROM portal_images WHERE id = $1', [id]);
  if (!result.rows || !result.rows.length) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Image not found.' }));
    return;
  }
  var row = result.rows[0];
  res.statusCode = 200;
  res.setHeader('Content-Type', row.content_type || 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(row.data);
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

async function loadJsonBlob(file, fallback) {
  await ensureSchema();
  var result = await getPool().query('SELECT data, version FROM portal_kv WHERE key = $1', [file]);
  if (!result.rows || !result.rows.length) {
    return { data: fallback, file: { key: file, version: 0, exists: false } };
  }
  var row = result.rows[0];
  return {
    data: row.data != null ? row.data : fallback,
    file: { key: file, version: Number(row.version) || 1, exists: true }
  };
}

async function saveJsonBlob(target, payload) {
  await ensureSchema();
  var key = target.key || target.pathname;
  var json = JSON.stringify(payload);
  if (!target.exists) {
    try {
      await getPool().query(
        'INSERT INTO portal_kv (key, data, version, updated_at) VALUES ($1, $2::jsonb, 1, now())',
        [key, json]
      );
      return payload;
    } catch (err) {
      if (err && err.code === '23505') {
        var dup = new Error('Precondition failed: record already exists');
        dup.name = 'PreconditionFailed';
        throw dup;
      }
      throw err;
    }
  }
  var res = await getPool().query(
    'UPDATE portal_kv SET data = $2::jsonb, version = version + 1, updated_at = now() WHERE key = $1 AND version = $3',
    [key, json, Number(target.version) || 1]
  );
  if (!res.rowCount) {
    var conflict = new Error('Precondition failed: concurrent update');
    conflict.name = 'PreconditionFailed';
    throw conflict;
  }
  return payload;
}

function isPreconditionError(err) {
  var name = err && err.name ? String(err.name) : '';
  var message = String(err && err.message || '');
  return name.indexOf('Precondition') >= 0 || message.indexOf('Precondition') >= 0 || message.indexOf('already exists') >= 0;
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
  var backfilled = false;
  var requests = Array.isArray(parsed.requests) ? parsed.requests.map(function (row) {
    var before = row && Array.isArray(row.duplicateOf) ? JSON.stringify(row.duplicateOf) : '';
    var req = normalizeRequest(row);
    var after = Array.isArray(req.duplicateOf) ? JSON.stringify(req.duplicateOf) : '';
    if (String(req.id) === duplicates.REQ107_ID && before !== after) backfilled = true;
    return req;
  }) : [];
  return {
    state: {
      requests: requests,
      trainingLog: Array.isArray(parsed.trainingLog) ? parsed.trainingLog : (Array.isArray(parsed.training) ? parsed.training : []),
      updatedAt: parsed.updatedAt || nowIso()
    },
    file: loaded.file,
    backfilled: backfilled
  };
}

async function persistDuplicateBackfill(loaded) {
  if (!loaded || !loaded.backfilled) return loaded;
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    try {
      await saveState(loaded.state, loaded.file);
      return loadState();
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
      loaded = await loadState();
      if (!loaded.backfilled) return loaded;
    }
  }
  throw lastError || new Error('Could not save the duplicate-design backfill.');
}

async function loadStateReady() {
  return persistDuplicateBackfill(await loadState());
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

async function mergeActivity(entries) {
  var incoming = (entries || []).map(normalizeActivity).filter(function (row) { return row.id && row.action; });
  if (!incoming.length) return (await loadActivity()).entries;
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadActivity();
    var byId = {};
    loaded.entries.forEach(function (row) { if (row && row.id) byId[row.id] = row; });
    incoming.forEach(function (row) { byId[row.id] = row; });
    var next = Object.keys(byId).map(function (id) { return byId[id]; }).sort(function (a, b) {
      return String(b.at).localeCompare(String(a.at));
    }).slice(0, ACTIVITY_CAP);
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
  duplicates.applyDuplicateFields(req);
  req.autoNamed = req.autoNamed === true || req.autoNamed === 'true' || req.autoNamed === 1 || req.autoNamed === '1';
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
      if (!(item && Object.prototype.hasOwnProperty.call(item, 'duplicateOf')) && prev.duplicateOf) {
        merged.duplicateOf = Array.isArray(prev.duplicateOf) ? prev.duplicateOf.slice() : prev.duplicateOf;
      }
      if (!(item && Object.prototype.hasOwnProperty.call(item, 'autoNamed')) && prev.autoNamed) {
        merged.autoNamed = true;
      }
      merged = normalizeRequest(merged);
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
var titleIndexMem = null;
var titleIndexLastAttempt = 0;
var TITLE_INDEX_RETRY_MS = 10 * 60 * 1000;

async function loadTitleIndex() {
  if (titleIndexMem && names.indexIsFresh(titleIndexMem, TITLE_INDEX_TTL_MS) && titleIndexMem.titleCount) {
    return { index: titleIndexMem, file: null };
  }
  var loaded = await loadJsonBlob(TITLE_INDEX_FILE, names.emptyIndex());
  var data = loaded.data && typeof loaded.data === 'object' ? loaded.data : names.emptyIndex();
  if (!data.byKey || typeof data.byKey !== 'object') data.byKey = {};
  if (names.indexIsFresh(data, TITLE_INDEX_TTL_MS) && data.titleCount) titleIndexMem = data;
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
    titleIndexLastAttempt = Date.now();
    var built = await names.buildTitleIndex();
    var latest = await loadTitleIndex();
    await saveTitleIndex(built, latest.file);
    titleIndexMem = built;
    return built;
  })().finally(function () { titleIndexRefresh = null; });
  return titleIndexRefresh;
}

function scheduleTitleIndexRefresh() {
  if (titleIndexMem && names.indexIsFresh(titleIndexMem, TITLE_INDEX_TTL_MS) && titleIndexMem.titleCount) return;
  if (titleIndexRefresh) return;
  if (titleIndexLastAttempt && Date.now() - titleIndexLastAttempt < TITLE_INDEX_RETRY_MS) return;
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

function emptyNameMap() {
  return { byKey: {}, updatedAt: '' };
}

function pruneReservations(byKey, now) {
  var next = {};
  Object.keys(byKey || {}).forEach(function (key) {
    var row = byKey[key];
    if (!row || !row.name) return;
    var until = Number(row.until) || 0;
    if (until && until < now) return;
    next[key] = row;
  });
  return next;
}

function namesFromMap(byKey) {
  return Object.keys(byKey || {}).map(function (key) {
    var row = byKey[key];
    return row && row.name ? String(row.name) : String(key || '');
  }).filter(Boolean);
}

async function loadReservedNames() {
  var loaded = await loadJsonBlob(RESERVED_NAMES_FILE, emptyNameMap());
  var parsed = loaded.data && typeof loaded.data === 'object' ? loaded.data : emptyNameMap();
  return {
    byKey: pruneReservations(parsed.byKey && typeof parsed.byKey === 'object' ? parsed.byKey : {}, Date.now()),
    file: loaded.file
  };
}

async function loadUsedNames() {
  var loaded = await loadJsonBlob(USED_NAMES_FILE, emptyNameMap());
  var parsed = loaded.data && typeof loaded.data === 'object' ? loaded.data : emptyNameMap();
  return {
    byKey: parsed.byKey && typeof parsed.byKey === 'object' ? parsed.byKey : {},
    file: loaded.file
  };
}

async function activityProductNames() {
  try {
    var loaded = await loadActivity();
    return (loaded.entries || []).map(function (row) { return row && row.productTitle ? String(row.productTitle) : ''; }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function requestNameList(requests) {
  var out = [];
  (requests || []).forEach(function (row) {
    if (!row) return;
    if (row.designName) out.push(String(row.designName));
    if (row.productTitle) out.push(String(row.productTitle));
  });
  return out;
}

async function uniquenessContext(state, excludeId) {
  var index = await currentTitleIndex({ waitIfMissing: true });
  var reserved = { byKey: {} };
  var used = { byKey: {} };
  try { reserved = await loadReservedNames(); } catch (e) { reserved = { byKey: {} }; }
  try { used = await loadUsedNames(); } catch (e) { used = { byKey: {} }; }
  var extraNames = await activityProductNames();
  extraNames = extraNames.concat(namesFromMap(used.byKey));
  return {
    requests: (state && state.requests) || [],
    index: index,
    excludeId: excludeId || '',
    reserved: reserved,
    used: used,
    extraNames: extraNames,
    reservedNames: namesFromMap(reserved.byKey),
    usedNames: namesFromMap(used.byKey)
  };
}

function findReservedHit(name, reserved, actorName) {
  var key = generator.compactNameKey(name);
  if (!key || !reserved || !reserved.byKey) return null;
  var row = reserved.byKey[key];
  if (!row) return null;
  if (actorName && row.by && String(row.by) === String(actorName)) return null;
  return {
    source: 'reserved',
    title: row.name || name,
    message: 'Name already reserved: ' + (row.name || name)
  };
}

function findUsedHit(name, used) {
  var key = generator.compactNameKey(name);
  if (!key || !used || !used.byKey || !used.byKey[key]) return null;
  var row = used.byKey[key];
  return {
    source: 'used',
    title: row.name || name,
    message: 'Name already used on a portal request: ' + (row.name || name)
  };
}

function findTakenName(name, context, actorName) {
  var hit = names.findDuplicateName(name, {
    requests: context.requests,
    index: context.index,
    excludeId: context.excludeId
  });
  if (hit) return hit;
  var reservedHit = findReservedHit(name, context.reserved, actorName);
  if (reservedHit) return reservedHit;
  var usedHit = findUsedHit(name, context.used);
  if (usedHit) {
    var current = names.findPortalDuplicate(name, context.requests, context.excludeId);
    if (!current) return usedHit;
  }
  var compact = generator.compactNameKey(name);
  if (!compact) return null;
  var taken = generator.collectTakenKeys({
    requests: context.requests,
    index: context.index,
    extraNames: context.extraNames,
    reservedNames: (context.reservedNames || []).filter(function (reservedName) {
      var rowKey = generator.compactNameKey(reservedName);
      var row = context.reserved && context.reserved.byKey ? context.reserved.byKey[rowKey] : null;
      return !(actorName && row && row.by && String(row.by) === String(actorName));
    }),
    usedNames: context.usedNames,
    excludeId: context.excludeId
  });
  if (generator.nameIsTaken(name, taken)) {
    return { source: 'taken', title: name, message: 'Name already used: ' + name };
  }
  return null;
}

async function reserveName(name, actorName) {
  var key = generator.compactNameKey(name);
  if (!key) throw fail('Please enter a design name.');
  var lastError = null;
  for (var attempt = 0; attempt < 6; attempt++) {
    var loaded = await loadReservedNames();
    var existing = loaded.byKey[key];
    if (existing && existing.by && actorName && String(existing.by) !== String(actorName)) {
      var taken = new Error('Name already reserved: ' + (existing.name || name));
      taken.status = 409;
      taken.code = 'NAME_RESERVED';
      throw taken;
    }
    loaded.byKey[key] = {
      name: name,
      by: actorName || '',
      at: nowIso(),
      until: Date.now() + RESERVATION_TTL_MS
    };
    try {
      await saveJsonBlob(loaded.file, { byKey: loaded.byKey, updatedAt: nowIso() });
      return loaded.byKey[key];
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not reserve this name. Please try again.');
}

async function rememberUsedName(name, requestId) {
  var key = generator.compactNameKey(name);
  if (!key) return;
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadUsedNames();
    if (!loaded.byKey[key]) {
      loaded.byKey[key] = { name: name, requestId: requestId || '', at: nowIso() };
    }
    try {
      await saveJsonBlob(loaded.file, { byKey: loaded.byKey, updatedAt: nowIso() });
      return;
    } catch (err) {
      lastError = err;
      if (!isPreconditionError(err)) throw err;
    }
  }
  throw lastError || new Error('Could not record the used name.');
}

async function pickUniqueName(state, actor, excludeNames) {
  var context = await uniquenessContext(state, '');
  var actorName = actor && actor.name ? actor.name : '';
  var reservedNames = (context.reservedNames || []).filter(function (reservedName) {
    var key = generator.compactNameKey(reservedName);
    var row = context.reserved.byKey[key];
    return !(row && row.by && String(row.by) === String(actorName));
  });
  var name = generator.suggestUniqueName({
    requests: context.requests,
    index: context.index,
    extraNames: context.extraNames,
    reservedNames: reservedNames,
    usedNames: context.usedNames,
    excludeNames: excludeNames || []
  });
  if (!name) throw fail('Could not find an unused design name. Please type a name instead.', 503);
  return name;
}

async function assignRequestName(request, previous, state, actor) {
  if (previous) return request;
  var actorName = actor && actor.name ? actor.name : '';
  var autoNamed = !!(request && request.autoNamed);
  var name = requestNameOf(request);
  if (!name && actor && actor.kind === 'bot' && !autoNamed) return request;
  if (!name && !autoNamed) throw fail('Please enter a design name.');

  var context = await uniquenessContext(state, request.id);
  if (autoNamed) {
    var taken = name ? findTakenName(name, context, actorName) : { message: 'blank' };
    if (!name || taken) {
      name = await pickUniqueName(state, actor, name ? [name] : []);
    }
    request.designName = name;
    request.autoNamed = true;
  } else if (name) {
    var hit = findTakenName(name, context, actorName);
    if (hit) throw fail(hit.message, 409);
  }

  if (name) {
    try {
      await reserveName(name, actorName);
    } catch (err) {
      if (autoNamed && err && (err.status === 409 || err.code === 'NAME_RESERVED')) {
        name = await pickUniqueName(state, actor, [name]);
        request.designName = name;
        await reserveName(name, actorName);
      } else {
        throw err;
      }
    }
    await rememberUsedName(name, request.id);
  }
  return request;
}

function assertNewRequestFields(request, previous, actor) {
  if (previous) return;
  if (actor && actor.kind === 'bot') return;
  var name = requestNameOf(request);
  if (!name && !request.autoNamed) throw fail('Please enter a design name.');
  if (!Array.isArray(request.brands) || !request.brands.length) throw fail('Pick at least one brand.');
}

function requestChanged(before, after) {
  if (!before || !after) return true;
  var keys = ['store', 'designName', 'productTitle', 'referenceUrl', 'series', 'price', 'notes', 'priority', 'status', 'draftUrl', 'liveUrl', 'shopifyUrl', 'zopoxoUrl', 'botNotes', 'approver', 'remakeRemarks', 'issueCategory', 'sku', 'podStock', 'autoNamed'];
  if (JSON.stringify(before.brands || []) !== JSON.stringify(after.brands || [])) return true;
  if (JSON.stringify(before.duplicateCheck || null) !== JSON.stringify(after.duplicateCheck || null)) return true;
  if (JSON.stringify(before.duplicateOf || null) !== JSON.stringify(after.duplicateOf || null)) return true;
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
    request = await assignRequestName(request, previous, state, actor);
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
    var loaded = await loadStateReady();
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
        if (body && (body.action === 'replaceState' || body.action === 'upsertRequest') && actor && actor.kind === 'bot' && Array.isArray(body.activity)) {
          var restoredEntries = body.activity.map(normalizeActivity).filter(function (row) { return row.id && row.action; }).slice(0, ACTIVITY_CAP);
          if (body.action === 'replaceState') {
            var actLoaded = await loadActivity();
            await saveJsonBlob(actLoaded.file, { entries: restoredEntries, updatedAt: nowIso() });
            activity = restoredEntries;
          } else {
            activity = await mergeActivity(restoredEntries);
          }
        } else {
          var log = activityForMutation(body, previousState, saved, actor, ip);
          activity = log.length ? await appendActivity(log) : undefined;
        }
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
  var loaded = await loadStateReady();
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
  var requests = loaded.state.requests;
  try { requests = await rewriteBlobImageUrls(requests); } catch (e) {}
  return {
    ok: true,
    requests: requests,
    trainingLog: loaded.state.trainingLog,
    updatedAt: loaded.state.updatedAt,
    activity: activity
  };
}

function requireBot(actor) {
  if (!actor || actor.kind !== 'bot') throw fail('This action is only available to the listing bot.', 403);
}

async function handleUploadImage(res, body, actor) {
  requireBot(actor);
  var id = safeImageId(body && (body.key || body.id));
  var contentType = String(body && body.contentType || '').toLowerCase();
  var dataBase64 = String(body && body.dataBase64 || '').replace(/\s+/g, '');
  if (!id) throw fail('Missing image key.');
  if (!/^image\/[a-z0-9.+-]+$/.test(contentType)) throw fail('Image content type is required.');
  if (!dataBase64) throw fail('Missing image data.');
  var buffer = Buffer.from(dataBase64, 'base64');
  if (!buffer.length) throw fail('Image data was empty.');
  var url = await saveImageBytes(id, contentType, buffer);
  send(res, 200, { ok: true, id: id, key: id, url: url });
}

async function handleImportActivity(res, body, actor) {
  requireBot(actor);
  var entries = Array.isArray(body && body.entries) ? body.entries : [];
  var activity = await mergeActivity(entries);
  send(res, 200, { ok: true, imported: entries.length, activity: activity });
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
  currentBaseUrl = requestBaseUrl(req);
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
      if (body && body.action === 'uploadImage') {
        await handleUploadImage(res, body, actor);
        return;
      }
      if (body && body.action === 'importActivity') {
        await handleImportActivity(res, body, actor);
        return;
      }
      var result = await mutate(body || {}, actor, ip);
      var saved = result.saved;
      if (!(body && body.silent === true && actor && actor.kind === 'bot')) {
        try {
          await deliverWebhooks(result.previousRequests, saved.requests);
        } catch (e) {}
      }
      var requests = saved.requests;
      try { requests = await rewriteBlobImageUrls(requests); } catch (e) {}
      send(res, 200, {
        ok: true,
        requests: requests,
        trainingLog: saved.trainingLog,
        updatedAt: saved.updatedAt,
        activity: result.activity
      });
      return;
    }
    if (req.method === 'GET') {
      if (queryParam(req, 'action') === 'image') {
        await serveImage(res, queryParam(req, 'id'));
        return;
      }
      if (!authenticate(req)) {
        send(res, 401, { ok: false, error: 'Please sign in.' });
        return;
      }
      if (queryParam(req, 'action') === 'checkName') {
        var name = String(queryParam(req, 'name') || '').trim();
        var excludeId = String(queryParam(req, 'excludeId') || '').trim();
        if (!name) {
          send(res, 200, { ok: true, duplicate: false, name: '' });
          return;
        }
        var loadedState = await loadStateReady();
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
      if (queryParam(req, 'action') === 'suggestName') {
        var actor = authenticate(req);
        var store = String(queryParam(req, 'store') || '').trim();
        var series = String(queryParam(req, 'series') || '').trim();
        var excludeRaw = String(queryParam(req, 'exclude') || '').trim();
        var excludeNames = excludeRaw ? excludeRaw.split(',').map(function (part) { return part.trim(); }).filter(Boolean) : [];
        var loadedForSuggest = await loadStateReady();
        var suggested = await pickUniqueName(loadedForSuggest.state, actor, excludeNames);
        try { await reserveName(suggested, actor && actor.name ? actor.name : ''); } catch (e) {
          suggested = await pickUniqueName(loadedForSuggest.state, actor, excludeNames.concat([suggested]));
          await reserveName(suggested, actor && actor.name ? actor.name : '');
        }
        send(res, 200, {
          ok: true,
          name: suggested,
          store: store,
          series: series,
          unique: true,
          autoNamed: true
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
