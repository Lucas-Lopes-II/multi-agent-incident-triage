package coupons

// Discount returns how much a coupon takes off a price. The price is in
// cents and the percent is a whole number, such as 15 for 15%.
func Discount(price int64, percent int64) int64 {
	return price * percent / 100
}
