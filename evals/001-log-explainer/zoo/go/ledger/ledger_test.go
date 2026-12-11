package ledger

import "testing"

func TestBalanceOfAnEmptyLedgerIsZero(t *testing.T) {
	if got := Balance(nil); got != 0 {
		t.Errorf("Balance(nil) = %d, want 0", got)
	}
}

func TestBalanceSubtractsDebits(t *testing.T) {
	entries := []Entry{
		{Description: "Order 1042", Amount: 4990},
		{Description: "Refund 1042", Amount: -1250},
		{Description: "Order 1043", Amount: 2000},
	}

	if got := Balance(entries); got != 5740 {
		t.Errorf("Balance(entries) = %d, want 5740", got)
	}
}
