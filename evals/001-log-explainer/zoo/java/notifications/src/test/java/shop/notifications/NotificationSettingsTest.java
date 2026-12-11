package shop.notifications;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class NotificationSettingsTest {
    @Test
    void readsTheSettingsFile(@TempDir Path directory) throws IOException {
        Path file = directory.resolve("notifications.properties");
        Files.writeString(file, "smtp.host=mail.test\nsms.enabled=true\n");

        assertEquals(new NotificationSettings("mail.test", true), NotificationSettings.load(file));
    }

    @Test
    void usesDefaultsForMissingKeys(@TempDir Path directory) throws IOException {
        Path file = directory.resolve("notifications.properties");
        Files.writeString(file, "");

        assertEquals(new NotificationSettings("localhost", false), NotificationSettings.load(file));
    }
}
