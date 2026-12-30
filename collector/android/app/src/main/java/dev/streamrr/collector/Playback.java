package dev.streamrr.collector;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.regex.Pattern;

final class Playback {
    private static final long MAX_DURATION_MS = 8 * 60 * 60 * 1000;
    private static final Pattern LOCATION = Pattern.compile(
            "^(?:[a-z][a-z0-9+.-]*://|[a-z]:[/\\\\]|[/\\\\])", Pattern.CASE_INSENSITIVE);

    record Progress(double duration, double position) {}
    record Size(int width, int height) {}

    private Playback() {}

    static String title(String value) {
        if (value == null) return null;
        String title = value.trim();
        if (title.isEmpty() || LOCATION.matcher(title).find()) return null;
        return title.substring(0, Math.min(200, title.length()));
    }

    static Progress progress(long duration, long position, long updated, long now, boolean playing, float speed) {
        if (duration <= 0 || duration > MAX_DURATION_MS || position < 0 || position > duration + 15000) return null;
        long offset = playing && speed == 1 && updated > 0 && now >= updated ? Math.min(duration, now - updated) : 0;
        return new Progress(duration / 1000.0, Math.min(duration, position + offset) / 1000.0);
    }

    static Size thumbnailSize(int width, int height) {
        double scale = Math.min(1, 320.0 / Math.max(width, height));
        return new Size(Math.max(1, (int) Math.round(width * scale)), Math.max(1, (int) Math.round(height * scale)));
    }

    static String artworkKey(String app, String mediaId, String title, String subtitle, long duration) {
        String identifier = mediaId != null && mediaId.length() <= 2048 ? mediaId : "";
        String display = title != null ? title : "";
        if (identifier.isEmpty() && display.isEmpty()) return null;
        String secondary = subtitle != null ? subtitle : "";
        return sha256(app + ":" + identifier.length() + ":" + identifier + ":" + display.length() + ":" + display +
                ":" + secondary.length() + ":" + secondary + ":" + duration);
    }

    static String sha256(String value) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(64);
            for (byte part : hash) {
                hex.append(Character.forDigit((part >>> 4) & 0xf, 16));
                hex.append(Character.forDigit(part & 0xf, 16));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
