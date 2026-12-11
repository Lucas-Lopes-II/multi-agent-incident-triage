package shop.checkout;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import org.junit.jupiter.api.Test;

class ReceiptTest {
    @Test
    void showsTheTotalOfTheBasket() {
        Basket basket = new Basket(List.of(
                new Line("Coffee beans", 1250, 2),
                new Line("Mug", 2000, 1)));

        assertEquals("Total: 4500 cents", Receipt.format(basket));
    }
}
