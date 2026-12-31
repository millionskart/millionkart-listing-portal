/**
 * Millions Listing Portal — Google Apps Script backend (POD-Only Phase 1)
 *
 * Connects millionkart-listing-portal.html to a Google Sheet with two tabs:
 *   - Requests     (one row per listing request)
 *   - TrainingLog  (one row per "Remake (With Changes)" remark)
 *
 * Setup:
 *   1. Open the Google Sheet → Extensions → Apps Script.
 *   2. Paste this whole file and save.
 *   3. Deploy → New deployment → Web app → Execute as: Me → Who has access: Anyone → Deploy.
 *   4. Copy the Web App URL (ends in /exec) into the portal's "Google Sheet Sync & Setup" tab.
 *
 * Optional: set SPREADSHEET_ID below only if the script is NOT bound to the Sheet
 * (i.e. created from script.google.com instead of Extensions → Apps Script).
 *
 * Security: this file contains no passwords, API keys, tokens or OTPs.
 * Do not add any credentials here or in the Sheet.
 */

var SPREADSHEET_ID = ''; // leave blank when the script is bound to the Sheet

var REQUESTS_SHEET = 'Requests';
var TRAINING_SHEET = 'TrainingLog';

var REQUEST_HEADERS = [
  'Request ID', 'Created At', 'Updated At', 'Store', 'Design Name', 'Product Title', 'Image URLs', 'Thumbnail',
  'Image Mode', 'Reference Listing URL', 'Shell / Series', 'Target Models', 'Phone Colour', 'Case Colours',
  'Selling Price', 'Compare-at Price', 'Requested By', 'Priority', 'Notes', 'Status', 'POD Stock', 'SKU',
  'Grade A Score', 'Grade', 'Rubric JSON', 'SEO Title', 'Meta Description', 'Draft URL', 'Shopify URL', 'Zopoxo URL',
  'Bot Notes', 'Approver', 'Approved At', 'Live At', 'Remake Remarks', 'Issue Category', 'Remake Count', 'Sample'
];

var TRAINING_HEADERS = [
  'Log ID', 'Date/Time', 'Request ID', 'Store', 'Product', 'Issue Category', 'Remarks', 'Submitted By',
  'Training Status', 'Updated At'
];

var ALLOWED_STORES = ['boldacc.co', 'alphacases.in', 'prettyplz.in', 'millioncases.com'];
var ALLOWED_STATUSES = ['Pending', 'In Progress', 'Needs Info', 'Needs OTP', 'Needs Anchor Approval', 'Draft Ready',
  'Approved → Publishing', 'Live', 'Remake Requested', 'Duplicate / Rejected'];

var MAX_CELL_CHARS = 49000; // Google Sheets cell limit is 50,000 characters

/* ------------------------------------------------------------------ */
/* HTTP entry points                                                   */
/* ------------------------------------------------------------------ */

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || 'ping';
    if (action === 'ping') return json_(ping_());
    if (action === 'list') return json_(withLock_(function () { return snapshot_(); }));
    return json_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    var body = {};
    if (e && e.postData && e.postData.contents) body = JSON.parse(e.postData.contents);
    var action = body.action || 'sync';
    var result = withLock_(function () {
      if (action === 'sync') {
        upsertRequests_(body.requests || []);
        upsertTraining_(body.training || []);
        return snapshot_();
      }
      if (action === 'upsertRequests') {
        upsertRequests_(body.requests || []);
        return snapshot_();
      }
      if (action === 'upsertTraining') {
        upsertTraining_(body.training || []);
        return snapshot_();
      }
      if (action === 'list') return snapshot_();
      return { ok: false, error: 'Unknown action: ' + action };
    });
    return json_(result);
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Run once manually from the Apps Script editor to create the tabs and headers. */
function setupSheets() {
  getSheet_(REQUESTS_SHEET, REQUEST_HEADERS);
  getSheet_(TRAINING_SHEET, TRAINING_HEADERS);
}

/* ------------------------------------------------------------------ */
/* Core                                                                */
/* ------------------------------------------------------------------ */

function ping_() {
  var ss = getSpreadsheet_();
  getSheet_(REQUESTS_SHEET, REQUEST_HEADERS);
  getSheet_(TRAINING_SHEET, TRAINING_HEADERS);
  return { ok: true, sheetName: ss.getName(), time: new Date().toISOString() };
}

function snapshot_() {
  return {
    ok: true,
    requests: readRequests_(),
    training: readTraining_(),
    time: new Date().toISOString()
  };
}

function getSpreadsheet_() {
  if (SPREADSHEET_ID) return SpreadsheetApp.openById(SPREADSHEET_ID);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('No active spreadsheet. Bind this script to the Sheet or set SPREADSHEET_ID.');
  return ss;
}

function getSheet_(name, headers) {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {
    // Make sure every expected header exists (append missing ones to the right).
    var existing = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(String);
    var missing = headers.filter(function (h) { return existing.indexOf(h) < 0; });
    if (missing.length) {
      sh.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
  }
  return sh;
}

function readTable_(sh) {
  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return { headers: sh.getRange(1, 1, 1, Math.max(1, lastCol)).getValues()[0].map(String), rows: [] };
  var values = sh.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0].map(String);
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var obj = {};
    var empty = true;
    for (var c = 0; c < headers.length; c++) {
      var v = values[i][c];
      if (v instanceof Date) v = v.toISOString();
      obj[headers[c]] = v;
      if (v !== '' && v != null) empty = false;
    }
    if (!empty) rows.push({ rowIndex: i + 1, data: obj });
  }
  return { headers: headers, rows: rows };
}

function joinList_(v) {
  if (Array.isArray(v)) return v.join(' | ');
  return v == null ? '' : String(v);
}

function splitList_(v) {
  if (Array.isArray(v)) return v;
  return String(v || '').split('|').map(function (s) { return s.trim(); }).filter(String);
}

function isTrue_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

function clip_(v) {
  var s = v == null ? '' : v;
  if (typeof s === 'string' && s.length > MAX_CELL_CHARS) return '';
  return s;
}

/* ---------- Requests ---------- */

function requestToRowObj_(r) {
  var score = (r.score === '' || r.score == null) ? '' : Number(r.score);
  var mode = r.imageMode === 'anchor' || String(r.imageMode).indexOf('generate') >= 0
    ? '1 reference photo → generate 8 angles' : 'Ready multi-angle images';
  return {
    'Request ID': String(r.id || ''),
    'Created At': r.createdAt || '',
    'Updated At': r.updatedAt || r.createdAt || '',
    'Store': r.store || '',
    'Design Name': r.designName || '',
    'Product Title': r.productTitle || '',
    'Image URLs': clip_(joinList_(r.imageUrls)),
    'Thumbnail': clip_(r.thumbnail || ''),
    'Image Mode': mode,
    'Reference Listing URL': r.referenceUrl || '',
    'Shell / Series': r.series || '',
    'Target Models': joinList_(r.models),
    'Phone Colour': r.phoneColour || '',
    'Case Colours': joinList_(r.caseColours),
    'Selling Price': r.price == null ? '' : r.price,
    'Compare-at Price': r.compareAt == null ? '' : r.compareAt,
    'Requested By': r.requestedBy || '',
    'Priority': r.priority || 'Normal',
    'Notes': r.notes || '',
    'Status': ALLOWED_STATUSES.indexOf(r.status) >= 0 ? r.status : 'Pending',
    'POD Stock': r.podStock || '',
    'SKU': r.sku || '',
    'Grade A Score': score,
    'Grade': score === '' ? '' : gradeOf_(score),
    'Rubric JSON': r.rubric ? clip_(typeof r.rubric === 'string' ? r.rubric : JSON.stringify(r.rubric)) : '',
    'SEO Title': r.seoTitle || '',
    'Meta Description': r.metaDescription || '',
    'Draft URL': r.draftUrl || '',
    'Shopify URL': r.shopifyUrl || '',
    'Zopoxo URL': r.zopoxoUrl || '',
    'Bot Notes': r.botNotes || '',
    'Approver': r.approver || '',
    'Approved At': r.approvedAt || '',
    'Live At': r.liveAt || '',
    'Remake Remarks': r.remakeRemarks || '',
    'Issue Category': r.issueCategory || '',
    'Remake Count': Number(r.remakeCount || 0),
    'Sample': r.sample ? 'TRUE' : 'FALSE'
  };
}

function rowObjToRequest_(o) {
  var rubric = null;
  if (o['Rubric JSON']) { try { rubric = JSON.parse(o['Rubric JSON']); } catch (e) { rubric = null; } }
  return {
    id: String(o['Request ID'] || ''),
    createdAt: String(o['Created At'] || ''),
    updatedAt: String(o['Updated At'] || o['Created At'] || ''),
    store: String(o['Store'] || ''),
    designName: String(o['Design Name'] || ''),
    productTitle: String(o['Product Title'] || ''),
    imageUrls: splitList_(o['Image URLs']),
    thumbnail: String(o['Thumbnail'] || ''),
    imageMode: String(o['Image Mode'] || '').indexOf('generate') >= 0 ? 'anchor' : 'ready',
    referenceUrl: String(o['Reference Listing URL'] || ''),
    series: String(o['Shell / Series'] || ''),
    models: splitList_(o['Target Models']),
    phoneColour: String(o['Phone Colour'] || ''),
    caseColours: splitList_(o['Case Colours']),
    price: o['Selling Price'] === '' || o['Selling Price'] == null ? '' : o['Selling Price'],
    compareAt: o['Compare-at Price'] === '' || o['Compare-at Price'] == null ? '' : o['Compare-at Price'],
    requestedBy: String(o['Requested By'] || ''),
    priority: String(o['Priority'] || 'Normal'),
    notes: String(o['Notes'] || ''),
    status: String(o['Status'] || 'Pending'),
    podStock: String(o['POD Stock'] || ''),
    sku: String(o['SKU'] || ''),
    score: o['Grade A Score'] === '' || o['Grade A Score'] == null ? null : Number(o['Grade A Score']),
    rubric: rubric,
    seoTitle: String(o['SEO Title'] || ''),
    metaDescription: String(o['Meta Description'] || ''),
    draftUrl: String(o['Draft URL'] || ''),
    shopifyUrl: String(o['Shopify URL'] || ''),
    zopoxoUrl: String(o['Zopoxo URL'] || ''),
    botNotes: String(o['Bot Notes'] || ''),
    approver: String(o['Approver'] || ''),
    approvedAt: String(o['Approved At'] || ''),
    liveAt: String(o['Live At'] || ''),
    remakeRemarks: String(o['Remake Remarks'] || ''),
    issueCategory: String(o['Issue Category'] || ''),
    remakeCount: Number(o['Remake Count'] || 0),
    sample: isTrue_(o['Sample'])
  };
}

function readRequests_() {
  var sh = getSheet_(REQUESTS_SHEET, REQUEST_HEADERS);
  return readTable_(sh).rows.map(function (r) { return rowObjToRequest_(r.data); }).filter(function (r) { return r.id; });
}

function upsertRequests_(list) {
  if (!list || !list.length) return;
  var sh = getSheet_(REQUESTS_SHEET, REQUEST_HEADERS);
  var table = readTable_(sh);
  var headers = table.headers;
  var index = {};
  table.rows.forEach(function (r) { var id = String(r.data['Request ID'] || ''); if (id) index[id] = r; });

  list.forEach(function (req) {
    if (!req || !req.id) return;
    if (req.store && ALLOWED_STORES.indexOf(req.store) < 0) return; // Phase 1 stores only
    var rowObj = requestToRowObj_(req);
    var existing = index[String(req.id)];
    if (existing) {
      var incoming = String(rowObj['Updated At'] || '');
      var current = String(existing.data['Updated At'] || '');
      if (incoming && current && incoming < current) return; // sheet has a newer change
      var merged = headers.map(function (h) {
        if (Object.prototype.hasOwnProperty.call(rowObj, h)) {
          var v = rowObj[h];
          // Keep an existing thumbnail/images if the portal sent none (e.g. large local uploads are not synced).
          if ((h === 'Thumbnail' || h === 'Image URLs') && v === '' && existing.data[h]) return existing.data[h];
          return safeCell_(v);
        }
        return existing.data[h] == null ? '' : existing.data[h];
      });
      sh.getRange(existing.rowIndex, 1, 1, headers.length).setValues([merged]);
    } else {
      var row = headers.map(function (h) { return Object.prototype.hasOwnProperty.call(rowObj, h) ? safeCell_(rowObj[h]) : ''; });
      sh.appendRow(row);
      index[String(req.id)] = { rowIndex: sh.getLastRow(), data: rowObj };
    }
  });
}

/* ---------- Training log ---------- */

function trainingToRowObj_(t) {
  return {
    'Log ID': String(t.id || ''),
    'Date/Time': t.at || '',
    'Request ID': t.requestId || '',
    'Store': t.store || '',
    'Product': t.product || '',
    'Issue Category': t.category || 'Other',
    'Remarks': t.remarks || '',
    'Submitted By': t.by || '',
    'Training Status': t.status === 'Trained & Applied' ? 'Trained & Applied' : 'Queued for Bot Training',
    'Updated At': t.updatedAt || t.at || ''
  };
}

function rowObjToTraining_(o) {
  return {
    id: String(o['Log ID'] || ''),
    at: String(o['Date/Time'] || ''),
    updatedAt: String(o['Updated At'] || o['Date/Time'] || ''),
    requestId: String(o['Request ID'] || ''),
    store: String(o['Store'] || ''),
    product: String(o['Product'] || ''),
    category: String(o['Issue Category'] || 'Other'),
    remarks: String(o['Remarks'] || ''),
    by: String(o['Submitted By'] || ''),
    status: String(o['Training Status'] || 'Queued for Bot Training')
  };
}

function readTraining_() {
  var sh = getSheet_(TRAINING_SHEET, TRAINING_HEADERS);
  return readTable_(sh).rows.map(function (r) { return rowObjToTraining_(r.data); }).filter(function (t) { return t.id; });
}

function upsertTraining_(list) {
  if (!list || !list.length) return;
  var sh = getSheet_(TRAINING_SHEET, TRAINING_HEADERS);
  var table = readTable_(sh);
  var headers = table.headers;
  var index = {};
  table.rows.forEach(function (r) { var id = String(r.data['Log ID'] || ''); if (id) index[id] = r; });

  list.forEach(function (t) {
    if (!t || !t.id) return;
    var rowObj = trainingToRowObj_(t);
    var existing = index[String(t.id)];
    if (existing) {
      var incoming = String(rowObj['Updated At'] || '');
      var current = String(existing.data['Updated At'] || '');
      if (incoming && current && incoming < current) return;
      var merged = headers.map(function (h) {
        return Object.prototype.hasOwnProperty.call(rowObj, h) ? safeCell_(rowObj[h]) : (existing.data[h] == null ? '' : existing.data[h]);
      });
      sh.getRange(existing.rowIndex, 1, 1, headers.length).setValues([merged]);
    } else {
      sh.appendRow(headers.map(function (h) { return Object.prototype.hasOwnProperty.call(rowObj, h) ? safeCell_(rowObj[h]) : ''; }));
      index[String(t.id)] = { rowIndex: sh.getLastRow(), data: rowObj };
    }
  });
}

/* ---------- Utilities ---------- */

function gradeOf_(score) {
  score = Number(score);
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

/** Prevent spreadsheet formula injection from user-entered text. */
function safeCell_(v) {
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v == null ? '' : v;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
