package rates

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
)

// Table maps a currency code to how much of that currency one euro buys.
type Table map[string]float64

// Load reads a table of rates from a JSON file.
func Load(path string) (Table, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	var table Table
	if err := json.Unmarshal(data, &table); err != nil {
		return nil, fmt.Errorf("reading %s: %w", path, err)
	}
	return table, nil
}

// Convert turns euro cents into cents of another currency, rounded to the
// nearest cent.
func Convert(table Table, euroCents int64, currency string) (int64, error) {
	rate, ok := table[currency]
	if !ok {
		return 0, fmt.Errorf("no rate for %s", currency)
	}
	return int64(math.Round(float64(euroCents) * rate)), nil
}
