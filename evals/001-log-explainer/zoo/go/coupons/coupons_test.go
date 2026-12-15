package coupons

import "testing"

func TestDiscount(t *testing.T) {
	tests := []struct {
		name    string
		price   int64
		percent int64
		want    int64
	}{
		{name: "no discount", price: 2500, percent: 0, want: 0},
		{name: "whole cents", price: 2000, percent: 10, want: 200},
		{name: "rounds to the nearest cent", price: 1999, percent: 15, want: 300},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := Discount(test.price, test.percent)
			if got != test.want {
				t.Errorf("Discount(%d, %d) = %d, want %d", test.price, test.percent, got, test.want)
			}
		})
	}
}
