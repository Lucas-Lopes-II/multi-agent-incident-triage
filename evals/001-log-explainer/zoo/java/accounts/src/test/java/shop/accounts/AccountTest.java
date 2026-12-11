package shop.accounts;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

class AccountTest {
    @Test
    void keepsTheBalanceAfterDepositsAndWithdrawals() {
        Account account = new Account();
        account.deposit(5000);
        account.withdraw(1250);

        assertEquals(3750, account.balanceCents());
    }

    @Test
    void refusesToWithdrawMoreThanTheBalance() {
        Account account = new Account();
        account.deposit(1000);

        assertThrows(IllegalStateException.class, () -> account.withdraw(1001));
        assertEquals(1000, account.balanceCents());
    }
}
