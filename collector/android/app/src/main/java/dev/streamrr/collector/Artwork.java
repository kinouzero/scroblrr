package dev.streamrr.collector;

import android.graphics.Bitmap;
import android.media.MediaMetadata;

import java.io.ByteArrayOutputStream;

record Artwork(String key, MediaMetadata metadata) {
    private static final String[] BITMAP_KEYS = {MediaMetadata.METADATA_KEY_DISPLAY_ICON,
            MediaMetadata.METADATA_KEY_ART, MediaMetadata.METADATA_KEY_ALBUM_ART};
    private static final int MAX_BYTES = 96 * 1024;
    private static final int[] JPEG_QUALITIES = {82, 66, 50};

    static Artwork from(MediaMetadata metadata, String app, String title, long duration) {
        String subtitle = Playback.title(metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE));
        String key = Playback.artworkKey(app, metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_ID), title, subtitle, duration);
        if (key == null) return null;
        for (String bitmapKey : BITMAP_KEYS) {
            if (metadata.containsKey(bitmapKey)) return new Artwork(key, metadata);
        }
        return null;
    }

    byte[] encode() {
        for (String bitmapKey : BITMAP_KEYS) {
            try {
                Bitmap bitmap = metadata.getBitmap(bitmapKey);
                if (bitmap == null || bitmap.isRecycled()) continue;
                byte[] encoded = toJpeg(bitmap);
                if (encoded != null) return encoded;
            } catch (RuntimeException unavailable) {
                // Try another embedded image without resolving a media URI.
            }
        }
        return null;
    }

    private static byte[] toJpeg(Bitmap original) {
        Playback.Size size = Playback.thumbnailSize(original.getWidth(), original.getHeight());
        Bitmap scaled = original;
        if (size.width() != original.getWidth() || size.height() != original.getHeight()) {
            scaled = Bitmap.createScaledBitmap(original, size.width(), size.height(), true);
        }
        try {
            ByteArrayOutputStream stream = new ByteArrayOutputStream();
            for (int quality : JPEG_QUALITIES) {
                if (scaled.compress(Bitmap.CompressFormat.JPEG, quality, stream) &&
                        stream.size() > 0 && stream.size() <= MAX_BYTES) return stream.toByteArray();
                stream.reset();
            }
            return null;
        } finally {
            if (scaled != original) scaled.recycle();
        }
    }
}
