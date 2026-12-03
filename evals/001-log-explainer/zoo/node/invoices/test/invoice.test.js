import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoiceTotal } from '../src/invoice.js';

test('adds VAT to the lines of the invoice', () => {
  const lines = [
    { name: 'Coffee beans', price: 12.5, quantity: 2 },
    { name: 'Mug', price: 20, quantity: 1 },
  ];

  assert.equal(invoiceTotal(lines), '€ 55.35');
});
