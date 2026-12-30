package dev.streamrr.collector;

import android.content.ComponentName;
import android.content.SharedPreferences;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.NotificationListenerService;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class PlaybackCollector extends NotificationListenerService {
    private ScheduledExecutorService scheduler;
    private ExecutorService sender;
    private ExecutorService imageSender;

    @Override public synchronized void onListenerConnected() {
        super.onListenerConnected();
        if (scheduler != null) return;
        scheduler = Executors.newSingleThreadScheduledExecutor();
        sender = Executors.newFixedThreadPool(4);
        imageSender = new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS, new SynchronousQueue<>());
        scheduler.scheduleWithFixedDelay(new Collection(sender, imageSender)::poll, 0, 10, TimeUnit.SECONDS);
    }

    @Override public void onListenerDisconnected() {
        stop();
        super.onListenerDisconnected();
    }

    @Override public void onDestroy() {
        stop();
        super.onDestroy();
    }

    private synchronized void stop() {
        if (scheduler != null) scheduler.shutdownNow();
        if (sender != null) sender.shutdownNow();
        if (imageSender != null) imageSender.shutdownNow();
        scheduler = null;
        sender = null;
        imageSender = null;
    }

    private final class Collection {
        private final ExecutorService sender;
        private final ExecutorService imageSender;
        private final MediaSessionManager manager = getSystemService(MediaSessionManager.class);
        private final ComponentName component = new ComponentName(PlaybackCollector.this, PlaybackCollector.class);
        private final SharedPreferences preferences = getSharedPreferences(SettingsActivity.PREFERENCES, MODE_PRIVATE);
        private final String device = installationId();
        private final Map<String, String> previous = new LinkedHashMap<>();
        private final Map<String, ArtworkAttempt> artworkAttempts = new HashMap<>();
        private CollectorConfig configured;

        Collection(ExecutorService sender, ExecutorService imageSender) {
            this.sender = sender;
            this.imageSender = imageSender;
        }

        void poll() {
            CollectorConfig config = currentConfig();
            if (!Objects.equals(configured, config)) {
                previous.clear();
                artworkAttempts.clear();
            }
            configured = config;
            if (config == null || manager == null) return;

            try {
                Map<String, Reading> readings = readPlayers();
                List<Reading> updates = new ArrayList<>();
                Map<String, String> active = new LinkedHashMap<>();
                for (Reading reading : readings.values()) {
                    if (reading.active() && active.size() < 8) {
                        active.put(reading.device(), reading.label());
                        updates.add(reading);
                        if (reading.artwork() == null) artworkAttempts.remove(reading.device());
                    }
                }
                for (Map.Entry<String, String> old : previous.entrySet()) {
                    if (active.containsKey(old.getKey())) continue;
                    Reading current = readings.get(old.getKey());
                    Reading terminal = current != null && !current.active() ? current :
                            new Reading(old.getKey(), old.getValue(), "unavailable", null, null);
                    updates.add(terminal);
                }
                artworkAttempts.keySet().retainAll(active.keySet());
                List<Callable<Delivery>> tasks = new ArrayList<>();
                for (Reading reading : updates) tasks.add(() -> send(config, reading));
                boolean accepted = true;
                List<Future<Delivery>> results = sender.invokeAll(tasks);
                for (int i = 0; i < results.size(); i++) {
                    try {
                        Delivery delivery = results.get(i).get();
                        accepted &= delivery.accepted();
                        if (delivery.artworkNeeded()) scheduleArtwork(config, updates.get(i));
                    } catch (ExecutionException unavailable) {
                        accepted = false;
                    }
                }
                if (!updates.isEmpty() && config.equals(currentConfig())) {
                    preferences.edit().putString(SettingsActivity.DELIVERY, accepted ? "accepted" : "unavailable").apply();
                }
                previous.clear();
                previous.putAll(active);
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException unavailable) {
                // A media session or permission can disappear while Android is answering.
            }
        }

        private void scheduleArtwork(CollectorConfig config, Reading reading) {
            Artwork artwork = reading.artwork();
            if (artwork == null) return;
            long now = SystemClock.elapsedRealtime();
            ArtworkAttempt attempt = artworkAttempts.get(reading.device());
            if (attempt != null && attempt.key().equals(artwork.key()) && now < attempt.retryAt()) return;
            try {
                imageSender.execute(() -> {
                    if (config.equals(currentConfig())) sendArtwork(config, reading.device(), artwork);
                });
                artworkAttempts.put(reading.device(), new ArtworkAttempt(artwork.key(), now + 60000));
            } catch (RejectedExecutionException busy) {
                // Try again after the next playback snapshot.
            }
        }

        private CollectorConfig currentConfig() {
            return CollectorConfig.from(preferences.getString(SettingsActivity.SERVER, ""),
                    preferences.getString(SettingsActivity.TOKEN, ""));
        }

        private String installationId() {
            String saved = preferences.getString("installation-id", "");
            if (!saved.isEmpty()) return saved;
            String generated = UUID.randomUUID().toString();
            preferences.edit().putString("installation-id", generated).apply();
            return generated;
        }

        private Map<String, Reading> readPlayers() {
            Map<String, Reading> readings = new LinkedHashMap<>();
            Map<String, Integer> instances = new HashMap<>();
            List<MediaController> sessions = manager.getActiveSessions(component);
            for (int i = 0; i < Math.min(16, sessions.size()); i++) {
                MediaController controller = sessions.get(i);
                String app = controller.getPackageName();
                if (app == null || app.isEmpty() || app.length() > 200) continue;
                int instance = instances.merge(app, 1, Integer::sum);
                String id = readerId(device, app, instance);
                try {
                    readings.put(id, read(controller, id, app));
                } catch (RuntimeException | JSONException unavailable) {
                    readings.put(id, new Reading(id, app, "unavailable", null, null));
                }
            }
            return readings;
        }
    }

    private record ArtworkAttempt(String key, long retryAt) {}

    private record Delivery(boolean accepted, boolean artworkNeeded) {
        private static final Delivery FAILED = new Delivery(false, false);
    }

    private record Reading(String device, String label, String state, JSONObject attributes, Artwork artwork) {
        boolean active() {
            return state.equals("playing") || state.equals("paused") || state.equals("buffering");
        }
    }

    private static Reading read(MediaController controller, String device, String app) throws JSONException {
        PlaybackState status = controller.getPlaybackState();
        if (status == null) return new Reading(device, app, "unavailable", null, null);
        String state = switch (status.getState()) {
            case PlaybackState.STATE_PLAYING -> "playing";
            case PlaybackState.STATE_PAUSED -> "paused";
            case PlaybackState.STATE_BUFFERING, PlaybackState.STATE_CONNECTING -> "buffering";
            case PlaybackState.STATE_STOPPED, PlaybackState.STATE_NONE -> "idle";
            case PlaybackState.STATE_ERROR, PlaybackState.STATE_FAST_FORWARDING, PlaybackState.STATE_REWINDING,
                    PlaybackState.STATE_SKIPPING_TO_NEXT, PlaybackState.STATE_SKIPPING_TO_PREVIOUS,
                    PlaybackState.STATE_SKIPPING_TO_QUEUE_ITEM -> "unavailable";
            default -> "unavailable";
        };
        if (!state.equals("playing") && !state.equals("paused") && !state.equals("buffering")) {
            return new Reading(device, app, state, null, null);
        }

        JSONObject attributes = new JSONObject().put("app_id", app).put("app_name", app).put("media_content_type", "other");
        MediaMetadata metadata = controller.getMetadata();
        Artwork artwork = null;
        if (metadata != null) {
            String title = Playback.title(metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE));
            if (title == null) title = Playback.title(metadata.getString(MediaMetadata.METADATA_KEY_TITLE));
            attributes.put("media_title", title);
            long duration = metadata.getLong(MediaMetadata.METADATA_KEY_DURATION);
            Playback.Progress progress = Playback.progress(duration,
                    status.getPosition(), status.getLastPositionUpdateTime(), SystemClock.elapsedRealtime(),
                    state.equals("playing"), status.getPlaybackSpeed());
            if (progress != null) {
                attributes.put("media_duration", progress.duration());
                attributes.put("media_position", progress.position());
            }
            try {
                artwork = Artwork.from(metadata, app, title, duration);
            } catch (RuntimeException unavailable) {
                // Keep the playback preview if optional artwork metadata is unavailable.
            }
        }
        return new Reading(device, app, state, attributes, artwork);
    }

    private static String readerId(String device, String app, int instance) {
        return "android-" + Playback.sha256(device + "\n" + app + "\n" + instance).substring(0, 32);
    }

    private static Delivery send(CollectorConfig config, Reading reading) {
        try {
            JSONObject playback = new JSONObject().put("state", reading.state());
            JSONObject attributes = reading.attributes() != null ? reading.attributes() : new JSONObject();
            playback.put("attributes", attributes.put("manufacturer", Build.MANUFACTURER));
            JSONObject body = new JSONObject().put("device", reading.device()).put("label", reading.label())
                    .put("playback", playback);
            if (reading.artwork() != null) body.put("artworkKey", reading.artwork().key());
            return post(config, config.endpoint(), body, reading.artwork() != null);
        } catch (IOException | JSONException unavailable) {
            return Delivery.FAILED;
        }
    }

    private static void sendArtwork(CollectorConfig config, String device, Artwork artwork) {
        byte[] image = artwork.encode();
        if (image == null) return;
        try {
            JSONObject body = new JSONObject().put("device", device).put("key", artwork.key()).put("type", "image/jpeg")
                    .put("data", Base64.getEncoder().encodeToString(image));
            post(config, config.endpoint().resolve("artwork"), body, false);
        } catch (IOException | JSONException unavailable) {
            // The playback snapshot already succeeded. An image is optional.
        }
    }

    private static Delivery post(CollectorConfig config, URI endpoint, JSONObject content, boolean checkArtwork)
            throws IOException {
        byte[] body = content.toString().getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = (HttpURLConnection) endpoint.toURL().openConnection(java.net.Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(3500);
            connection.setReadTimeout(3500);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Authorization", "Bearer " + config.token());
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(body.length);
            try (var output = connection.getOutputStream()) {
                output.write(body);
            }
            if (connection.getResponseCode() != 202) return Delivery.FAILED;
            return new Delivery(true, checkArtwork && artworkNeeded(connection));
        } finally {
            connection.disconnect();
        }
    }

    private static boolean artworkNeeded(HttpURLConnection connection) {
        try (var input = connection.getInputStream()) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[512];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (body.size() + count > 1024) return false;
                body.write(buffer, 0, count);
            }
            return new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8)).optBoolean("artworkNeeded");
        } catch (IOException | JSONException unavailable) {
            return false;
        }
    }
}
