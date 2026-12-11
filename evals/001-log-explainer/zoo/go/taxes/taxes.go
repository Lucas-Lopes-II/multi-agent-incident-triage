package taxes

import "fmt"

// VAT returns the tax on a net amount. Amounts are in cents and the rate is
// a whole percent, such as 23 for 23%.
func VAT(net int64, rate int64) int64 {
	return net * rate / 100
}

// Label is the line printed on a receipt.
func Label(net int64, rate int64) string {
	return fmt.Sprintf("VAT %d%%: %s cents", rate, VAT(net, rate))
}
