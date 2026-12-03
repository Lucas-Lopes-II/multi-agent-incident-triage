import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canMove } from '../src/orders.js';

test('a paid order can ship', () => {
  assert.equal(canMove('paid', 'shipped'), true);
});

test('a delivered order is final', () => {
  assert.equal(canMove('delivered', 'refunded'), false);
});
