const test = require('node:test');
const assert = require('node:assert/strict');
const names = require('../lib/name-index');
const generator = require('../lib/name-generator');

test('builds a large pool of two-word premium names', function () {
  assert.ok(generator.ALL_CANDIDATES.length > 1000);
  generator.ALL_CANDIDATES.slice(0, 40).forEach(function (name) {
    assert.match(name, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
    assert.equal(generator.isGeneratedName(name), true);
  });
  assert.equal(generator.ALL_CANDIDATES.indexOf('Velvet Dusk') >= 0, true);
  assert.equal(generator.ALL_CANDIDATES.indexOf('Ivory Bloom') >= 0, true);
});

test('never uses blocked brand, celebrity, or shell words', function () {
  generator.ALL_CANDIDATES.forEach(function (name) {
    name.split(' ').forEach(function (word) {
      assert.equal(!!generator.BLOCKED_WORDS[word.toLowerCase()], false);
    });
  });
});

test('treats names as taken when case or spacing differs', function () {
  var taken = generator.collectTakenKeys({
    requests: [{ id: 'REQ-101', designName: 'Velvet Dusk' }],
    extraNames: ['ivory  bloom']
  });
  assert.equal(generator.nameIsTaken('velvet dusk', taken), true);
  assert.equal(generator.nameIsTaken('VELVET  DUSK', taken), true);
  assert.equal(generator.nameIsTaken('Ivory Bloom', taken), true);
  assert.equal(generator.nameIsTaken('Amber Tide', taken), false);
});

test('skips portal requests, store titles, reserved names, and used names', function () {
  var index = names.emptyIndex();
  names.addTitle(index, 'boldacc.co', 'Velvet Dusk - Prisma');
  var suggested = generator.suggestUniqueName({
    requests: [{ id: 'REQ-102', designName: 'Ivory Bloom' }],
    index: index,
    reservedNames: ['Amber Tide'],
    usedNames: ['Pearl Grove'],
    extraNames: ['Satin Vale'],
    random: function () { return 0; }
  });
  assert.ok(suggested);
  assert.notEqual(generator.compactNameKey(suggested), generator.compactNameKey('Velvet Dusk'));
  assert.notEqual(generator.compactNameKey(suggested), generator.compactNameKey('Ivory Bloom'));
  assert.notEqual(generator.compactNameKey(suggested), generator.compactNameKey('Amber Tide'));
  assert.notEqual(generator.compactNameKey(suggested), generator.compactNameKey('Pearl Grove'));
  assert.notEqual(generator.compactNameKey(suggested), generator.compactNameKey('Satin Vale'));
});

test('returns an empty string when every candidate is taken', function () {
  var suggested = generator.suggestUniqueName({
    usedNames: generator.ALL_CANDIDATES
  });
  assert.equal(suggested, '');
});
