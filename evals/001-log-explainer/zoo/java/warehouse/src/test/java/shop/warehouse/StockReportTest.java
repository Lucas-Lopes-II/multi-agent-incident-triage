package shop.warehouse;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.io.IOException;
import java.io.StringReader;
import org.junit.jupiter.api.Test;

class StockReportTest {
    @Test
    void addsUpTheUnitsOfEverySku() throws IOException {
        String export = """
                sku,quantity
                MUG-01,12
                BEANS-250,40
                GRINDER-02,3
                """;

        assertEquals(55, StockReport.totalUnits(new StringReader(export)));
    }
}
