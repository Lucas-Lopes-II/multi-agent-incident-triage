package shop.checkout;

/** One product in the basket. Prices are in cents. */
public record Line(String product, long priceCents, int quantity) {
    long amountCents() {
        return priceCents * quantity;
    }
}
