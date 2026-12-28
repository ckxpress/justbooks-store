'use strict';

// Run with `npm run test:3ook`.

const assert = require('assert');
const { newTitles } = require('./new-3ook');
const { parse } = require('./adapters/3ook');

const held = [{ ref: '0xa' }, { ref: '0xb' }];
const ids = (feed) => newTitles(feed, held).map((b) => b.id);

assert.deepStrictEqual(ids([{ id: '0xa', name: '甲' }, { id: '0xb', name: '乙' }]), []);
assert.deepStrictEqual(ids([{ id: '0xa', name: '甲' }, { id: '0xc', name: '丙' }]), ['0xc'], 'a new title');
assert.deepStrictEqual(ids([{ id: '0xa', name: '改名' }]), [], 'a changed or removed title waits for the weekly run');

// Whatever the import drops must not count as new.
const odd = [{ id: '0xd', name: ' ' }, { id: '0xe' }, { name: '無號' }, null, { id: '0xf', name: { zh: '戊' } }];
assert.deepStrictEqual(ids(odd), ['0xf']);
assert.strictEqual(parse({ text: JSON.stringify(odd), dataset: { id: '3ook' }, source: {} }).length, 1);

console.log('new-3ook: ok');
