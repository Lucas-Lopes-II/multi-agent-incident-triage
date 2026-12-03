// Prices are in cents.
const FREE_SHIPPING_FROM = 5000;
const SHIPPING_FEE = 490;

export function cartTotal(items) {
  const subtotal = items.reduce((sum, item) => sum + item.price, 0);
  const shipping =
    subtotal === 0 || subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING_FEE;
  return { subtotal, shipping, total: subtotal + shipping };
}
