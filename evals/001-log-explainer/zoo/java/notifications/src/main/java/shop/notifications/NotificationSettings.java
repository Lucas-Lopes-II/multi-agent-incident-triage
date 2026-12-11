package shop.notifications;

import java.io.IOException;
import java.io.Reader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

/** How the shop sends notifications, read from a properties file. */
public record NotificationSettings(String smtpHost, boolean smsEnabled) {
    public static NotificationSettings load(Path file) throws IOException {
        Properties properties = new Properties();
        try (Reader reader = Files.newBufferedReader(file)) {
            properties.load(reader);
        }
        return new NotificationSettings(
                properties.getProperty("smtp.host", "localhost"),
                Boolean.parseBoolean(properties.getProperty("sms.enabled", "false")));
    }
}
