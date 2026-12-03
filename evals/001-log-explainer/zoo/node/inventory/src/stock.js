/** Takes `quantity` units of `sku` out of the stock, or throws if there are not enough. */
export function reserve(stock, sku, quantity) {
  const available = stock[sku] ?? 0;
  if (quantity > available) {
    throw new Error(
      `Only ${available} of ${sku} left, cannot reserve ${quantity}`,
    );
  }
  return { ...stock, [sku]: available - quantity };
}
