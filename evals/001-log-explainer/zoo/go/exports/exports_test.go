package exports

import "testing"

func TestHeader(t *testing.T) {
	want := "order_id,customer,total,currency"
	if got := Header(); got != want {
		t.Errorf("Header() = %q, want %q", got, want)
	}
}
