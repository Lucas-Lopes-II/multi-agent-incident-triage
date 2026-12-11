package shipping

// Prices are in cents.
const pricePerKilo = 350

// Parcel is a package waiting to be shipped.
type Parcel struct {
	WeightGrams int
}

// Cost charges for every kilo the parcel starts, so 1,001 grams cost two kilos.
func Cost(parcel Parcel) int64 {
	kilos := (parcel.WeightGrams + 999) / 1000
	return kilos * pricePerKilo
}
