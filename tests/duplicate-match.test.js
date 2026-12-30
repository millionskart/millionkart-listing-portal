const test = require('node:test');
const assert = require('node:assert/strict');
const duplicates = require('../lib/duplicate-match');

test('parses the legacy duplicateCheck.match string into name, store, and url', function () {
  var rows = duplicates.parseMatchString('Dark Smoke - Crystal — https://millioncases.com/products/dark-smoke-crystal');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Dark Smoke - Crystal');
  assert.equal(rows[0].store, 'millioncases.com');
  assert.equal(rows[0].url, 'https://millioncases.com/products/dark-smoke-crystal');
});

test('parses several legacy matches from one string', function () {
  var rows = duplicates.parseMatchString(
    'Dark Smoke - Crystal — https://millioncases.com/products/dark-smoke-crystal | Dark Smoke - Prisma — https://boldacc.co/products/dark-smoke-prisma'
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[1].name, 'Dark Smoke - Prisma');
  assert.equal(rows[1].store, 'boldacc.co');
});

test('keeps a structured duplicateOf list and fills a missing store from the url', function () {
  var rows = duplicates.normalizeDuplicateOf([
    { name: 'Dark Smoke - Prisma', url: 'https://alphacases.in/products/dark-smoke-prisma-3' }
  ]);
  assert.deepEqual(rows, [{
    name: 'Dark Smoke - Prisma',
    store: 'alphacases.in',
    url: 'https://alphacases.in/products/dark-smoke-prisma-3'
  }]);
});

test('resolves duplicateOf from the legacy match when the structured field is absent', function () {
  var rows = duplicates.resolveDuplicateOf({
    duplicateCheck: { status: 'duplicate', match: 'Dark Smoke - Crystal — https://millioncases.com/products/dark-smoke-crystal' }
  });
  assert.equal(rows[0].name, 'Dark Smoke - Crystal');
});

test('prefers structured duplicateOf over the legacy match string', function () {
  var rows = duplicates.resolveDuplicateOf({
    duplicateOf: [{ name: 'Dark Smoke - Prisma', store: 'boldacc.co', url: 'https://boldacc.co/products/dark-smoke-prisma' }],
    duplicateCheck: { status: 'duplicate', match: 'Other Name — https://example.com/products/other' }
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Dark Smoke - Prisma');
});

test('treats issueCategory Duplicate design as a design duplicate', function () {
  assert.equal(duplicates.isDesignDuplicate({ issueCategory: 'Duplicate design' }), true);
  assert.equal(duplicates.isDesignDuplicate({ duplicateCheck: { status: 'duplicate' } }), true);
  assert.equal(duplicates.isNameDuplicate({ issueCategory: 'Duplicate design' }), false);
});

test('detects a name duplicate from category, status, or the already-used match text', function () {
  assert.equal(duplicates.isNameDuplicate({ issueCategory: 'Duplicate name' }), true);
  assert.equal(duplicates.isNameDuplicate({ duplicateCheck: { status: 'name_duplicate', match: 'Name already used: Shadow Armor' } }), true);
  assert.equal(duplicates.isDesignDuplicate({ duplicateCheck: { status: 'duplicate', match: 'Name already used: Shadow Armor' } }), false);
});

test('parses Name already used match text', function () {
  var rows = duplicates.parseMatchString('Name already used on boldacc.co: Drake Rune - Prisma');
  assert.equal(rows[0].name, 'Drake Rune - Prisma');
  assert.equal(rows[0].store, 'boldacc.co');
});

test('backfills REQ-107 with the three Dark Smoke product pages', function () {
  var request = { id: 'REQ-107', designName: 'Shadow Armor Prisma', requestedBy: 'Nitesh' };
  assert.equal(duplicates.applyKnownBackfill(request), true);
  assert.equal(request.duplicateOf.length, 3);
  assert.equal(request.duplicateOf[0].name, 'Dark Smoke - Crystal');
  assert.equal(request.duplicateOf[2].url, 'https://alphacases.in/products/dark-smoke-prisma-3');
  assert.equal(duplicates.applyKnownBackfill(request), false);
});

test('does not backfill other requests', function () {
  var request = { id: 'REQ-108', designName: 'Shadow Armor Prisma' };
  assert.equal(duplicates.applyKnownBackfill(request), false);
  assert.equal(request.duplicateOf, undefined);
});
