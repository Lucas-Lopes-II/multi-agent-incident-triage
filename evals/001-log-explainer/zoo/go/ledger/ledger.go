package ledger

// Entry is one line of the ledger. Amounts are in cents: credits are
// positive and debits negative.
type Entry struct {
	Description string
	Amount      int64
}

// Balance returns the sum of all entries.
func Balance(entries []Entry) int64 {
	var total int64
	for _, entry := range entries {
		total += entry.Amount
	}
	return total
}
