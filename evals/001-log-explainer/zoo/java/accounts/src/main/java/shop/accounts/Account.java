package shop.accounts;

/** A customer's store credit. Amounts are in cents. */
public final class Account {
    private long balanceCents;

    public void deposit(long cents) {
        if (cents <= 0) {
            throw new IllegalArgumentException("A deposit must be positive, got " + cents);
        }
        balanceCents += cents;
    }

    public void withdraw(long cents) {
        if (cents > balanceCents) {
            throw new IllegalStateException(
                    "Cannot withdraw " + cents + " cents from a balance of " + balanceCents);
        }
        balanceCents -= cents;
    }

    public long balanceCents() {
        return balanceCents;
    }
}
