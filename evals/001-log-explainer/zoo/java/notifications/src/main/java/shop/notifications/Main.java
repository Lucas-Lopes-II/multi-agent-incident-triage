package shop.notifications;

import java.nio.file.Path;

/** Starts the notifier with the settings file named in NOTIFICATIONS_CONFIG. */
public final class Main {
    private static final String DEFAULT_CONFIG = "config/notifications.properties";

    private Main() {}

    public static void main(String[] args) throws Exception {
        String config = System.getenv().getOrDefault("NOTIFICATIONS_CONFIG", DEFAULT_CONFIG);
        NotificationSettings settings = NotificationSettings.load(Path.of(config));
        System.out.printf("Notifier ready: email through %s, SMS %s%n",
                settings.smtpHost(), settings.smsEnabled() ? "on" : "off");
    }
}
