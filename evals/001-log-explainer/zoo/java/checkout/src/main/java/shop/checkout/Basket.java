package shop.checkout;

import java.util.List;

/** What the customer is about to buy. */
public record Basket(List<Line> lines) {
    /** The price of the products, before shipping. */
    public long subtotalCents() {
        return lines.stream().mapToLong(Line::amountCents).sum();
    }
}
