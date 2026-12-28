/**
 * Millionkart Listing Portal — shared Vercel Blob API
 *
 * GET  /api/portal  -> current shared queue
 * POST /api/portal  -> upsertRequest | upsertTraining | replaceState | clearAll
 * PUT  /api/portal  -> same mutations, used when a listing changes status
 *
 * Photos sent as data URLs are stored as their own blobs under portal/images/.
 * No passwords, API keys, or tokens belong in this file.
 */

const crypto = require('crypto');
const { list, put, get } = require('@vercel/blob');

const STATE_PATH = 'portal/state.json';
const IMAGE_PREFIX = 'portal/images/';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const THUMB_LIMIT = 150 * 1024;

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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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

async function findStateBlob() {
  var listed = await list({ prefix: STATE_PATH });
  var blobs = listed && listed.blobs ? listed.blobs : [];
  for (var i = 0; i < blobs.length; i++) {
    if (blobs[i].pathname === STATE_PATH) return blobs[i];
  }
  return blobs[0] || null;
}

async function readBlobText(blob) {
  try {
    var res = await fetch(blob.url + (blob.url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
    if (res.ok) return await res.text();
  } catch (e) {}
  var got = await get(blob.pathname || STATE_PATH, { access: 'public', useCache: false });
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

async function loadState() {
  var blob = await findStateBlob();
  if (!blob) return { state: emptyState(), etag: null };
  var text = await readBlobText(blob);
  var parsed;
  try { parsed = JSON.parse(text); } catch (e) { parsed = {}; }
  return {
    state: {
      requests: Array.isArray(parsed.requests) ? parsed.requests.map(normalizeRequest) : [],
      trainingLog: Array.isArray(parsed.trainingLog) ? parsed.trainingLog : (Array.isArray(parsed.training) ? parsed.training : []),
      updatedAt: parsed.updatedAt || nowIso()
    },
    etag: blob.etag || null
  };
}

async function saveState(state, etag) {
  var payload = {
    requests: state.requests || [],
    trainingLog: state.trainingLog || [],
    updatedAt: nowIso()
  };
  var options = {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json'
  };
  if (etag) options.ifMatch = etag;
  await put(STATE_PATH, JSON.stringify(payload), options);
  return payload;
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
  return req;
}

function keepFilled(next, prev, key) {
  if (!prev) return;
  if ((next[key] == null || next[key] === '') && prev[key]) next[key] = prev[key];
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

function assignTrainingId(state, entry) {
  var item = Object.assign({}, entry || {});
  var existing = (state.trainingLog || []).filter(function (t) { return String(t.id) === String(item.id); })[0];
  if (!item.id || (existing && String(existing.at || '') !== String(item.at || ''))) {
    item.id = nextId(state.trainingLog, 'TRN-', 3);
  }
  return item;
}

async function applyAction(state, body) {
  var action = body && body.action;
  if (action === 'upsertRequest') {
    if (!body.request || typeof body.request !== 'object') throw new Error('Missing request.');
    var request = assignRequestId(state, body.request);
    request = normalizeRequest(request);
    request = await persistRequestImages(request);
    state.requests = mergeById(state.requests, request);
    return state;
  }
  if (action === 'upsertTraining') {
    var entry = body.entry || body.training;
    if (!entry || typeof entry !== 'object') throw new Error('Missing feedback note.');
    entry = assignTrainingId(state, entry);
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

function isApprovedStatus(status) {
  var value = String(status || '');
  return value === 'Approved' || value === 'Approved → Publishing';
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

async function mutate(body) {
  var lastError = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    var loaded = await loadState();
    var previousRequests = loaded.state.requests.slice();
    var next = await applyAction({
      requests: loaded.state.requests.slice(),
      trainingLog: loaded.state.trainingLog.slice(),
      updatedAt: loaded.state.updatedAt
    }, body);
    try {
      var saved = await saveState(next, loaded.etag);
      return { saved: saved, previousRequests: previousRequests };
    } catch (err) {
      lastError = err;
      var name = err && err.name ? String(err.name) : '';
      if (name.indexOf('Precondition') < 0 && String(err && err.message || '').indexOf('ifMatch') < 0 && String(err && err.message || '').indexOf('ETag') < 0) {
        throw err;
      }
    }
  }
  throw lastError || new Error('Could not save because another update landed at the same time. Please try again.');
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.end();
    return;
  }
  try {
    if (req.method === 'GET') {
      var loaded = await loadState();
      send(res, 200, {
        ok: true,
        requests: loaded.state.requests,
        trainingLog: loaded.state.trainingLog,
        updatedAt: loaded.state.updatedAt
      });
      return;
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      var body = await readBody(req);
      var result = await mutate(body || {});
      var saved = result.saved;
      try {
        await deliverWebhooks(result.previousRequests, saved.requests);
      } catch (e) {}
      send(res, 200, {
        ok: true,
        requests: saved.requests,
        trainingLog: saved.trainingLog,
        updatedAt: saved.updatedAt
      });
      return;
    }
    send(res, 405, { ok: false, error: 'Use GET, POST, or PUT.' });
  } catch (err) {
    send(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
  }
};
