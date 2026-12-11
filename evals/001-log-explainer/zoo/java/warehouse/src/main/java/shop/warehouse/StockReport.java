package shop.warehouse;

import java.io.IOException;
import java.io.Reader;
import org.apache.commons.csv.CSVFormat;
import org.apache.commons.csv.CSVRecord;

/** Reads the nightly stock export, a CSV file with "sku" and "quantity" columns. */
public final class StockReport {
    private static final CSVFormat EXPORT_FORMAT =
            CSVFormat.DEFAULT.builder().setHeader().setSkipHeaderRecord(true).get();

    private StockReport() {}

    public static long totalUnits(Reader export) throws IOException {
        long total = 0;
        for (CSVRecord row : EXPORT_FORMAT.parse(export)) {
            total += Long.parseLong(row.get("quantity"));
        }
        return total;
    }
}
