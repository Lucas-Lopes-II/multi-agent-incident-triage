package taxes

import "testing"

func TestVAT(t *testing.T) {
	if got := VAT(10000, 23); got != 2300 {
		t.Errorf("VAT(10000, 23) = %d, want 2300", got)
	}
}

func TestLabel(t *testing.T) {
	if got := Label(10000, 23); got != "VAT 23%: 2300 cents" {
		t.Errorf("Label(10000, 23) = %q, want %q", got, "VAT 23%: 2300 cents")
	}
}
