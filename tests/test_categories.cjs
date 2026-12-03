'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cats = require('../electron/categories.cjs');

test('categories start with the defaults and attach to captures, adding new names to the list', () => {
  const lib = {};
  assert.deepEqual(cats.snapshot(lib).list, cats.DEFAULT_CATEGORIES);
  cats.setForCapture(lib, 'c_1', ['work', 'Side project', 'Work']);
  assert.deepEqual(lib.captureCategories.c_1, ['Work', 'Side project'], 'matched case-insensitively, kept as listed, no repeats');
  assert.ok(lib.categories.includes('Side project'));
  cats.setForCapture(lib, 'c_1', []);
  assert.equal(lib.captureCategories.c_1, undefined);
  assert.throws(() => cats.setForCapture(lib, 'c_1', ['x'.repeat(41)]), /1 to 40/);
  assert.throws(() => cats.setForCapture(lib, '', ['Work']), /Unknown capture/);
});

test('renaming or removing a category in Settings updates every capture', () => {
  const lib = { categories: ['Work', 'Health', 'Family'], captureCategories: { a: ['Work', 'Health'], b: ['Health'], c: ['Family'] } };
  cats.setList(lib, ['Job', 'Family'], { Work: 'Job' });
  assert.deepEqual(lib.categories, ['Job', 'Family']);
  assert.deepEqual(lib.captureCategories, { a: ['Job'], c: ['Family'] });
  assert.throws(() => cats.setList(lib, [' ']), /1 to 40/);
});
