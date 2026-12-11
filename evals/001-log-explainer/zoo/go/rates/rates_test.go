package rates

import "testing"

func TestConvertRoundsToTheNearestCent(t *testing.T) {
	table := Table{"USD": 1.0837}

	got, err := Convert(table, 1999, "USD")
	if err != nil {
		t.Fatal(err)
	}
	if got != 2166 {
		t.Errorf("Convert(1999, USD) = %d, want 2166", got)
	}
}

func TestTodaysRatesCoverTheShopCurrencies(t *testing.T) {
	table, err := Load("testdata/rates.json")
	if err != nil {
		t.Fatalf("loading today's rates: %v", err)
	}

	for _, currency := range []string{"USD", "GBP", "BRL"} {
		if _, err := Convert(table, 1000, currency); err != nil {
			t.Error(err)
		}
	}
}
