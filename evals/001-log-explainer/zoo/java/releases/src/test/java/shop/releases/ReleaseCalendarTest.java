package shop.releases;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class ReleaseCalendarTest {
    private static final LocalDate LAUNCH = LocalDate.of(2027, 3, 1);

    @Test
    void sellsFromTheLaunchDay() {
        assertFalse(ReleaseCalendar.canBuy(LAUNCH, LAUNCH.minusDays(1)));
        assertTrue(ReleaseCalendar.canBuy(LAUNCH, LAUNCH));
    }

    @Test
    void takesPreOrdersInTheLast30Days() {
        assertFalse(ReleaseCalendar.canPreOrder(LAUNCH, LAUNCH.minusDays(31)));
        assertTrue(ReleaseCalendar.canPreOrder(LAUNCH, LAUNCH.minusDays(30)));
        assertFalse(ReleaseCalendar.canPreOrder(LAUNCH, LAUNCH));
    }
}
