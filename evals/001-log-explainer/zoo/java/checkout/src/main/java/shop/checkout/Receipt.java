package shop.checkout;

import java.util.List;

/** Prints the receipt of a sample basket, so the build can be checked by running it. */
public final class Receipt {
    private Receipt() {}

    static String format(Basket basket) {
        return "Total: %d cents".formatted(basket.totalCents());
    }

    public static void main(String[] args) {
        Basket basket = new Basket(List.of(
                new Line("Coffee beans", 1250, 2),
                new Line("Mug", 2000, 1)));
        System.out.println(format(basket));
    }
}
