const test = require('node:test');
const assert = require('node:assert/strict');
const names = require('../lib/name-index');

test('includes millioncases.com in the duplicate-check store crawl', function () {
  assert.equal(names.TITLE_STORES.indexOf('millioncases.com') >= 0, true);
});

test('strips the shell suffix and normalises case, cover, and punctuation', function () {
  assert.equal(names.stripShellSuffix('Drake Rune - Prisma'), 'Drake Rune');
  assert.equal(names.normalizeDesignName('Drake Rune - Prisma'), 'drake rune');
  assert.equal(names.normalizeDesignName('Zen Cat - Patina Series'), 'zen cat');
  assert.equal(names.normalizeDesignName('Alpine Husky - Glaze Series'), 'alpine husky');
  assert.equal(names.normalizeDesignName('Drake Rune Case'), 'drake rune');
  assert.equal(names.normalizeDesignName('drake-rune cover!'), 'drake rune');
  assert.equal(names.normalizeDesignName('Azure Elegance - Minimal Series'), 'azure elegance');
  assert.equal(names.namesMatch('Black Leather Case', 'Black Leather Cover - Spectra'), true);
  assert.equal(names.namesMatch('Drake Rune', 'Scarlet Comic Wall'), false);
});

test('finds a duplicate portal request by design name or product title', function () {
  var requests = [
    { id: 'REQ-101', store: 'boldacc.co', designName: 'Drake Rune', productTitle: '' },
    { id: 'REQ-102', store: 'alphacases.in', designName: '', productTitle: 'Soft Alloy - Crystal' }
  ];
  var byName = names.findDuplicateName('drake rune case', { requests: requests });
  assert.equal(byName.source, 'portal');
  assert.match(byName.message, /portal request/);
  var byTitle = names.findDuplicateName('Soft Alloy', { requests: requests });
  assert.equal(byTitle.title, 'Soft Alloy - Crystal');
  var self = names.findDuplicateName('Drake Rune', { requests: requests, excludeId: 'REQ-101' });
  assert.equal(self, null);
});

test('finds a duplicate store title after stripping the shell suffix', function () {
  var index = names.emptyIndex();
  names.addTitle(index, 'boldacc.co', 'Drake Rune - Prisma');
  names.addTitle(index, 'peeperly.in', 'Blooming Sakura Harmony - Rainbow Series');
  var hit = names.findDuplicateName('Drake Rune Cover', { requests: [], index: index });
  assert.equal(hit.source, 'store');
  assert.equal(hit.store, 'boldacc.co');
  assert.equal(hit.message, 'Name already used on boldacc.co: Drake Rune - Prisma');
  var other = names.findDuplicateName('Blooming Sakura Harmony', { requests: [], index: index });
  assert.equal(other.store, 'peeperly.in');
  assert.equal(names.findDuplicateName('Brand New Design', { requests: [], index: index }), null);
});

test('paginates products.json until a page is empty', async function () {
  var pages = {
    1: { products: [{ title: 'One - Prisma' }, { title: 'Two - Prisma' }] },
    2: { products: [{ title: 'Three - Spectra' }] },
    3: { products: [] }
  };
  var seen = [];
  var titles = await names.fetchStoreTitles('boldacc.co', async function (url) {
    seen.push(url);
    var page = Number(new URL(url).searchParams.get('page'));
    return {
      ok: true,
      status: 200,
      json: async function () { return pages[page] || { products: [] }; }
    };
  });
  assert.deepEqual(titles, ['One - Prisma', 'Two - Prisma', 'Three - Spectra']);
  assert.equal(seen.length, 3);
  assert.match(seen[0], /limit=250&page=1/);
});

test('builds a title index from mocked store catalogs', async function () {
  var index = await names.buildTitleIndex(async function (url) {
    var host = new URL(url).hostname;
    var page = Number(new URL(url).searchParams.get('page'));
    var products = page === 1 ? [{ title: host.split('.')[0] + ' Design - Prisma' }] : [];
    return { ok: true, status: 200, json: async function () { return { products: products }; } };
  });
  assert.equal(index.stores['boldacc.co'], 1);
  var hit = names.findStoreDuplicate('boldacc Design Case', index);
  assert.equal(hit.store, 'boldacc.co');
  assert.equal(names.indexIsFresh(index, 6 * 60 * 60 * 1000), true);
});
