package shop.releases;

import java.time.LocalDate;

/** Decides when customers can order a product that hasn't launched yet. */
public final class ReleaseCalendar {
    private static final int PRE_ORDER_DAYS = 30;

    private ReleaseCalendar() {}

    public static boolean canBuy(LocalDate launch, LocalDate today) {
        return !today.isBefore(launch);
    }

    public static boolean canPreOrder(LocalDate launch, LocalDate today) {
        return today.isBefore(launch) && !today.plusDays(PRE_ORDER_DAYS).isBefore(launch);
    }
}
