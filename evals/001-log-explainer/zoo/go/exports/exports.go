package exports

import "strings"

//go:generate go run gen.go

// Header is the first line of the orders CSV export.
func Header() string {
	return strings.Join(Columns, ",")
}
