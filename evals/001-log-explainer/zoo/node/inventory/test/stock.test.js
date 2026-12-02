import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reserve } from '../src/stock.js';

test('takes the reserved units out of the stock', () => {
  assert.deepEqual(reserve({ MUG: 5 }, 'MUG', 2), { MUG: 3 });
});

test('refuses to reserve more than is left', () => {
  assert.throws(() => reserve({ MUG: 1 }, 'MUG', 2), /Only 1 of MUG left/);
});

test('leaves the original stock unchanged', () => {
  const stock = { MUG: 5 };
  reserve(stock, 'MUG', 2);
  assert.deepEqual(stock, { MUG: 5 });
});
