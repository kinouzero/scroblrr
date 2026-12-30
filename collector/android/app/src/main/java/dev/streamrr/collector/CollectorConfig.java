package dev.streamrr.collector;

import java.net.URI;
import java.util.regex.Pattern;

record CollectorConfig(URI endpoint, String token) {
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]{32,256}");

    @Override public String toString() {
        return "CollectorConfig";
    }

    static CollectorConfig from(String server, String token) {
        if (server == null || token == null) return null;
        try {
            URI origin = URI.create(server.trim());
            String path = origin.getRawPath();
            if (!"https".equalsIgnoreCase(origin.getScheme()) || origin.getHost() == null ||
                    origin.getPort() > 65535 || origin.getRawUserInfo() != null ||
                    origin.getRawQuery() != null || origin.getRawFragment() != null ||
                    path == null || !(path.isEmpty() || path.equals("/")) ||
                    !TOKEN.matcher(token.trim()).matches()) {
                return null;
            }
            return new CollectorConfig(origin.resolve("/api/collector/players"), token.trim());
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }
}
