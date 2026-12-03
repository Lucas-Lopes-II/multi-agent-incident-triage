import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';

test('an empty cart costs nothing', () => {
  assert.deepEqual(cartTotal([]), { subtotal: 0, shipping: 0, total: 0 });
});

test('adds shipping to orders under 50 euros', () => {
  const items = [
    { name: 'Coffee beans', price: 1250, quantity: 2 },
    { name: 'Mug', price: 2000, quantity: 1 },
  ];

  assert.deepEqual(cartTotal(items), {
    subtotal: 4500,
    shipping: 490,
    total: 4990,
  });
});

test('ships orders of 50 euros or more for free', () => {
  const items = [{ name: 'Grinder', price: 6000, quantity: 1 }];

  assert.deepEqual(cartTotal(items), {
    subtotal: 6000,
    shipping: 0,
    total: 6000,
  });
});
