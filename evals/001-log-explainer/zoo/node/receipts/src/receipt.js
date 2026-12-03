import leftPad from 'left-pad';

/** One line of a printed receipt: the item on the left, its price aligned right. */
export function receiptLine(name, cents, width = 32) {
  const price = (cents / 100).toFixed(2);
  return name + leftPad(price, width - name.length);
}
