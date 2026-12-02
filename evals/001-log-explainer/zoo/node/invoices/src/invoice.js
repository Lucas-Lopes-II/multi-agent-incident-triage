import currency from 'currency.js';

const euros = (value) => currency(value, { symbol: '€ ' });

/** The invoice total with VAT, formatted for print. */
export function invoiceTotal(lines, vatRate = 0.23) {
  const net = lines.reduce(
    (sum, line) => sum.add(euros(line.price).multiply(line.quantity)),
    euros(0),
  );
  return net.multiply(1 + vatRate).format();
}
