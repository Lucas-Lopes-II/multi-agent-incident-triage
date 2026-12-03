const NEXT_STATUS = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'refunded'],
  shipped: ['delivered'],
};

export function canMove(from, to) {
  return NEXT_STATUS[from]?.includes(to) ?? false;
}
