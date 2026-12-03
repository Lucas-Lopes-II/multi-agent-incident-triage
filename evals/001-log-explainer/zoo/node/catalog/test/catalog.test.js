import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchProducts, sortByPrice } from '../src/catalog.js';

const products = [
  { name: 'Ceramic mug', price: 2000 },
  { name: 'Travel mug', price: 2500 },
  { name: 'Coffee beans', price: 1250 },
];

test('finds the products that match every word of the query', () => {
  assert.deepEqual(
    searchProducts(products, 'travel MUG').map((product) => product.name),
    ['Travel mug'],
  );
});

test('sorts by price, the most expensive first', () => {
  assert.deepEqual(
    sortByPrice(products, 'desc').map((product) => product.price),
    [2500, 2000, 1250],
  );
});
