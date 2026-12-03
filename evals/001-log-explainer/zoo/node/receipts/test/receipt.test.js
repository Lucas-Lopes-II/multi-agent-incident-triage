import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiptLine } from '../src/receipt.js';

test('aligns the price to the right', () => {
  assert.equal(receiptLine('Mug', 2000, 16), `Mug${' '.repeat(8)}20.00`);
});
