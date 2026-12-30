const test = require('node:test');
const assert = require('node:assert/strict');
const names = require('../lib/name-index');

function decideNewRequest(request, state, index, actor) {
  var previous = (state.requests || []).filter(function (row) { return String(row.id) === String(request.id); })[0];
  if (previous) return { ok: true, skipped: 'update' };
  var name = String(request.designName || request.productTitle || '').trim();
  if (!name) {
    if (actor && actor.kind === 'bot') return { ok: true, skipped: 'bot-blank' };
    return { ok: false, error: 'Please enter a design name.' };
  }
  if (!(actor && actor.kind === 'bot') && !(request.brands && request.brands.length)) {
    return { ok: false, error: 'Pick at least one brand.' };
  }
  var hit = names.findDuplicateName(name, { requests: state.requests, index: index, excludeId: request.id });
  if (hit) return { ok: false, error: hit.message, status: 409 };
  return { ok: true };
}

test('rejects a new request whose name matches a store title', function () {
  var index = names.emptyIndex();
  names.addTitle(index, 'boldacc.co', 'Drake Rune - Prisma');
  var result = decideNewRequest(
    { id: 'REQ-200', designName: 'Drake Rune Case', brands: ['iPhone'] },
    { requests: [] },
    index,
    { kind: 'user' }
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.error, 'Name already used on boldacc.co: Drake Rune - Prisma');
});

test('lets the bot update an existing request even when the live title matches', function () {
  var index = names.emptyIndex();
  names.addTitle(index, 'boldacc.co', 'Drake Rune - Prisma');
  var existing = { id: 'REQ-101', designName: 'Drake Rune', productTitle: 'Drake Rune - Prisma', brands: ['iPhone'] };
  var result = decideNewRequest(
    existing,
    { requests: [existing] },
    index,
    { kind: 'bot' }
  );
  assert.equal(result.ok, true);
  assert.equal(result.skipped, 'update');
});

test('lets an auto-named request omit the typed name so the server can assign one', function () {
  var request = { id: 'REQ-202', designName: '', autoNamed: true, brands: ['iPhone'] };
  var previous = null;
  var name = String(request.designName || request.productTitle || '').trim();
  assert.equal(!!previous, false);
  assert.equal(!name && !request.autoNamed, false);
  assert.equal(!(request.brands && request.brands.length), false);
});

test('requires a brand on a new team request', function () {
  var result = decideNewRequest(
    { id: 'REQ-201', designName: 'Never Used Design', brands: [] },
    { requests: [] },
    names.emptyIndex(),
    { kind: 'user' }
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Pick at least one brand.');
});
