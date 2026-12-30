# Scroblrr

[![CI](https://github.com/kinouzero/scroblrr/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/kinouzero/scroblrr/actions/workflows/ci.yml)

Scroblrr is a self-hosted watch history service with isolated user accounts. Connect any combination of trackers to synchronize completed watches from all supported playback sources. The service saves each watch before sending it, and delivery continues when the web dashboard is closed.

## Run locally

From a source checkout with Docker Compose installed, run the following command.

```sh
docker compose up --build -d --wait
```

Open [http://localhost:8787](http://localhost:8787) and create the first local administrator. In **Paramètres → Utilisateurs**, administrators can see each account's sign-in method and role. Select **Ajouter un utilisateur** to create a local account. Each account manages its own tracker connections. All connected trackers are selected when a completed watch is first saved. The Docker volume stores accounts, journals, connections, delivery states, and sessions. Run one instance per volume.

Compose publishes the container's internal port 8080 on IPv4 loopback port 8787. Use the localhost hostname for passkeys. The Python collectors default to http://127.0.0.1:8787. After upgrading from the old port, restart local collectors and update bookmarks, explicit server URLs and any configured public URL or OIDC callback. To use a different local port, set `SCROBLRR_PORT` in the Compose environment and pass the corresponding origin to collectors with `--server`. Without Docker, the server defaults to port 8787 and honors `PORT`.

The Compose configuration binds to loopback. For remote access, keep the service port private and use an HTTPS reverse proxy. Set `STREAMRR_PUBLIC_URL` to the exact external origin and pass its host through the proxy. Use Komodo for Homelab deployment.

Existing Streamrr installations can reuse their volume by setting `SCROBLRR_DATA_VOLUME` to its exact name, such as `streamrr_data`, and `SCROBLRR_DATA_VOLUME_EXTERNAL=true` in the Compose `.env` file before stopping the old service and starting Scroblrr. Keep the existing web origin to preserve sessions and passkeys. Existing `STREAMRR_*` environment settings and collector configuration paths remain valid. Update local Docker collectors to this checkout and restart them so they can authorize through the renamed `scroblrr` service.

## Dashboard

Open **Mon compte → Apparence** to reorder the four dashboard sections, hide individual sections, or restore the original layout. At least one section stays visible. Scroblrr saves the layout per account across devices.

The **Mode privé** button pauses tracking for the account on all readers for 15, 30, 60, 120, or 240 minutes. It clears live sessions and stops accepting playback samples. Tracking resumes automatically or when you select **Reprendre le suivi**. The account database keeps the start and end times so late completion reports remain excluded after a restart. Earlier completed watches and their deliveries are unaffected. A watch that spans the pause needs fresh playback evidence after tracking resumes.

The history groups consecutive episodes of the same season, service, and local day within the current page. Expand the group for individual delivery states and controls. Select a title to see its poster, synopsis, available genres, delivery status, and season progress. The missing episode filter excludes future and undated episodes. Watched episodes still appear if the catalog is unavailable. Replays count once toward progress and separately toward viewing statistics.

The dashboard opens with a full-width **En cours** section above **Historique**, **Lecteurs**, and **Synchronisation**. The synchronization panel lists the account’s configured trackers and links to connection settings. Now Playing cards show the device name followed by the streaming service when available. The devices panel lists playback readers, puts active sessions first, and offers pairing for eligible Apple TVs. The history groups completed watches by local calendar day, newest first, with 20 entries per page. App icons are served locally from `public/logos/` using artwork from the [French App Store](https://apps.apple.com/fr/) and [Kodi](https://github.com/xbmc/xbmc/blob/master/media/icon256x256.png). Late arrivals appear at the correct time. Tracker labels distinguish acknowledged requests from verified remote watches. Open **Paramètres** to manage trackers under **Connexions**, title identification under **Catalogues**, and excluded titles under **Ignorés**. The **Utilisateurs** section is available to administrators. Select a tracker to reveal its setup controls.

Select the header avatar to open **Mon compte**. **Profil** shows your role, email verification status, and Gravatar preference. Changing your local email address requires your current password. **Sécurité** groups login methods available for your account and browser. **Apparence** lets you preview and select the theme. Use the arrow keys to switch sections while the navigation has focus. Press Escape to close either dialog.

Search **Historique** by title, ignoring case and accents. Combine **Filtres** for service, media type, delivery status, and an inclusive local date range. The server applies filters before pagination. **Réinitialiser** clears the search and dates. Open **Statistiques** to browse the monthly calendar, compare weekly counts, and select a day to see its watches. The calendar follows the browser time zone.

History cards load posters on demand through an authenticated endpoint. A watch must belong to the signed-in account and have a TMDB ID. The server can use [TMDB images](https://developer.themoviedb.org/docs/image-basics) with a configured token. Otherwise it matches catalog IDs through cached metadata or Wikidata and retrieves images from [MetaHub](https://www.metahub.space/) or [TVmaze](https://www.tvmaze.com/api). These services receive catalog identifiers. The server caches images in memory and keeps the platform logo visible if artwork is missing.

Open **Santé** next to **Lecteurs** to inspect signal interruptions, pending identifications, recent catalog responses, and tracker delivery counts. Catalog response status is shared across the server. Reader and delivery details belong to the current account. The OIDC and SMTP indicators report configuration only. Refreshing this view does not send messages or test watches.

**Santé → Fins non confirmées** lists up to 20 recent exits per account for 24 hours, with reader, last position, observed time, decision, and any pending review. Resuming the same session or confirming the watch clears the entry. These diagnostics start with new signals after the upgrade.

### Find a watch or the next episode

Use the magnifying glass or **Ctrl+K** (**Cmd+K** on macOS) to search all pages by title, streaming service or episode number such as `S02E05`. Search ignores case and accents. The rewatch filter includes the first viewing for context. Counts and observed rewatch time exclude that first viewing. A match across services requires the same TMDB ID and, for series, the same season and episode. Entries without an ID stay separate.

The history section has three views. **Visionnages** lists saved watches. **À poursuivre** suggests the next consecutive episode after the furthest episode watched, once its broadcast date has passed. **Sorties** lists up to 100 broadcasts over the next 90 days for the 64 most recently watched identified series. TVmaze dates reflect original broadcasts and may differ from local streaming availability. Unknown dates, invalid calendar dates and ambiguous episode sequences are omitted. Expired listings cannot trigger new alerts during revalidation. Watching an episode closes its release alert, as does a confirmed postponement.

Scroblrr preloads the watched series after saving an episode. Opening the calendar or enabling **Notifications → Sorties des séries** queues the other series one at a time. Release alerts cover recent broadcasts since activation. External notifications omit titles. Use **Mon compte → Apparence → Mode anti-spoiler** to hide upcoming episode titles and artwork, as well as episode details during playback.

### Reader activity and live updates

Open **Lecteurs → Santé → Activité des lecteurs**. **Chronologie** shows signals such as pauses, seeks, gaps and the final decision. **Fiabilité** groups observed sessions by reader and service. It counts interruptions, saved watches, recoveries and pending identifications. Average send time uses the interval between a watch and each timestamped tracker request. Sessions the server never observed cannot contribute to these figures.

**Santé → Rapport anonyme** downloads aggregate counts for the current account. The report excludes titles, device names, network addresses, identifiers, credentials and timestamps. Administrators also see the backup check result.

The dashboard uses an authenticated event stream to refresh changed data. Allow `text/event-stream` through the reverse proxy without buffering. A visible tab falls back to five-second polling when the connection is unavailable and refreshes at least once per minute while connected. Background playback collection runs independently of the browser.

### Correct a saved watch

Use **Historique → Relancer l’identification** on a pending watch to request a catalog lookup immediately. Expand grouped episodes to retry a single episode. The same action can advance a scheduled TVDB or SIMKL mapping. Provider rate limits, account cooldowns and private mode still apply. Existing receipts and other watches are unaffected.

Use **Historique → Modifier** to correct an existing title, type, episode number, or optional TMDB ID. Changing the title or type clears the previous ID. Saving starts a new lookup using the corrected fields and the video's original runtime when available. The catalog can supply missing identifiers. It cannot replace your edits or override an explicit TMDB ID.

Each edit starts a new 30-day lookup window, even for an older watch. Manually retrying an expired lookup starts a new window. At startup, Scroblrr restores any missing lookup for a pending edit from the account's history. A restart preserves scheduled retries and provider cooldowns.

Edits preserve the watch time, platform, measured duration and unsent destinations. After identification, only the original connections can receive the updated watch. Previous deliveries and uncertain writes are never replayed. Editing does not update an existing remote entry. **Supprimer** asks for confirmation, cancels remaining deliveries and leaves external history unchanged.

On upgrade, older pending corrections without connection bindings can recover the original destinations from up to seven recent authenticated snapshots within seven days. The service reads only the affected account's history in an isolated temporary database. Recovery requires the same watch, timestamp and platform, a previously unidentified automatic watch, no prior deliveries and matching connection bindings. Missing evidence leaves the edit local.

The server rejects stale edits and changes during dispatch. A deleted watch leaves only its collector ID in the account's SQLite removal table to prevent replay. A separate viewing with a new ID can still be recorded.

### Viewing habits

**Statistiques** compares measured time to the previous month, reports duration coverage and groups watch completions by service and six-hour local time slot. Pauses, skipped time, and watches without a known duration do not increase measured time. Series verification runs on demand in groups of four across all months. It matches the TMDB series ID through Wikidata and requires an ended TVmaze show and every numbered regular episode in the catalog. Rewatches and specials do not fill gaps. Unidentified shows cannot be checked.

Select **Bilan annuel** for the selected year in the browser's time zone. The report includes measured time, the number of watches with timing data, completion counts by month and hour, top series, and genres. Genre counts reflect available metadata and may overlap. The server enriches up to 12 distinct titles per request, one at a time, and reuses positive results for 30 days. The browser refreshes a partial report up to five times while open. A provider cooldown defers further genre requests. An empty response cannot overwrite a valid genre list.

Each account keeps only its most recent result for each report and filtered history query in memory. Watch changes invalidate these results. The annual report also refreshes on a genre change or expiration.

### Install and receive alerts

Use **Mon compte → Apparence** for installation instructions. On iOS 16.4 or later, use Safari's **Share → Add to Home Screen**, then launch the installed app. A phone needs a reachable HTTPS origin with a trusted certificate. Loopback on the phone refers to the phone itself. Set up the HTTPS proxy and public URL as described above and update any OIDC callback before switching origins. The service worker caches only a generic offline page and icon. The dashboard needs a connection.

Open **Notifications** and opt in on each device. Push is independent of email. Newly opened reader and delivery alerts send a generic notification without playback or account data. Opening it takes you to the alerts dialog after sign-in. Account-specific VAPID keys and up to 12 subscriptions are stored in the encrypted credentials. The server uses the configured HTTPS origin as the VAPID subject and a local administrator address on loopback. Outbound HTTPS is limited to the supported Apple, Google FCM and Mozilla push endpoints for these notifications. Expired subscriptions are removed on HTTP 404 or 410. Disable notifications on a shared device before signing out.

The pending list shows up to 20 recent watches with their last processing state and the next retry when known. In **Notifications**, enable identification alerts to receive a single incident when one or more watches have been waiting at least 24 hours. Further blocked watches update the count. The incident closes automatically when the backlog clears. A possible credits exit alone never raises an identification alert.

### Ignore a series or movie

Select **Ignorer la série** on the active **En cours** card to exclude the current episode and every season from your history, statistics, and tracker deliveries. The rule applies across the account's readers and services, survives restarts, and leaves previous watches intact. Playback stays visible with **Série ignorée**. **Ignorer le film** excludes a single movie. Use **Rétablir le suivi** on the card or **Paramètres → Ignorés** to resume tracking. Restoring a title does not import skipped watches.

Scroblrr compares TMDB IDs within each media type when both IDs are known. Otherwise it compares titles after normalizing Unicode, case, and spacing. Without catalog IDs, two series with the same title may be indistinguishable and a translated title may not match. The ignore action also works for named previews from unrecognized apps and players with incomplete timelines. This does not enable automatic history collection for those sources. For an untyped French broadcast, Scroblrr can group a dated title and its numbered parts under the show name. If the player reports only an episode label or no title, **Ignorer · En attente** remains unavailable until the film or series is identified. A generic video with no reported type offers **Ignorer le titre**. The server verifies the selected title against your current player before saving the rule.

### Appearance and activity

Use the sun and moon switch in the header to change the theme. The browser remembers your choice, including on the sign-in page. Enable **Suivre le système** in **Mon compte → Apparence** to restore the default behavior.

Select **Statistiques** next to **Historique** for account-wide totals, a breakdown by platform, and the ten most watched series by episode count. Totals include completed local watches across all history pages. Measured time adds the distinct parts of each timeline observed during continuous playback. Pauses, skipped sections, and repeated segments within one session do not add time. A rewatch recorded as a separate session counts again. During migration, Scroblrr recovers observed time from completed snapshots in retained logs only when the account and watch IDs match. Older entries without measurements still count as watches. The coverage line shows how many contribute time.

The bell opens **Notifications**. Every 15 seconds the server checks for a missing signal from a collector during active video playback (60 seconds of silence), failed tracker deliveries, and unconfirmed receipts. A pause or an idle player does not start a signal alert. An interruption clears when reports resume or the reader ages out after a day. Delivery alerts are grouped by destination and outcome. Active alerts and the last ten resolved alerts persist across restarts. Background checks work with the dashboard closed. If SMTP and a verified email address are available, each account can opt in to email alerts. Scroblrr sends at most one alert email per hour per account and omits titles and device details.

## Accounts and authentication

The Compose service reads an optional `.env` file in the project directory. The application also accepts these settings directly from its environment.

- **Local.** The first user can set up a local administrator from the loopback dashboard. For a remote origin, provision it with `STREAMRR_ADMIN_USERNAME` and `STREAMRR_ADMIN_PASSWORD_FILE`, or `STREAMRR_ADMIN_PASSWORD`. The bootstrap values create the first administrator only. Local users can change their sign-in name in **Mon compte → Profil** by confirming their current password. Sign-in and password recovery use the new name immediately. Existing sessions, watch history, passkeys, and linked identities stay with the same account. The original username remains reserved for collector and environment owner settings, including new bindings. Password changes are available in **Mon compte → Sécurité**. Passwords are hashed with scrypt.
- **OpenID Connect.** Set `STREAMRR_PUBLIC_URL`, `OIDC_ISSUER` (HTTPS), and `OIDC_CLIENT_ID`. For confidential clients, supply `OIDC_CLIENT_SECRET_FILE` or `OIDC_CLIENT_SECRET`. The default is `client_secret_basic`, or `none` for public clients. Set `OIDC_TOKEN_AUTH_METHOD=client_secret_post` if your provider requires it. Register the exact callback, for example `https://scroblrr.example.com/auth/oidc/callback`, and enable authorization code with S256 PKCE. Use the identity provider’s application access policy or comma-separated `OIDC_ALLOWED_SUBJECTS` to restrict admission. Signing in with an unlinked identity provisions a regular user identified by issuer and subject. To keep the history of an existing local account, sign in locally first and choose **Mon compte → Sécurité → OpenID Connect**. For a local callback at `http://localhost:8787/auth/oidc/callback`, use `http://localhost:8787` as the public URL. Installed collectors can still post to the numeric loopback address on that port.
- **Passkeys.** Sign in to a local account, open **Mon compte → Sécurité → Passkeys**, and enter the current password to add a key. Then use **Se connecter avec une passkey** from the sign-in page. Passkeys require a compatible WebAuthn browser and an authenticator with user verification. Use `http://localhost:8787` for local access or the configured HTTPS hostname for remote access. The hostname determines which passkeys the browser offers. Manage or remove keys in the same section. OIDC accounts authenticate through their identity provider.

A fresh loopback setup assigns any journal from the single-user version to the first local administrator. If the administrator is provisioned through environment settings or the journal belongs to a different local account, set `STREAMRR_LEGACY_OWNER` to the intended local username. The migration stops if an existing journal would be overwritten.

New passwords use scrypt with N=32768, r=8 and p=3. A successful password login upgrades an older hash while preserving valid sessions. A password change or reset still invalidates previous sessions.

Sessions started by password, passkey, or OIDC last seven days and survive service restarts. Signing out revokes the current session. Changing a local password revokes its previous sessions. Scroblrr stores session token hashes and passkey public credentials in the private data volume. Restrict access to this volume and its backups. See [Data upgrades and recovery](#data-upgrades-and-recovery) for tracker credential storage and key recovery.

To keep an existing local account when signing in with OpenID Connect, first sign in locally. Open **Mon compte → Sécurité → OpenID Connect**, enter the current local password, and select **Lier OpenID Connect**. Complete the provider sign-in in the same browser session. From then on, either sign-in method opens the same account with the same history, settings, and permissions. An identity already associated with another account cannot be linked.

### Gravatar and account recovery

Open **Mon compte → Profil** to enter an email address and opt into Gravatar. For OIDC accounts, Scroblrr uses the provider's verified email claim when it is available. The browser requests the avatar using the normalized email's SHA-256 hash. Scroblrr displays initials when Gravatar is disabled or no image is available.

To enable account email, set the SMTP variables in the Docker service environment or the local `.env` file. Use the canonical Scroblrr origin and an authorized sender.

```dotenv
STREAMRR_MAIL_FROM=scroblrr@example.com
STREAMRR_PUBLIC_URL=https://scroblrr.example.com
STREAMRR_SMTP_HOST=smtp.example.com
STREAMRR_SMTP_PASSWORD_FILE=/run/secrets/streamrr-smtp-password
STREAMRR_SMTP_PORT=587
STREAMRR_SMTP_TLS=starttls
STREAMRR_SMTP_USER=scroblrr@example.com
```

Mount the secret at the chosen path or set `STREAMRR_SMTP_PASSWORD` in the service environment. For a relay without authentication, omit both the username and password. `STREAMRR_SMTP_TLS` defaults to `starttls` (port 587). Use `implicit` for TLS on connection (port 465) or `plain` for loopback testing only (port 25). `STREAMRR_SMTP_PORT` overrides these defaults.

`STREAMRR_SMTP_URL` and `STREAMRR_SMTP_URL_FILE` remain supported and take precedence over the separate SMTP variables. In a relay URL, use `smtps://` for implicit TLS or `smtp://` for STARTTLS, and percent-encode reserved characters in credentials.

After saving an address in **Profil**, select **Vérifier mon adresse e-mail** and follow the link. Then **Mot de passe oublié ?** on the sign-in page can send a reset link for the local username. Verification links expire after 24 hours and reset links after 30 minutes. Successful resets revoke existing sessions. OIDC account recovery is handled by the identity provider.

## Automatic playback

The server stores up to seven days of normalized video observations in `playback.json.timeline.sqlite` alongside the playback journal. Each account is limited to 128 sessions, 8,192 observations per session and a 16 MiB observation budget. The timeline shows up to 64 events per session. This database contains viewing data. Protect the data volume and keep it private. Private periods are excluded.

When the playback rules change, startup rechecks unresolved exits from this window once per revision. A recovered watch keeps its original ID and finish time. A gap alone cannot establish completion. Deleted watches and ignored titles are excluded. If an observation is missing from the archive or its sequence is broken, Scroblrr skips automatic recovery for that session. An unavailable archive does not block the primary watch journal. This can only recover sessions for which evidence was collected after installing the feature.

Title recognition also checks French, English and Japanese aliases. For Crunchyroll reports with a number but no season, Scroblrr can map an absolute number across seasons when provider IDs, regular episode order, title and runtime agree. It leaves conflicting matches unresolved.

See [Native app coverage](docs/sources.md) for individual service limitations. Reader telemetry works without access to the streaming account's prior history.

If consecutive episodes switch during the credits before their numbering is available, Scroblrr can revisit the recorded transition for up to 30 days. It retains up to 128 transition candidates per account, retries missing metadata every ten minutes during the first day and every six hours afterward subject to provider limits, and requires evidence of continuous late playback followed by a near-start position on the same platform. A verified transition uses the original watch ID and transition time and is marked as recovered. Episode gaps alone never create history entries.

The service can learn the credits offset from three distinct, confirmed episode transitions on the same account, platform, series and season with comparable runtimes. It can then recognize similar exits, including earlier eligible exits retained for up to 30 days. A candidate needs at least 85 percent measured coverage, at least five minutes of observation and continuous progress over the final observed minute. A seek or an arbitrary pause cannot establish completion.

When a reader switches programs and later resumes the same video, Scroblrr can reconstruct playback from the last seven days of retained signals. The account, reader, platform, native content ID, original media identity and runtime must match. Playback must resume within one second of both the saved position and the end of a measured range. Overlapping ranges count once. Gaps and skipped sections add no time. A private session between two observations prevents Scroblrr from combining those ranges. The resumed session must establish fresh progress near the end. On upgrade, the same checks apply to unresolved exits and preserve the original watch ID and stop time.

When the same video moves to a second reader on the same account, Scroblrr can reuse measured playback ranges within 15 minutes and 12 seconds of the previous position. Both readers must agree on a strong content ID, episode and runtime within one second. A gap between positions adds no time. Overlapping sessions on different readers ending within 90 seconds can produce one watch. Different accounts and distinct rewatches stay separate.

**Lecteurs** uses the manufacturer reported by Cast, DLNA, Apple TV, Android or Home Assistant when available. Hardware identifiers and reader names provide a fallback. Unknown brands keep a generic display icon. The streaming service does not determine the device logo. The icons in `public/logos/devices/` are served locally and sourced from [Dashboard Icons](https://github.com/homarr-labs/dashboard-icons) and [Worldvectorlogo](https://worldvectorlogo.com/).

The **Lecteurs** section highlights active readers first, followed by pairing requests, idle readers, and offline devices. Each row shows the latest signal time. Expand the activity summary below the name to see available diagnostics, pending identifications, and the latest completion decision. The details stay open as the dashboard refreshes. Recent decisions can show the title and episode. Resuming the same episode clears its unconfirmed exit so the next exit can be assessed. When the observed playback was too short to confirm a credits exit, the card shows the observed percentage and threshold. **Historique** shows why an identification or delivery is waiting and when a scheduled attempt can resume. A successful delivery retains its tracker checkmark. The dashboard exposes account-scoped status summaries and keeps provider credentials and raw error responses out of these diagnostics.

Scroblrr collects playback and saves completed watches with the web dashboard closed. It recognizes Netflix, CANAL+, Disney+, Crunchyroll, Paramount+, Apple TV, and Prime Video when the player identifies the active app. It can also read active sessions directly from configured Plex, Jellyfin, Emby, and Kodi instances. Available metadata varies by app and device. A watch is recorded when the player reports the end after continuous late playback, stops at the observed end, or starts the next episode of the same series shortly afterward. Continuous playback tolerates up to one second of rounding in the reported position between readings. Duplicate playing samples keep the last observed progress without extending its validity. A brief buffering report without a timeline can preserve late playback for a confirmed transition to the next episode. When the first stop report clears its timeline, scroblrr can accept the stop if the last observed progress was continuous and the elapsed time reaches the end within one polling interval. Early stops, pauses alone, seeks, and missing end signals do not confirm completion. Connect trackers in **Paramètres → Connexions** to receive completed watches from any supported source.

An episode can finish during its credits when the player starts the next consecutive episode of the same series and platform. Scroblrr accepts that transition after continuous playback in the last five minutes or 15 percent of the episode, whichever is shorter. A brief buffering report for the next episode can preserve the handoff until playback starts. An idle report that immediately clears the timeline in the same credits window can also confirm an episode when Scroblrr observed at least 85 percent of its runtime and continuous playback through the last observed minute, or the last 10 percent for shorter episodes.

A numbered episode can also finish when a player briefly pauses before closing or starting the next episode. This requires at least five minutes and 90 percent observed, a continuous final minute, and a position within the last three minutes or 10 percent, whichever is shorter. The exit must follow within one polling interval. Repeated pause reports do not extend that window. For episodes with at least 85 percent observed and continuous late playback, a terminal report may retain the last position in the final ten seconds or two percent, whichever is shorter.

Some readers clear the current title or hold a frame during the credits. Scroblrr checks these additional patterns across platforms.

- After at least ten minutes and 80 percent observed, a two-minute continuous stretch into the final three minutes or 12 percent can establish a credits skip. Within 45 seconds, the player must skip forward to the last 90 seconds or six percent, briefly resume, return to that exact pause position and stop within five seconds. The shorter limit applies in each case. Scroblrr excludes skipped time and never infers an episode number from this pattern.

- If an empty pause clears a numbered episode during the credits, the next consecutive episode must start near the beginning on the same service. Scroblrr requires at least five minutes and 85 percent observed, including a continuous final minute. The transition window covers the remaining runtime plus up to three polling intervals (at most 45 extra seconds), capped at three minutes overall. The gap adds no viewing time.
- If an episode pauses within the last minute or three percent, whichever is shorter, Scroblrr can accept a stop within three minutes of the original pause. It requires at least 95 percent observed, a continuous final minute and regular reports at the same position. An unchanged frame briefly reported as playing does not reset the timer.
- A player can resume near the end and briefly restore the previous pause position when closing. Scroblrr requires at least five minutes and 85 percent observed, at least 12 seconds of continuous progress after resuming, a return of at most 30 seconds to that exact position and a cleared player or stop within one polling interval.

Automatic replay uses the original stop time when the reader later repeats a paused frame at the same position. A subsequent resume or position change cancels that earlier stop.

Some players start a different title without reporting a stop. Scroblrr records the previous watch only after continuous playback reaches the reported end, at least 85 percent of the runtime was observed, and a different title starts on the same service within the continuity window. The new title must start within its first 30 seconds or 10 percent, whichever is shorter. Distinct provider content IDs or comparable TMDB IDs must confirm the change. A matching ID rules out the transition. Buffering alone cannot confirm it.

When the source reports the same content ID and metadata, a one-second runtime adjustment preserves the session and its observed coverage. The tolerance is measured against the original runtime so consecutive adjustments cannot join a different timeline.

On Apple TV, a native Crunchyroll episode identifier makes this idle rule available when series and episode numbering are missing. Confirmed watches appear in the local journal, with series and episode numbers when the public Crunchyroll preview catalog has a unique match.

Scroblrr looks up episode information online without a catalog import or an open browser. When the reader supplies a Crunchyroll series name, Scroblrr searches the public French Prime Video listings for that name and checks the requested season, including seasons outside the featured selection. Without a series name, it discovers the Crunchyroll channel through public search and checks weekly, recent, featured and top-ranked releases. It compares episode titles and durations locally. A series absent from these listings can remain unidentified if the reader supplies only an episode title.

The first live lookup after startup rechecks the channel online. A missing episode can trigger a new lookup after five minutes, even if a previous selection is still cached. The same refresh interval applies to missing episodes in TVmaze schedules across playback platforms. Concurrent lookups share requests and provider retry deadlines take precedence. No playback account credentials are sent to these public catalogs.

During a preview outage, the current playback card and queued watches can reuse a previously identified native Crunchyroll episode on the same account. The provider ID, episode title and duration must agree. Even a brief autoplay start can supply metadata without creating a watch. For a different native ID, Scroblrr looks for a unique title and duration match in the last complete selection. It can reuse evidence of the same series and season on that account. For a new series, the public catalogs must independently verify the episode and supply both TMDB and TVDB series IDs. A paused episode with playback progress can be identified without counting it as watched. The selection normally refreshes after six hours and can corroborate an episode for up to seven days. Scroblrr never increments the previous episode number to guess the current one.

TVmaze sometimes lists a broadcast slot longer than the streaming episode. When the runtime check fails, Scroblrr can cross-check a unique numbered series using its TVDB reference, the TVmaze episode and the IMDb record in Cinemeta. The native episode needs a matching title or a verified Crunchyroll preview. TMDB and TVDB IDs must agree across catalogs, the episode must appear exactly once in the season, and the streaming duration must be close to the alternate runtime. A missing IMDb lookup in TVmaze can use the TVDB lookup. Conflicting references block this fallback.

Scroblrr uses a trusted TMDB ID from a producer when available. Otherwise it uses the public [Wikidata](https://www.wikidata.org/wiki/Wikidata:Data_access) and [TVmaze](https://www.tvmaze.com/api) catalogs without a token. Wikidata supplies the movie or series identifier, and TVmaze verifies the episode title, duration, season, and episode number for series and anime. When TVmaze provides a different title, Scroblrr also accepts a translated title if a single Wikidata entry confirms the same TVmaze episode ID. With a non-English lookup language and no local title on that catalog entry, Scroblrr can identify a translated episode when there is one series candidate, its direct TVmaze ID agrees with the IMDb lookup, and season, episode, and runtime agree. For this fallback, the runtime tolerance is seven percent, capped at three minutes. For Disney+ series that share a name, Scroblrr can use the native content ID to check the original series and episode titles, season, and number against TVmaze. A single match with consistent IMDb and TVmaze identifiers is required. A [TMDB read token](https://www.themoviedb.org/settings/api) can be added, replaced, or removed in **Paramètres → Catalogues → TMDB**. A shared token can be supplied through `STREAMRR_TMDB_TOKEN_FILE` or `STREAMRR_TMDB_TOKEN`. Set `STREAMRR_TMDB_LANGUAGE` to change the lookup language from `fr-FR`.

All supported playback sources share the same recognition rules. If the reader supplies a series and an episode title without complete numbering, Scroblrr can use a unique exact title and compatible runtime in the public episode list, respecting any season and episode numbers already supplied. If only both numbers and the series title are available, the catalog needs matching independent series identifiers and a close runtime. An untyped video can match a film when the title and runtime agree and the same title has no series candidate. Apple TV collectors recognize explicitly numbered French and English episode labels regardless of the app.

The Apple TV collector checks separate episode details for the current player item in the native Apple TV and Prime Video apps. It rejects conflicting numbering and metadata from other items. When only a title and duration are available, the dashboard explains what is missing and automatic identification retries continue.

Scroblrr can enrich active playback in the background. Completed watches are saved locally even when the catalog is unavailable. Searchable watches retain their source identifiers and retry provider metadata and catalog matching for up to 30 days, including after a restart with the player offline. A tracker receives a watch only after the catalog confirms its identity. If the available metadata is insufficient or matches several entries, the watch remains visible locally. A public catalog's HTTP 429 response pauses further requests to that provider and schedules a retry. The journal shows the earliest retry time for the affected watch.

Set `STREAMRR_WIKIDATA_CONTACT` to a maintainer's email address to identify the application under [Wikimedia's unauthenticated API quota](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits). Scroblrr sends this address in the `User-Agent` for Wikidata requests only.

If a successful and complete Wikidata search returns no series candidate for a verified Crunchyroll episode, Scroblrr can cross-check a unique TVmaze animation match against Cinemeta by IMDb ID. It requires consistent series and episode information, TVDB ID and runtime. Cinemeta can also confirm a movie runtime. Ambiguous results remain pending. A provider outage can delay resolution. A verified native content ID with matching context can reuse TMDB and TVDB identifiers for up to 30 days. The local cache keeps at most 256 hashed context keys and public identifiers.

The public resolver stores hashed lookup keys and public Wikidata series identifiers on the service's data volume. Subsequent episodes can reuse the mappings for up to 24 hours, including after a restart. Scroblrr uses the direct TVmaze series identifier from Wikidata when it can verify the episode, and falls back to IMDb lookup otherwise. Scroblrr still checks the specific episode before forwarding.

When TVmaze returns 404 for a numbered episode, a unique series can still match if its IMDb and TVDB lookups agree with the TVmaze series and Cinemeta confirms both TMDB and TVDB IDs. The episode must appear once with a past release time, matching title when provided and a runtime within five percent or three minutes, whichever is shorter. A missing episode can refresh the secondary schedule after five minutes. A verified TVmaze anime classification with matching external IDs enables SIMKL anime numbering on general streaming platforms too.

### Automatic discovery on the local network

The published image includes Python and the Apple TV, Google Cast, and DLNA collector. On a trusted Linux LAN, set `SCROBLRR_LAN=true` to run discovery in the same container as the server. Give the container access to mDNS and SSDP multicast. For example, use the following service settings instead of publishing ports on a bridge. Set `BIND_HOST` to a private address reachable by your reverse proxy if it runs outside the host network.

```yaml
services:
  scroblrr:
    environment:
      BIND_HOST: 127.0.0.1
      PORT: "8787"
      SCROBLRR_LAN: "true"
    image: kinouzero/scroblrr:0.1.0
    network_mode: host
    restart: always
    volumes:
      - data:/data
      - keys:/keys

volumes:
  data:
  keys:
```

Discovery is off by default. The worker starts once there is one local account. With multiple local accounts, set `SCROBLRR_LAN_OWNER` to the intended local username for the first start. Remove that override after selection to keep the saved account ID across username changes. Pairings and optional display offsets are stored in `/data/lan/<account-id>/` and included in encrypted snapshots. To reuse an existing pairing, stop the old collector and copy its `appletv.json` and optional `appletv.display-offsets.json` and `appletv.host` to that directory. Keep them private and writable by the container user.

The server supervises one worker and retries after a failure. The worker uses a private Unix socket for playback, artwork, and user-initiated pairing. It needs no Docker socket, personal collector token, or external access to the dashboard. Avoid running two collectors for the same players.

The network collector prioritizes paired Apple TVs when several devices advertise at once. Unpaired candidates disappear from the reader list after 25 seconds without a signal and return on rediscovery. Their absence does not trigger a playback interruption warning. Pairing still requires an explicit request.

Apple TV discovery, pairing, Cast, and DLNA run independently. If one fails, the collector logs `collector.worker_failed` with the source and retry delay. Retries start after five seconds and back off to one minute. A temporary Apple TV monitor error allows a retry on the next discovery cycle without asking for another PIN.

#### Standalone network collector

Run the network collector on the same local network as your players. It discovers Google Cast receivers, supported Apple TVs, and [DLNA media renderers](https://www.home-assistant.io/integrations/dlna_dmr/) through local service discovery. Discovered devices use the collector's scroblrr account. Run it on a trusted network where the account owner wants to collect playback. No device addresses are required.

```sh
python3 -m venv ~/.config/streamrr/collector-venv
~/.config/streamrr/collector-venv/bin/python -m pip install --only-binary=:all: -r collector/requirements.txt
~/.config/streamrr/collector-venv/bin/python collector/network.py
```

Set up automatic local Docker authorization or an account-scoped collector key as described below. On macOS with Docker in a virtual machine, run the collector on the Mac as a background job or LaunchAgent so it can receive LAN discovery traffic. The Docker web service and its storage still run separately. Use `--exclude-apple 'Living Room'` if a dedicated Apple TV collector already covers that device. The discovery collector allows up to eight Cast receivers, seven additional Apple TVs, and eight DLNA renderers. The server accepts up to 32 push readers per account.

An unpaired Apple TV shows **Appairage requis** at the right of its row. Discovery does not request a code. With automatic Docker collector authorization, select the **Appairage requis** button with the link icon in **Lecteurs**, then enter the four-digit code shown by the Apple TV. Pairing is limited to one active attempt per account and one start per device per minute. Unfinished attempts expire after two minutes. The collector saves credentials locally and begins reading status after the next discovery cycle. Cast playback appears when the active receiver publishes media status. DLNA discovery uses SSDP on private IPv4 networks and reads the renderer's AVTransport status. It displays the track title and progress when the renderer supplies them. A DLNA reading can identify the content without identifying which streaming service supplied it. Native apps on a TV or phone, HDMI sources, and receivers without an exposed playback interface may only be observable with an integration on that device.

DLNA cards can show JPEG or PNG artwork up to 96 KiB when the renderer reports it on the same origin as its discovery endpoint. The collector uploads the image to the assigned account without forwarding the artwork or media URL. Artwork hosted on a different device or at a different port uses the card's placeholder.

DLNA renderers that advertise only audio formats, audio-only Google Cast receivers, and Cast speaker groups are excluded from the dashboard, playback cards, and watch history. Devices with video support or undetermined capabilities still use normal playback detection.

Cast cards can show artwork included in the receiver's current [media metadata](https://developers.google.com/cast/docs/media/messages). The network collector downloads JPEG or PNG images up to 96 KiB from public IPv4 HTTPS endpoints on port 443. Scroblrr receives the image bytes for the assigned account. Private, redirected, or unavailable artwork uses the card's placeholder.

### Apple TV pairing and dedicated collector

The Docker service can receive snapshots from the [pyatv-based macOS collector](https://pyatv.dev/development/metadata/). Run the collector on a machine on the Apple TV's network. Pair AirPlay once to read playback metadata. pyatv uses the Apple TV's on-screen PIN when required. Pair Companion as well if app identification is unavailable after AirPlay pairing and the device offers Companion.

The dashboard's **En cours** section shows active or paused media when a reader reports it. It excludes music identified by the media type or by a known music app when the type is unavailable. The same reader can show video as soon as it reports video playback. Series cards display the available episode number and title below the series name. The cards use icons for playing, paused, and buffering states. When the player supplies a timeline, the elapsed time and progress bar advance every second during playback and resync with new reports. They stay fixed while paused or buffering, and stop advancing when the dashboard detects a connection failure or the reading becomes stale. The Apple TV collector requests artwork for the current media when the app provides it. Scroblrr keeps the image in memory and serves it to the account that owns the player. The card retains an illustration across playback updates until its artwork reference changes. A placeholder covers missing artwork. Scroblrr can preview media from an unknown app. Automatic history and tracker delivery still require a recognized streaming platform and sufficient completion and identification signals.

The native Crunchyroll app can report only the episode title. Scroblrr checks the public Crunchyroll weekly and Top 10 selections on Prime Video for that exact localized title and a matching duration. If it finds one match, the card displays the series name above the season, number, and episode title. This preview lookup sends no viewing data or account information to the catalog. For episodes outside the available selection, the card can still display the episode title.

The preview loads up to 40 seasons per selection and 50 distinct seasons in total, four at a time. Scroblrr requires a complete selection with at most 2,500 episodes for title-only matching. It caches season pages for six hours, including across restarts. On a partial failure, it checks the current selection again and fetches only missing or expired season pages.

**Catalogue incomplet** means some pages are still missing. Pending watches and episode transitions retry after two minutes, then four, eight, and sixteen minutes, up to 30 minutes between attempts. Rate limits and server-provided `Retry-After` deadlines can extend the wait. The dashboard shows the next attempt. An incomplete selection never establishes a unique match. Once identification succeeds, the original watch ID and completion time are preserved.

The playback monitor retains a unique Crunchyroll match for the active session even if the selections change. When the player switches directly from the credits to another episode, the monitor checks the series and episode order using the same metadata as the dashboard. If numbering is still loading, it checks frequently for two minutes and then moves the transition to the shared 30-day review queue. Both stages survive restarts. The dashboard shows the pending check under the player. Only a verified transition to the next episode records the previous watch, using the original transition time. A title outside the available selection may remain unidentified.

The native CANAL+ app can report an episode subtitle separately from the main title. Scroblrr displays that subtitle and checks the public CANAL+ page for the reported content ID when season or episode numbering is missing. Verified episode details also feed credits detection and watch history. The lookup sends the content ID without account credentials. Conflicting or unavailable numbering is left unspecified.

CANAL+ can hold the final frame while reporting playback before it changes to paused. Scroblrr accepts that sequence for an identified episode when at least 98 percent was observed, playback reached the final ten seconds or two percent of the runtime, whichever is shorter, and repeated fresh samples held the same position for two polling intervals before the pause. The last minute of observed playback, or 10 percent for shorter episodes, must be continuous to within three seconds of that position.

If the localized series title has no public series candidate, Scroblrr can use a Disney+ episode page to obtain the original series and episode titles. The exact native content ID and both episode numbers must agree. The public catalog must still identify the series and verify the episode.

On Apple TV, Disney+ can publish the series as the main title and a separate episode label, such as `S3:E3 J'apprends à faire pousser des zombies` or `13 : E11 La fin heureuse de Madison`. Scroblrr uses both formats for Now Playing and completion detection when they agree with any separately reported season and episode fields. Later snapshots that contain only the series title keep those details for the same content ID and timeline.

When the public catalog reports a different runtime for a Disney+ episode, Scroblrr can check the original title and numbering against the exact content ID in Disney+'s public catalog. This check also requires the series identifiers in Wikidata and TVmaze to agree and uses no Disney+ account credentials.

Disney+ can start the next episode with about six minutes left on the previous timeline. For numbered Disney+ episodes with native content IDs, Scroblrr uses up to seven minutes or 15 percent of the runtime, whichever is shorter, for this consecutive handoff. It requires at least 85 percent observed coverage and continuous playback through the last 20 observed seconds, or 10 percent for shorter episodes. A brief report of an earlier episode already at its end, or a pause while loading the next episode, can preserve the handoff within the existing continuity window.

Disney+ can also briefly report a different video's final frame before going idle. When the original video was still playing near its end with sufficient continuous coverage, Scroblrr can attach the immediate idle report to that video. An unnumbered watch can be recorded locally for catalog identification.

```sh
python3 -m venv ~/.config/streamrr/collector-venv
~/.config/streamrr/collector-venv/bin/python -m pip install --only-binary=:all: -r collector/requirements.txt
~/.config/streamrr/collector-venv/bin/python collector/apple_tv.py --name 'Apple TV 4K' --pair airplay
```

Set up automatic local Docker authorization as described below. For a remote service, store an account-scoped key in `~/.config/streamrr/collector.token` with mode `0600`. Pairing credentials are stored separately in `~/.config/streamrr/appletv.json`. Start the collector as a background job or macOS LaunchAgent using this command. It reconnects on errors and runs independently of the browser.

```sh
~/.config/streamrr/collector-venv/bin/python collector/apple_tv.py --name 'Apple TV 4K'
```

When pyatv blocks a disconnected controller, the collector reconnects and keeps recent queued observations in order. A process exit still discards its in-memory queue. The discovery agent checks for pairing requests every eight seconds while idle and every two seconds during an attempt. A check does not initiate device pairing.

The collector forwards [pyatv playback updates](https://pyatv.dev/development/listeners/) when the protocol supplies them and polls every ten seconds by default to track progress and recover from missed notifications. For a playing video between one minute and eight hours long, the poll interval drops to at most five seconds during the last 20 percent, capped at the final five minutes. Each push update postpones the next poll. Use `--interval` to change the normal polling cadence. Use `--once` to send one polled observation without subscribing. `--device` assigns a stable dashboard label. `--storage` and `--host` let separate collectors use explicit storage and discovery settings for different Apple TVs. On a restricted device, check [Apple's AirPlay access settings](https://support.apple.com/en-us/guide/tv/atvb0342111f/tvos) and the [pyatv pairing troubleshooting guide](https://pyatv.dev/support/troubleshooting/).

Scroblrr saves playback evidence on the data volume before acknowledging an HTTP report. During a temporary server outage, a running Apple TV collector buffers up to 128 reports in memory and retries delivery in order for up to two minutes per report. The server uses the original observation times to assess playback continuity and deduplicate retries. Completion still requires sufficient evidence from the player.

When Apple TV supplies a valid fractional position through MRP, the dashboard uses it to align its second changes with the player timeline. If an app consistently displays a different position from the one reported by the Apple TV, set a display offset by app identifier in `~/.config/streamrr/appletv.display-offsets.json`. With a custom `--storage` path, replace that path's extension with `.display-offsets.json`. For example, `{"com.amazon.aiv.aivapp":6}` adds six seconds to the dashboard's Prime Video timeline on that collector. Values are seconds from -60 to 60 and may contain a fraction. Restart the collector to load changes. Finish detection uses the original position.

If multicast discovery is intermittent, put the Apple TV's IPv4 address in `~/.config/streamrr/appletv.host` (or replace the custom storage path's extension with `.host`). The collector only tries that address if multicast does not find the configured device. An explicit `--host` takes precedence.

### Plex, Jellyfin, and Emby

Configure `STREAMRR_MEDIA_SERVERS` on the Docker service as a JSON array with one entry per source profile. Set `type` to `plex`, `jellyfin`, or `emby`. Set `url` to the reachable instance base URL, including any base path such as `/emby`. Set `profile` to the source server's stable user ID (Plex uses a numeric ID entered as a string) and `owner` to the local scroblrr username. `tokenEnv` names a separate secret in the `STREAMRR_SOURCE_*_TOKEN` namespace. Use that environment variable or its `_FILE` form with a readable mounted secret. The token must be authorized to list sessions on that instance. Use HTTPS when the request crosses an untrusted network.

```dotenv
STREAMRR_MEDIA_SERVERS='[{"type":"jellyfin","url":"https://jellyfin.example.net","profile":"example-user-id","owner":"my_streamrr_user","tokenEnv":"STREAMRR_SOURCE_JELLYFIN_TOKEN"}]'
```

The Docker service sends read-only session requests roughly every ten seconds. It keeps only sessions whose reported source user ID matches the configured profile and assigns them to the designated scroblrr account. It supports up to eight configured profiles and four concurrent readers per profile, subject to the same 32-reader limit per scroblrr account. Movies and episodes are eligible for the existing watch completion and identification flow. Completed watches use the trackers connected to the designated Scroblrr account.

Scroblrr requests the current item's artwork from the configured server and keeps it in memory. The linked scroblrr account can view the thumbnail without receiving the media server token. The playback card shows a placeholder when artwork is missing, unsupported, or larger than 96 KiB.

See the session APIs for [Plex](https://developer.plex.tv/pms/), [Jellyfin](https://kotlin-sdk.jellyfin.org/dokka/jellyfin-api/org.jellyfin.sdk.api.operations/-session-api/index.html), and [Emby](https://emby.media/learn/articles/automation/api/Automation-Sessions.html).

### Kodi

Enable the authenticated web server in [Kodi's control settings](https://kodi.wiki/view/Settings/Services/Control). Add an entry with `type: "kodi"` to the same `STREAMRR_MEDIA_SERVERS` array. Use the web server's base URL, the Kodi HTTP username as `login`, and the local scroblrr account as `owner`. Kodi reports the active players for the instance, so each Kodi URL is assigned to one scroblrr account.

```dotenv
STREAMRR_MEDIA_SERVERS='[{"type":"kodi","url":"http://192.168.1.40:8080","owner":"my_streamrr_user","login":"kodi","passwordEnv":"STREAMRR_SOURCE_KODI_PASSWORD"}]'
```

Set `STREAMRR_SOURCE_KODI_PASSWORD` or `STREAMRR_SOURCE_KODI_PASSWORD_FILE` for the HTTP password. Scroblrr calls only the read methods documented in the [Kodi JSON-RPC API](https://kodi.wiki/view/JSON-RPC_API/Examples). Completed library movies and identified episodes can sync to connected trackers. Other playback appears in the current playback card when Kodi reports it.

Scroblrr loads supported artwork reported for the current item through the configured [Kodi image cache](https://kodi.wiki/view/Artwork/Accessing_with_skins_and_JSON-RPC). The assigned scroblrr account can view JPEG or PNG artwork up to 96 KiB. The card shows a placeholder when artwork is unavailable.

### Linux desktop players

The Linux collector discovers players in the current user's D-Bus session through [MPRIS](https://specifications.freedesktop.org/mpris/latest/Player_Interface.html). Compatible media players and browsers can supply a title, duration, and current position. An active or paused player appears in **En cours**. Scroblrr uses a recognized streaming hostname as a platform label when the player supplies one. It collects the title and playback state without sending raw media URLs, paths, or artwork. MPRIS metadata does not reliably distinguish movies and episodes for tracker delivery.

On the Linux desktop, save your account's collector key to `~/.config/streamrr/collector.token` with mode `0600`. Run the collector as the desktop user. The example uses an existing HTTPS scroblrr origin reachable from the desktop. Use the default loopback URL if scroblrr is on the same host.

```sh
python3 -m venv ~/.config/streamrr/mpris-venv
~/.config/streamrr/mpris-venv/bin/python -m pip install --only-binary=:all: -r collector/requirements-mpris.txt
~/.config/streamrr/mpris-venv/bin/python collector/mpris.py --server https://scroblrr.example.net
```

For background collection, save the following as `~/.config/systemd/user/streamrr-mpris.service` and adjust the checkout path and server URL.

```ini
[Unit]
Description=Scroblrr desktop playback collector

[Service]
ExecStart=%h/.config/streamrr/mpris-venv/bin/python %h/scroblrr/collector/mpris.py --server https://scroblrr.example.net
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

Enable the collector with `systemctl --user enable --now streamrr-mpris.service`.

### Windows desktop players

The Windows collector uses Microsoft's [system media session API](https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssessionmanager) to read playback from apps that publish their media state. Run it in the logged-in Windows desktop session with Python 3.11 or later. It shows the app, title, and progress when those properties are available. If Windows provides an [embedded thumbnail](https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssessionmediaproperties.thumbnail), the collector can send a JPEG or PNG of up to 96 KiB without resolving an artwork URL. The card shows a placeholder when the thumbnail is unavailable. Tracker delivery requires more specific media metadata.

Save your scroblrr account's collector key in `%LOCALAPPDATA%\streamrr\collector.token` and restrict access to your Windows account. Run from the scroblrr checkout. Use the default loopback URL if the Docker service is local to Windows, or set `--server` to an existing HTTPS scroblrr origin reachable from that desktop.

```powershell
py -3 -m venv "$env:LOCALAPPDATA\streamrr\windows-venv"
& "$env:LOCALAPPDATA\streamrr\windows-venv\Scripts\python.exe" -m pip install --only-binary=:all: -r collector/requirements-windows.txt
& "$env:LOCALAPPDATA\streamrr\windows-venv\Scripts\python.exe" collector/windows_media.py --server https://scroblrr.example.net
```

For background collection, schedule the last command in Task Scheduler at user logon with the checkout as its working directory. Select **Run only when user is logged on** so it can access the desktop's media sessions.

### Native macOS players

The macOS desktop collector reads playback from the Apple TV, Music, and QuickTime Player apps using Apple Events. It targets apps that are already running. Completed Apple TV movies and episodes can sync to connected trackers when the app provides their explicit media type and enough data to identify the watch. QuickTime reads the front document for its playback preview.

When Apple TV exposes artwork for the current media, the collector can resize embedded JPEG or PNG artwork to a 320-pixel preview and send a JPEG of at most 96 KiB. It checks that the media is still current before sending the artwork. QuickTime and media without exposed artwork use the playback card's placeholder.

Build the probe on the Mac that will run it using Apple's command-line developer tools.

```sh
mkdir -p ~/.config/streamrr
swiftc -parse-as-library collector/macos_media.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
  -Xlinker collector/macos_media_info.plist -o ~/.config/streamrr/macos-media-probe
```

Set up automatic local Docker authorization or use the account's existing `~/.config/streamrr/collector.token`. Run the following in the desktop session. The first command requests automation access only for supported apps that are open. Later polling uses the existing authorization and suppresses new consent prompts. Review access in **System Settings → Privacy & Security → Automation**.

```sh
python3 collector/macos_media.py --authorize
python3 collector/macos_media.py
```

The collector uses the local scroblrr instance by default. Supply `--server` for another reachable HTTPS origin. Run it as a background job in the same logged-in user session when continuous collection is needed.

### Android media sessions

The Android collector reads active [MediaSession](https://developer.android.com/reference/android/media/session/MediaSessionManager) data from compatible apps. Android grants access through its notification listener setting. The collector reports the device manufacturer, media session state, app identifier, title, and timeline. When a session provides an embedded [bitmap](https://developer.android.com/reference/android/media/MediaMetadata), scroblrr can show it in the playback card. The collector resizes the image and sends a JPEG of at most 96 KiB only when scroblrr requests it. It does not read notification contents, open artwork URLs, or send raw media URLs. The standard media session metadata supplies previews and does not reliably establish movie or episode completion for trackers.

Open the app and enter the reachable HTTPS scroblrr origin and your account's collector key. Tap **Enregistrer**, then **Autoriser l’accès aux sessions**, and enable scroblrr in Android's settings. The collector runs while Android keeps the listener bound, even after its settings screen closes. Tap **Déconnecter** to remove the locally stored address and key. The collector requires Android 9 or later and a device that exposes the notification listener setting.

Build the Android debug APK with JDK 17, [Gradle 8.13](https://docs.gradle.org/8.13/userguide/installation.html), and Android SDK Platform 36.

```sh
gradle -p collector/android testDebugUnitTest assembleDebug
```

The APK is written to `collector/android/app/build/outputs/apk/debug/app-debug.apk` for local installation. The Android device needs network access to the configured HTTPS origin. A Docker instance bound only to a different machine's loopback interface is not reachable from Android.

### Home Assistant or another background producer

Set `STREAMRR_HA_URL` and `STREAMRR_HA_TOKEN_FILE` or `STREAMRR_HA_TOKEN` to read playback through the [Home Assistant REST API](https://developers.home-assistant.io/docs/api/rest/). Assign readers with `STREAMRR_HA_PLAYERS`, a JSON object such as `{"media_player.living_room":"local_username"}`. To automatically import media players from an instance, set `STREAMRR_HA_DISCOVERY_OWNER=local_username`. This assigns up to 32 discovered media players to that local account, with explicit bindings taking priority. Enable discovery only when that account should see the playback reported by those players. The server uses one inventory request per cycle in discovery mode. `STREAMRR_HA_POLL_SECONDS` defaults to 12.

Supported sources depend on installed Home Assistant integrations, such as [Android TV and Fire TV](https://www.home-assistant.io/integrations/androidtv/), [Roku](https://www.home-assistant.io/integrations/roku/), [LG webOS](https://www.home-assistant.io/integrations/webostv/), and [Kodi](https://www.home-assistant.io/integrations/kodi/). Scroblrr uses the playback state and metadata those integrations expose. It recognizes the seven supported streaming services from their reported app name, known app ID, or source label. Use `STREAMRR_APP_MAP` to add exact app names or bundle IDs. If a reader is exposed through both Home Assistant and the network collector, configure Home Assistant to monitor only the additional readers with explicit bindings to avoid duplicate observations.

Home Assistant entities with the [`speaker` device class](https://www.home-assistant.io/integrations/media_player/#device-class) are excluded from the dashboard, playback cards, and watch history. TVs, audio-video receivers, and entities without a declared class still use playback detection.

If a Home Assistant player supplies artwork for the current video, scroblrr requests it from the configured instance's authenticated media player proxy. The associated account can view JPEG or PNG artwork up to 512 KiB in **En cours**. Scroblrr keeps the image in memory for the current media and uses a placeholder when artwork is unavailable.

The **Lecteurs** panel groups playback readers and audio outputs and shows the latest reported state for each device. Local Docker collectors authorize automatically.

Collectors running on the same host as the local Docker stack can authenticate through the trusted Docker context. Add `--docker-context colima-streamrr` to the network, Apple TV, or native macOS collector command. With a single local account, scroblrr assigns the collector to that account. For multiple local accounts, supply `--collector-owner local_username`. The process obtains and renews its temporary authorization automatically without a token file. This mode requires Docker access for the collector process and a loopback scroblrr URL.

A host can persist this choice in `collector-docker.json` next to the collector's usual token file. Set `context` to the local Docker context and optionally set `owner` and an absolute Docker `executable` path for background jobs.

For a collector on another host, set `STREAMRR_COLLECTOR_TOKENS_FILE` to a mounted JSON file or supply `STREAMRR_COLLECTOR_TOKENS`. The object maps local scroblrr usernames to distinct random URL-safe keys of at least 32 characters. Existing personal keys remain valid. Authenticated integrations can manage their account's personal key through `POST /api/collector/key`.

Send the key in `Authorization: Bearer …`. `POST /api/collector/players` accepts a stable `device` identifier, an optional display `label`, and a `playback` object with Home Assistant-style `state` and media `attributes`. Use the `pairing-required` state to report a discovered player that still needs to be paired. Scroblrr processes snapshots from each player in arrival order, including when several arrive between background checks. If the buffer overflows, Scroblrr restarts completion detection from the latest snapshot. `POST /api/collector/watches` accepts completed watches with `id` (stable UUID), `platform`, `title`, `tmdb`, `watchedAt` (UTC ISO 8601), and `episode` (`season` and `number`) when applicable. A replay of a completed watch ID is safe within its assigned account.

When a collector snapshot confirms a finish, Scroblrr saves it to the playback journal before acknowledging the request. The server immediately starts writing the watch to the owner's history in the background. Up to 16 writes can run at once. The periodic monitor picks up deferred or failed writes using the original watch ID and completion time, including after a restart. Catalog identification and tracker delivery can finish later.

An Apple TV observation more than five seconds ahead of the service clock receives HTTP 409 so the collector can retry it. Duplicates and observations older than two minutes are ignored, including after a server restart. Completed watches awaiting a local save are protected from the 30-day catalog expiry. Each account can have up to 1,000 unsaved completions. A full buffer returns HTTP 503 rather than confirming a new finish. Tracker latency does not hold the shared playback journal lock.

A playback snapshot can also include an `artworkKey` (64 lowercase hexadecimal characters) identifying the current video. When the snapshot response returns `artworkNeeded: true`, the collector can send `device`, the same `key`, MIME `type`, and base64 `data` to `POST /api/collector/artwork`. Scroblrr accepts JPEG and PNG images up to 96 KiB for the most recent active snapshot.

## Data upgrades and recovery

On the first startup after upgrading, Scroblrr reviews the current playback journal and up to seven recent authenticated snapshots for missed exits from the last seven days. It only reads playback data from those snapshots. Earlier journals lack the individual samples, so this one-time review uses observed coverage, position and exit reason. It considers numbered episodes closed after a late pause and terminal exits in the final seconds of episodes or Crunchyroll videos. A matching reader and account are required. The review preserves the original watch ID and timestamp, respects exclusions, and uses the regular catalog and tracker queues. Unidentified videos stay local until matched. A later restart cannot reclassify a new pause. Significant unconfirmed exits are logged at `info` without titles.

On SIGTERM or SIGINT, Scroblrr stops accepting requests, pauses new polls and deliveries, and saves buffered playback observations. Shutdown does not count as a playback stop. In-flight tracker requests have up to eight seconds to finish. Allow at least ten seconds before forcing the container to exit. Normal shutdown logs `service.stopping` and `service.stopped`. If the deadline expires, the service logs `service.shutdown_timeout` and exits with status 1. Pending watches resume on startup. Interrupted SIMKL and Yamtrack writes remain flagged for verification.

Scroblrr encrypts saved SIMKL tokens, Floppy keys, Yamtrack tokens, and personal TMDB tokens with AES-256-GCM. Each write uses a fresh nonce and authenticates the account ID. On first open, the service migrates existing credentials atomically before delivery. Watch history, account metadata, external configuration, collector files, and older backups remain outside this encryption scope.

Compose automatically generates a private key in the separate `keys` volume at `/keys/credentials.key`. Back up this key separately from the entire `/data` volume, including its `credential-key.json` fingerprint. Avoid `docker compose down -v`, which removes managed volumes. Restore both the data and the matching key before startup. A missing or mismatched key on an initialized volume stops startup. A failed authentication check prevents that account's journal from opening. Losing all copies of the key makes the saved credentials unrecoverable.

Outside Compose, persist `STREAMRR_KEY_DIR` (default `~/.config/scroblrr`) separately from the data directory. For a managed key, set `STREAMRR_CREDENTIAL_KEY_FILE` to a mounted, read-only file containing 64 hexadecimal characters generated from 32 random bytes. This setting takes precedence over automatic generation. The container runs as UID 1000 and needs read access. When switching to a managed file, supply the existing key. Use the established OpenBao and Komodo workflow for Homelab deployments.

Back up the private data volume before upgrading. Keep backup encryption keys separate from archives. The first open moves unused imported SIMKL library data to a private, content-addressed `state.json.legacy-<digest>.json` next to the active journal. It does not import external watches. Keep this archive private. Restore a complete pre-upgrade backup to roll back. Test recovery offline with outbound networking disabled before replacing live state.

### Watch storage

Each account keeps encrypted connection settings in `state.json` and watch history in `state.json.sqlite` using Node's built-in SQLite support. The database indexes watch IDs, chronological pages, synced entries and outstanding deliveries. A delivery result and its retry schedule commit together. The first open imports legacy watches in one transaction, preserves their destinations, and replaces the embedded event list with a version marker. A missing database after migration or conflicting histories stop startup. Keep both files together. To roll back to the previous application, use the pre-upgrade snapshot with its matching key.

The first library search builds a temporary index on the account’s SQLite connection. Searches and page changes reuse the normalized titles and viewing order. Metadata changes, new watches and removals invalidate the index. Tracker status updates alone leave it intact. This index is rebuilt on demand after a restart.

### Scheduled backups and recovery

Compose mounts the dedicated `backups` volume at `/backups`. Scroblrr creates a snapshot on startup when due and every 24 hours, retaining the latest seven. Set `SCROBLRR_BACKUP_HOURS` (1–168) and `SCROBLRR_BACKUP_KEEP` (1–365) in the Compose environment file. Outside Compose, `SCROBLRR_BACKUP_DIR` defaults to a `backups` subdirectory of `DATA_DIR`. Look for `backup.completed` and `backup.failed` in the operational log. Failed scheduled attempts retry after one hour.

Each private snapshot directory contains a signed manifest and compressed AES-256-GCM files. Keys are derived from the separate credential key. Snapshots include accounts, passkeys, collector authorization, the playback journal, connection settings, per-account databases and legacy archives. SQLite uses its online backup API. Snapshots exclude web sessions, logs, the seven-day playback timeline, catalog caches, the credential key, external settings and device-side pairing files. Keep encrypted copies outside the Docker host and protect the credential key separately. Losing the key prevents recovery.

Before rotating snapshots, Scroblrr restores the new snapshot into a private temporary directory using the same validation as the restore command. At startup it also verifies the latest snapshot if a new one is not due. Allow enough temporary space for an uncompressed copy. The check never starts delivery workers or changes live data. It removes the temporary copy after success or failure. Administrators can check **Santé → Restauration de contrôle** or look for `backup.restore_verified` in the logs.

```sh
docker compose exec -T scroblrr node backup.js create
docker compose exec -T scroblrr node backup.js list
```

To test recovery on a trusted host with Node.js 24 or later, copy a complete snapshot directory to the host. Supply the original key file via `STREAMRR_CREDENTIAL_KEY_FILE`. Choose a new destination under an existing private parent directory.

```sh
docker compose cp "scroblrr:/backups/$SNAPSHOT" "./$SNAPSHOT"
STREAMRR_CREDENTIAL_KEY_FILE=/private/path/credentials.key node backup.js restore "./$SNAPSHOT" ./recovered-data
```

Restore authenticates the manifest and files, checks SQLite integrity, and publishes the staged data only after validation. It refuses to overwrite an existing destination. Validate recovery with outbound networking disabled. Before switching volumes, stop the service, preserve the current volumes, and copy recovered data into a fresh volume accessible to UID 1000. Select that volume with `SCROBLRR_DATA_VOLUME` and `SCROBLRR_DATA_VOLUME_EXTERNAL=true`. Restore the matching key and configuration. Check pending jobs against any deliveries made after the snapshot before resuming network access. Users sign in again after restoration.

## Integrations and monitoring

See the [HTTP API and webhook contract](docs/api.md) for account endpoints, collector input, signed completion notifications and protected Prometheus metrics. External notifications and metric export are disabled unless configured. All workers run inside the same container.

With LAN discovery enabled, **Santé** shows administrators the worker state, last successful heartbeat and restart count. The private socket receives a poll every eight seconds even on an idle network. A failed exchange shows an error. After 60 seconds without a poll, the supervisor requests shutdown, allows five seconds for termination and starts a replacement after the normal 15-second delay. No reader pairing request is generated by a heartbeat.

## Operational logs

Set `STREAMRR_LOG_LEVEL` in the Compose `.env` file or in the server process environment. The default is `info`. Each level includes the levels below it in this table.

| Level | Events |
| --- | --- |
| `trace` | Each playback snapshot and its completion decision, routine API requests, and catalog provider responses |
| `debug` | Device status changes, completion detection, catalog lookups and retries, and tracker delivery attempts |
| `info` | Service startup, account and configuration actions, pairing stages, saved watches, and successful tracker deliveries |
| `warn` | Lost collector continuity, rejected requests, rate limits, and recoverable failures |
| `error` | Unexpected server errors and persistence failures |
| `silent` | Turns off operational logging |

Scroblrr writes UTC-timestamped JSON lines to standard output and to `$DATA_DIR/logs/streamrr.jsonl`. In Docker the journal and its three rotated archives live in the existing data volume and survive container replacement. Each file rotates at 5 MiB. The journal includes internal account, device, and watch IDs to correlate events. It excludes media titles, request bodies, URL parameters, credentials, cookies, email addresses, and pairing codes.

```sh
docker compose logs -f scroblrr
docker compose exec -T scroblrr tail -n 100 /data/logs/streamrr.jsonl
```

Compose rotates Docker output at 5 MiB with up to three files. The application journal rotates independently. For a missed episode, use `trace` and look for `playback.snapshot` near the transition. Its `reason` field explains the completion decision. Use the watch ID to find `watch.recorded`, then any catalog and tracker events. The operational journal is separate from **Visionnages**. Python collectors also accept `STREAMRR_LOG_LEVEL` through their own process environment and emit JSON lines to their standard streams.

## Destinations

Each account sends one watch at a time to each tracker, starting with the oldest eligible watch. Different trackers can run concurrently. A slow delivery does not block saving another completed watch. Scroblrr saves each result independently, so a restart preserves acknowledgments from faster trackers.

Before posting to a tracker, Scroblrr records the start of the write. If the response is lost, the journal shows **réception à vérifier**. Checks are scoped to the original connection and the item sent by Scroblrr. No remote watches are imported.

For SIMKL, Scroblrr checks the [watched status](https://api.simkl.org/api-reference/simkl/get-watched) of that movie or episode. Only an uncertain write can be retried automatically, once, after two explicit reports of absence at least five minutes apart and within 30 minutes of dispatch. Scroblrr checks the time window again immediately before sending. A refused repair, including an HTTP 429, cannot trigger another replay. A previously acknowledged watch is never restored automatically after remote deletion. For Floppy, a readable history allows a check of up to 50 entries for the specific item and watch time. Floppy and Yamtrack receive no automatic resend after an ambiguous response. A Yamtrack webhook acknowledgment only confirms receipt of the request.

If a SIMKL token refresh times out or encounters a network or server error, the service schedules another attempt in five minutes. The deadline survives a restart. This also applies after an explicit HTTP 401 rejection. If the history write itself times out, loses its response, returns a server error, or lacks a valid acknowledgment, the history shows **réception à vérifier**. Retrying other failed destinations for that watch leaves this SIMKL write untouched.

- **SIMKL.** Register an [AUTH V2 application](https://simkl.com/settings/developer/) using the **TV, devices & command line** client type. Paste its public client ID into **Paramètres**, or supply the shared application ID with `SIMKL_CLIENT_ID`. Each user authorizes their own account using the one-time device code. Scroblrr sends identified watches to the SIMKL history endpoint and keeps the delivery status in its own journal. Scroblrr only reads watched status to verify its own deliveries. See the [SIMKL API docs](https://api.simkl.org/authentication).
- **Floppy.** Set `FLOPPY_URL` or comma-separated `FLOPPY_ALLOWED_URLS` to define the instance URLs offered in the dashboard. Each account can choose an authorized instance and supply its own API key. To provision a connection by environment, set `FLOPPY_URL`, `FLOPPY_ENV_OWNER` (local username), and `FLOPPY_API_KEY_FILE` as the path to a mounted secret readable by the container user. `FLOPPY_API_KEY` is also supported. The service sends completed movies and TV episodes with TMDB IDs to Floppy's [scrobble API](https://github.com/dannyvfilms/Floppy/wiki/7.-API-and-MCP-Server#playback-progress-and-scrobbling). Use a key permitted to write playback.
- **Yamtrack.** Set `YAMTRACK_URL` or a comma-separated `YAMTRACK_ALLOWED_URLS` to make instance base URLs available in **Paramètres → Connexions**. Each scroblrr account can choose an instance and enter its own Jellyfin webhook token, the last component of Yamtrack's webhook URL. To provision a connection by environment, set `YAMTRACK_URL`, `YAMTRACK_ENV_OWNER` (local username), and `YAMTRACK_TOKEN_FILE` or `YAMTRACK_TOKEN`. A connection saved by the account takes precedence. Scroblrr sends identified movies and episodes to the [Jellyfin-compatible webhook](https://github.com/FuzzyGrim/Yamtrack/blob/dev/src/integrations/webhooks/jellyfin.py). Yamtrack records the reception time. If the response is ambiguous, the dashboard reports uncertainty and preserves the result without an automatic resend.

Crunchyroll episodes can sync to SIMKL when Scroblrr verifies the series' TMDB and TVDB IDs and finds one aired episode matching the TVDB season and number. SIMKL may list seasons separately. Scroblrr checks the search results and directly linked entries sharing both series IDs, skipping seasons outside the requested TVDB season. It sends the matching SIMKL anime ID and native episode number while preserving the original numbering in local history. Ambiguous or incomplete results, conflicting TMDB episode numbers and searches exceeding eight candidate entries stay pending. These checks use catalog endpoints. TMDB-resolved episodes can sync to connected Floppy and Yamtrack accounts.

Pending work is tied to the original connection. Changing the server URL or credential for a webhook or API key suspends old sends. Restoring the original connection can resume them. SIMKL token refreshes preserve the connection, while a new authorization creates a new connection. Existing unfinished watches are bound to available connections during the first upgrade. An unavailable legacy destination stays suspended. SIMKL responses with no additions and no missing items are labeled as accepted without changes and are not resent.

When a Crunchyroll episode has a TMDB ID but SIMKL needs a TVDB ID, the service looks for a unique matching series with that TMDB ID on Wikidata. If Wikidata has no candidate or lacks the TVDB ID, both scheduled and on-demand retries can cross-check TVmaze and Cinemeta against the saved TMDB ID, episode and runtime. A conflicting identifier blocks the fallback. It retries for up to 30 days, preserving the retry deadline across restarts. Other destinations can proceed independently. SIMKL still requires the episode mapping to agree.

If both series IDs are available but SIMKL has no unique aired episode yet, Scroblrr retries the episode lookup automatically for up to 30 days after the watch. The delay starts at ten minutes and doubles to a maximum of six hours. A longer account cooldown takes precedence. The history shows which identifier is missing and when the next search is due. Each retry keeps the original connection and watch time, including across restarts. The lookup also retries temporary catalog failures. A lost history write response never triggers an automatic catalog retry.

The server continues to record local watches during SIMKL authorization, revocation and catalog validation. Canceling a pending connection discards its late response. During revocation new SIMKL deliveries wait for the outcome.

A watch retains the trackers selected when it was first saved, even if identification takes longer. Connecting a tracker does not backfill older watches. Existing delivery states are preserved. An already queued delivery waits while its destination is disconnected. The journal distinguishes a missing connection, a queued send, and a scheduled retry. Scroblrr spaces SIMKL history writes and retries explicit HTTP 429 responses on ordinary deliveries to SIMKL, Floppy, and Yamtrack. Overdue receipt checks get a turn between writes, subject to the same destination cooldown. It records each destination's retry time across restarts and continues sending to other destinations while one is rate limited. Ambiguous Yamtrack responses remain pending verification. Other reported delivery failures can be retried from the journal. The same destination can receive watches from several streaming platforms.

### Test a connection

In **Paramètres → Connexions**, expand a tracker and select **Tester la connexion**. For TMDB, use **Paramètres → Catalogues**. Leave the secret field empty to check the current connection, including server-provisioned credentials. Enter a replacement to test it before saving. Changing a tracker instance requires a new credential. Scroblrr never forwards a stored credential to another instance.

| Service | What a successful check confirms |
| --- | --- |
| SIMKL | The linked account can read its [account settings](https://api.simkl.org/api-reference/simkl/get-user-settings). Scroblrr may renew an expiring access token. |
| Floppy | The key can read [user preferences](https://github.com/dannyvfilms/Floppy/wiki/7.-API-and-MCP-Server). Write permission is checked only on an actual delivery. |
| Yamtrack | The [Jellyfin webhook](https://github.com/FuzzyGrim/Yamtrack/blob/dev/src/integrations/views.py) accepted a test event with no media or playback data. |
| TMDB | The token can read the API configuration. |

Tests never send a watch, retry a delivery, or save draft credentials. Only the test result is returned to the browser.

### Floppy configuration example

Add a Compose override and set `FLOPPY_URL`, `FLOPPY_ENV_OWNER`, and `FLOPPY_KEY_PATH` in your Compose environment. In the Homelab, provision them through the established OpenBao/Komodo workflow. The key file should be readable by the container's UID 1000.

```yaml
services:
  scroblrr:
    environment:
      FLOPPY_API_KEY_FILE: /run/secrets/floppy_api_key
      FLOPPY_ENV_OWNER: ${FLOPPY_ENV_OWNER:?set local username}
      FLOPPY_URL: ${FLOPPY_URL:?set Floppy URL}
    secrets:
      - floppy_api_key

secrets:
  floppy_api_key:
    file: ${FLOPPY_KEY_PATH:?set Floppy key file path}
```

## Development

Node.js 24 or later. The OIDC integration test uses the OpenSSL command-line tool.

```sh
npm ci
npm run check
npm test
npm start
```

With the local collector environment installed, run the Python suite from the repository root.

```sh
~/.config/streamrr/collector-venv/bin/python -m unittest discover -s collector
```

## Releases

Scroblrr uses the server version from `package.json`. The Android companion has its own version and update sequence. Source releases are available on [GitHub](https://github.com/kinouzero/scroblrr/releases).

GitHub Actions runs the Node.js checks, Python collector tests, Android unit tests and debug build, and a Docker Compose startup check. The checks use isolated data and require no tracker credentials.

To release, update the package and lockfile versions together and verify the checks on `master`. Push a stable tag matching the version prefixed with `v`. The publishing job checks the version and branch ancestry, builds one multi-platform OCI archive for Linux AMD64 and ARM64, and logs in using the repository Actions secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Use a dedicated Docker Hub access token with read and write permissions.

You can republish any release without changing the version or adding a repository variable. Point its annotated Git tag at the new release commit on `master` and push the tag with an explicit lease on its previous object ID. Update the GitHub release notes and Compose attachment to match the published source.

The serialized publishing job updates both version aliases on [Docker Hub](https://hub.docker.com/r/kinouzero/scroblrr), for example `0.1.0` and `v0.1.0`. It keeps the first build of each commit under `sha-<full-commit-id>`. Rebuilding the same commit can change the version aliases while keeping that original build. The job skips matching images, stops on registry errors or concurrent changes, and verifies each copied manifest. Pull the updated tag before recreating a service that uses a version alias.

Pin the reported multi-platform digest in Compose by replacing `build: .` with `image: kinouzero/scroblrr@sha256:<digest>`. Save the previous digest and a verified backup before upgrading. Keep the existing volumes and configuration, then run `docker compose up -d --wait`. To roll back, restore the previous digest and start the service again. If storage formats changed incompatibly, restore the matching pre-upgrade backup first.
