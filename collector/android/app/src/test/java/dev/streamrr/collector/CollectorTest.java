package dev.streamrr.collector;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class CollectorTest {
    @Test public void acceptsOnlyAnHttpsOriginAndACollectorKey() {
        String key = "a".repeat(32);
        CollectorConfig config = CollectorConfig.from("https://streamrr.example.test:8443/", key);
        assertNotNull(config);
        assertEquals("https://streamrr.example.test:8443/api/collector/players", config.endpoint().toString());
        for (String invalid : new String[] {"http://streamrr.example.test", "https://user@streamrr.example.test",
                "https://streamrr.example.test/path", "https://streamrr.example.test/?a=b",
                "https://streamrr.example.test/#unsafe"}) {
            assertNull(CollectorConfig.from(invalid, key));
        }
        assertNull(CollectorConfig.from("https://streamrr.example.test", "short"));
    }

    @Test public void omitsTitlesThatExposeMediaLocations() {
        assertEquals("Example episode", Playback.title("  Example episode  "));
        assertNull(Playback.title("https://example.test/video?credential=fixture"));
        assertNull(Playback.title("file:///private/movie.mkv"));
        assertNull(Playback.title("C:\\private\\movie.mkv"));
    }

    @Test public void calculatesProgressOnlyWhenThePlayerExposesAValidTimeline() {
        assertEquals(new Playback.Progress(1200, 14), Playback.progress(1200000, 12000, 3000, 5000, true, 1));
        assertEquals(new Playback.Progress(1200, 12), Playback.progress(1200000, 12000, 3000, 5000, false, 1));
        assertEquals(new Playback.Progress(1200, 1200), Playback.progress(1200000, 1199000, 3000, 5000, true, 1));
        assertNull(Playback.progress(0, 12000, 3000, 5000, true, 1));
        assertNull(Playback.progress(1200000, -1, 3000, 5000, true, 1));
    }

    @Test public void artworkKeysAreStableAndDistinguishEpisodes() {
        String app = "com.netflix.ninja";
        String id = "https://example.test/series?credential=fixture";
        String first = Playback.artworkKey(app, id, "Example series", "Episode 1", 1200000);
        assertEquals(first, Playback.artworkKey(app, id, "Example series", "Episode 1", 1200000));
        assertEquals(64, first.length());
        assertNotEquals(first, Playback.artworkKey(app, id, "Example series", "Episode 2", 1200000));
        assertNotEquals(first, Playback.artworkKey(app, "episode-2", "Example series", "Episode 1", 1200000));
        assertNull(Playback.artworkKey(app, null, null, null, 0));
    }

    @Test public void thumbnailsPreserveTheirAspectRatioAndAreNeverUpscaled() {
        assertEquals(new Playback.Size(320, 180), Playback.thumbnailSize(1920, 1080));
        assertEquals(new Playback.Size(180, 320), Playback.thumbnailSize(1080, 1920));
        assertEquals(new Playback.Size(120, 80), Playback.thumbnailSize(120, 80));
        assertEquals(new Playback.Size(1, 320), Playback.thumbnailSize(1, 12000));
    }
}
