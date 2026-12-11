package shipping

import "testing"

func TestCostChargesEveryStartedKilo(t *testing.T) {
	tests := []struct {
		weightGrams int
		want        int64
	}{
		{weightGrams: 1000, want: 350},
		{weightGrams: 1001, want: 700},
		{weightGrams: 2500, want: 1050},
	}

	for _, test := range tests {
		got := Cost(Parcel{WeightGrams: test.weightGrams})
		if got != test.want {
			t.Errorf("Cost(%d g) = %d, want %d", test.weightGrams, got, test.want)
		}
	}
}
