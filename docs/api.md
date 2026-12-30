# HTTP API and webhook contract

The server and the dashboard use the same origin. Use HTTPS outside loopback. The server validates the host and the browser's Origin header. Send a JSON object with `Content-Type: application/json` for POST requests. The default request limit is 8 KiB. Keep credentials out of URLs.

Most errors have the form `{"error":"…"}`. Use the HTTP status to decide how to respond. Invalid fields return 400, invalid authentication 401, a forbidden origin or operation 403, missing resources 404, stale state 409, oversized input 413, unsupported content type 415 and rate limiting 429. Use backoff on 429 and 503. Reuse an existing watch ID after a timeout.

## Account API

Use a normal browser session from local login, OIDC or a passkey. Local clients can POST `/api/login` with `username` and `password` and retain the HTTP-only session cookie until logout or expiration. `GET /api/me` reports the current session. `POST /api/logout` with `{}` revokes it. Collector and metrics credentials do not grant account access. No account identifier is needed in these routes.

| Request | Contract |
| --- | --- |
| `GET /api/status?history=all&page=1` | Returns `historyPage` with `items`, `total`, `page`, `pageCount` and `source`. A page contains up to 20 local watches. The dashboard groups the results after pagination. The response includes `dashboard`, `privateUntil`, `identificationAlerts`, `releaseAlerts`, `hideSpoilers`, `automatic.players` and `automatic.waiting`. |
| `GET /api/events` | Server-sent events for this session's account. Refresh the status snapshot on `ready` and `changed`. Ignore `heartbeat` messages. |
| `GET /api/library?q=&page=1&repeats=0` | Search the account's history by title, platform or episode code. The optional query is limited to 200 characters. Use `repeats=1` for repeated items including their first viewing. Returns `items` (up to 20), `page`, `pageCount`, `total`, `repeats` and `repeatedSeconds`. Each item has a one-based `viewing` and total `viewings` across services. A page beyond the results returns the last available page, or page 1 for an empty search. |
| `GET /api/series` | Returns `continueWatching`, `upcoming`, `loading`, `incomplete` and `limited`. A result has the prior watch `id`, series `title`, `episode`, broadcast `at` in Unix milliseconds and `dateOnly`. Format date-only values as UTC calendar dates. `episodeTitle` is optional and omitted in spoiler mode. While loading, wait five seconds before refreshing. |
| `GET /api/activity` | Up to seven days of observed `sessions` (128 maximum) with up to 64 timeline events each, plus `readers` grouped by reader and platform. Event times use Unix milliseconds. Positions, observed durations and cumulative `deliverySeconds` use seconds. Divide by `deliveries` for an average only when positive. Empty during private mode. |
| `GET /api/diagnostic` | Downloads `scroblrr-diagnostic.json` with aggregate session counts, identification backlog, provider and delivery counts, plus the backup status for administrators. |
| `GET /api/media?id=<watch-id>` | Account-owned watch with `title`, `platform`, optional `episode`, `targets`, `synopsis`, `genres`, `status`, `completeCatalog`, `seasons`, `watchedCount` and `totalCount`. Episode entries include `number`, `watched` and `available`. With no episode catalog, use the local watched count only. |
| `GET /api/poster?id=<watch-id>` | Image bytes or 204 when artwork is unavailable. |
| `GET /api/statistics?month=2026-01&zone=Europe%2FParis` | All-time totals and the selected local calendar month. Omit both query parameters for totals only. |
| `GET /api/statistics/series?offset=0` | Up to four series, most recently watched first. When `more` is true, add the length of `items` to the offset. Use each `watchId` to request the media details. |
| `GET /api/statistics/year?year=2026&zone=Europe%2FParis` | Year 1900–2199 and IANA time zone required. Returns totals, observed seconds, measured and classified watch counts, 12 monthly and 24 hourly completion counts, top genres and series. When `enriching` is true, allow several seconds before reloading. |
| `GET /api/health` | Account diagnostics. Administrators also receive `lan` when the embedded collector is enabled and `backup` with `status` (`waiting`, `checking`, `verified` or `failed`) and optional ISO 8601 `checkedAt`. For an unauthenticated liveness check, use `GET /health`. |
| `POST /api/connections/test` | Send `service` (`simkl`, `floppy`, `yamtrack` or `tmdb`) and optional `config`. Returns `{"ok":true}` after a successful [connection test](../README.md#test-a-connection). |
| `POST /api/dashboard` | Send `{"order":["playing","history","readers","sync"],"hidden":["sync"]}`. Include each section once in the order and keep at least one visible. |
| `POST /api/history` | Send the watch `id`, its latest `revision` from the account's history and an `action` of `identify`, `correct` or `delete`. Returns `{"ok":true}` on acceptance. A stale revision or delivery in progress returns 409. |
| `POST /api/private` | Send `{"minutes":60}`. Valid durations are 15, 30, 60, 120 and 240 minutes. Send 0 to resume. The returned `privateUntil` is Unix milliseconds or 0. |
| `POST /api/notifications` | Send one boolean per request. Use `identificationAlerts` for blocked identifications, `releaseAlerts` for new broadcasts, `hideSpoilers` for spoiler protection or `enabled` for email. Email requires a verified address and SMTP. |

Authenticated `GET /api/me` includes an opaque `X-Scroblrr-Account` response header. The dashboard echoes this value on JSON requests. A mismatch with the authenticated account returns 401 so an outdated tab cannot apply changes to another account. The header is optional and does not grant access.

Omit `config` to test the current account's effective connection. SIMKL always uses its linked account. To test unsaved Floppy credentials, pass `config` with `url` and `apiKey`. Yamtrack takes `url` and `token`, and TMDB takes only `token`. Tracker URLs must match a server-approved instance. The server never combines a supplied URL with a stored key. Tests cannot create watches or save drafts. A missing or changed connection or concurrent test for that service returns 409. Credential or permission rejection returns 422, throttling 429, upstream failures 502 and timeouts 504. The limit is 24 test requests per account and client address per ten minutes.

The event stream uses the browser session cookie. Changes to pairing availability, pairing status and SIMKL device authorization also invalidate the snapshot. It sends plain text signals without watch data and coalesces changes over 350 ms. Heartbeats arrive every 15 seconds. Connections are limited to six per account and 128 per server. Close the stream when the tab is hidden. Reconnect and request an updated snapshot when the tab becomes visible.

History items can include `receipts` keyed by tracker. A receipt contains `state`, `sentAt` and optional `checkedAt` and `retryAt` in ISO 8601. The states are `checking`, `verified`, `acknowledged`, `unconfirmed` and `missing`. An acknowledgment means the request was accepted. Only a separate positive check marks a receipt verified. An uncertain delivery must not trigger a blind retry. See [tracker behavior](../README.md#destinations).

Use `identify` to retry a pending catalog lookup or advance a scheduled TVDB or SIMKL mapping for that watch. A successful response does not guarantee a match. Refresh the history on the next change event. The catalog state in `automatic.catalogDiagnostics[watchId].state` is `identifying` during the lookup. A private session blocks manual retries (409). A provider cooldown can defer a lookup or return 429. Check the catalog state and the watch's optional `simklLookup.rateLimited` flag before retrying.

For `correct`, include `title`, `kind` (`movie` or `episode`), an optional `tmdb` string and, for an episode, `episode` with integer `season` and `number` fields. A correction starts identification automatically and preserves the original watch time. Unsent destinations stay in `awaiting-id` until the correction resolves for the same connections. Previously sent or uncertain deliveries are never replayed. Deletion cancels pending deliveries and leaves remote history unchanged.

History filters include `history=all|local|simkl`, one-based `page`, title query `q`, exact `platform`, `kind=series|movies`, `delivery=sent|pending|failed|local` and Unix millisecond bounds `from` (inclusive) and `until` (exclusive). The SIMKL view includes only local deliveries. The waiting list returns `count`, `blocked` and up to 20 `items` with `at`, `state`, title, platform and optional episode, reason and `retryAt`. Times in this list are Unix milliseconds.

For a partial Crunchyroll selection, `automatic.waiting.items[].reason` is `incomplete` and `retryAt` is a Unix timestamp in milliseconds when a retry is scheduled. For a saved watch, `automatic.catalogDiagnostics[watchId].state` uses the same value and its `retryAt` is an ISO 8601 timestamp. A completed search with no unique match uses `no-match`. Provider throttling uses `rate-limited`.

## Collector API

The embedded LAN worker uses a private Unix socket. External collectors authenticate with an account-bound bearer key configured as described in the [collector setup](../README.md#home-assistant-or-another-background-producer). Send `Authorization: Bearer <collector-key>`. Never reuse a key across accounts.

### Send a player observation

`POST /api/collector/players` accepts a stable device ID matching `^[a-z0-9][a-z0-9_-]{0,47}$`, an optional display label, optional integer `observedAt` in Unix milliseconds and a playback snapshot. Durations and positions are in seconds. Use the actual observation time and preserve order across retries.

```json
{
  "device": "living-room",
  "label": "Living room",
  "playback": {
    "state": "playing",
    "attributes": {
      "app_name": "Disney+",
      "media_content_type": "tvshow",
      "media_series_title": "Example series",
      "media_title": "Example episode",
      "media_season": 1,
      "media_episode": 2,
      "media_duration": 1440,
      "media_position": 425
    }
  }
}
```

A 202 response acknowledges the sample. It does not confirm completion. Report actual pauses, idle states and transitions. Duplicate, stale or private samples can be silently discarded. A clock more than five seconds ahead returns 409. Correct the clock or retry later.

### Report an independently confirmed completion

`POST /api/collector/watches` is for producers that already establish completion and identity. Use one stable lowercase UUID for the actual watch, a UTC timestamp ending in Z, and the platform name from the account's `platforms`. For movies omit `episode`. For episodes provide the series ID and title. Optional `observedSeconds` represents measured viewing time excluding seeks and pauses.

```json
{
  "id": "deebbc95-c5de-4533-9719-f9057ccc1748",
  "platform": "Netflix",
  "title": "Example series",
  "tmdb": "42",
  "episode": { "season": 1, "number": 2 },
  "watchedAt": "2025-01-03T19:47:00.000Z",
  "observedSeconds": 1340
}
```

A new watch returns 201 with `{"saved":true}`. A duplicate, ignored or private completion returns 200 with `{"saved":false}`. The server uses the completion time when checking private windows. Tracker delivery is asynchronous. Do not send the same viewing through both ingestion methods.

## Signed outbound webhook

The webhook is optional. Configure all three settings before starting the service.

| Setting | Meaning |
| --- | --- |
| `SCROBLRR_WEBHOOK_OWNER` | One local account's original environment username. |
| `SCROBLRR_WEBHOOK_URL_FILE` or `SCROBLRR_WEBHOOK_URL` | Fixed trusted HTTPS endpoint without embedded credentials or a fragment. Redirects are disabled. |
| `SCROBLRR_WEBHOOK_SECRET_FILE` or `SCROBLRR_WEBHOOK_SECRET` | Independent random signing secret of at least 32 characters. File values take priority. |

The opt-in receiver gets viewing data. Restrict its access and retention accordingly. An automatic watch with a confirmed TMDB ID queues one `watch.completed` job. A watch first saved without an ID remains bound to its original configuration. Changing the account, URL or secret prevents delivery of old jobs to the new configuration. Local edits or deletions cancel queued deliveries. They cannot recall a delivered event. There is no historical export.

The receiver gets an HTTPS POST with a JSON body shaped as follows. The episode and observed time are optional.

```json
{
  "type": "watch.completed",
  "id": "deebbc95-c5de-4533-9719-f9057ccc1748",
  "title": "Example series",
  "episode": { "season": 1, "number": 2 },
  "platform": "Netflix",
  "watchedAt": "2025-01-03T19:47:00.000Z",
  "ids": { "tmdb": "42" },
  "observedSeconds": 1340
}
```

1. Read `Scroblrr-Timestamp` as decimal Unix seconds. Reject malformed or stale requests, for example outside a five-minute tolerance.
2. Compute HMAC-SHA256 with the signing secret over the ASCII timestamp, a single period and the **unmodified request body bytes**. Compare `sha256=` plus lowercase hexadecimal output with `Scroblrr-Signature` using a constant-time comparison. Parse JSON only after verification.
3. Verify that `Idempotency-Key` equals the signed watch ID. Store the ID with the result atomically. Return 2xx for an already processed ID. A retry uses a fresh timestamp and signature.
4. Acknowledge durable receipt within six seconds. Network failures, 408, 429 and 5xx retry with exponential delay from 30 seconds up to one hour, subject to a longer `Retry-After`. A 429 response or a 503 with a future `Retry-After` pauses the entire destination, including newly queued watches, across restarts. Other destinations remain independent. The limit is ten attempts within 24 hours per job. Other non-2xx responses are final.

## Prometheus

`GET /metrics` is disabled by default. Configure a separate random `SCROBLRR_METRICS_TOKEN_FILE` or `SCROBLRR_METRICS_TOKEN` of 32–256 characters matching `[A-Za-z0-9._~-]`. Send it as a bearer token. Restrict access to the monitoring system. The endpoint returns Prometheus text format without labels, account IDs, device names, playback titles or credentials.

The `scroblrr_` prefix covers `uptime_seconds`, `resident_memory_bytes`, watch, identification, delivery, webhook and error counters. LAN-enabled instances expose `collector_up`, `collector_restarts_total` and, after a successful exchange, `collector_last_signal_timestamp_seconds`. Counters reset on server restart. Collector health measures the embedded worker's heartbeat independently of whether a player is active.
