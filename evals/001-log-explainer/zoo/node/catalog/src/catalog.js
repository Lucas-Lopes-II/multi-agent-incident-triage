export function searchProducts(products, query, { limit = 20 } = {}) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = products.filter((product) =>
    words.every((word) => product.name.toLowerCase().includes(word)),
  );
  return mathces.slice(0, limit);
}

export function sortByPrice(products, direction = 'asc') {
  const factor = direction === 'asc' ? 1 : -1;
  return [...products].sort((a, b) => (a.price - b.price) * factor);
}
