# Automatic collection from native streaming apps

Scroblrr observes a supported player while it is running. On an Apple TV 4K, pair the device once from **Lecteurs** and leave the local collector and server running. The dashboard can stay closed. A platform logo identifies the app reported by the reader. It does not grant access to a subscription or identify the streaming profile. Assign each collector to the appropriate Scroblrr account.

## Coverage reviewed on December 15, 2026

We looked for a documented account interface that authorizes a background service, identifies completed watches per profile, and supports incremental reads with stable event IDs. The public resources below did not establish such an interface for these services. This review does not rule out private partner APIs. Scroblrr does not reuse browser cookies, scrape signed-in sessions, or require files or manual entries.

| Service | Evidence and limits | Automatic path |
| --- | --- | --- |
| Netflix | [Viewing activity](https://help.netflix.com/en/node/101917) describes profile activity and a download. It does not document completion signals for background polling. | Use the reader timeline and a confirmed ending or episode transition. |
| CANAL+ | [Decoder navigation](https://canal-assistance.canalplus.com/fr/articles/le-decodeur-canal/prise-en-main-de-linterface-de-navigation-de-mon-dcodeur-canal/66d03e314c79926d91672de7) describes resuming a program. A resume position alone cannot confirm completion. | Use native subtitles and content IDs where available, then verify the episode and the end signal. |
| Disney+ | [Home menu](https://help.disneyplus.com/article/disneyplus-home-menu) describes Continue Watching. An item leaving that row provides no reliable end timestamp. | Preserve the transition across brief metadata gaps and check consecutive episodes against the catalog. |
| Crunchyroll | [Website history](https://help.crunchyroll.com/hc/en-us/articles/22728708616852-Getting-started-on-Crunchyroll-website) allows [marking entire seasons as watched](https://help.crunchyroll.com/hc/en-us/articles/31320247305748-How-do-I-mark-episodes-seasons-and-shows-as-watched). A watched flag alone cannot establish playback. | Match native identifiers to verified episode metadata. SIMKL anime numbering needs a unique mapping. Ambiguous specials remain unresolved. |
| Paramount+ | The [public help center](https://help.paramountplus.com/s/) did not yield a documented profile history API. Documentation was limited, so direct account access remains unverified. | Use the native app identifier and reader timeline. Isolated movie tests cover pause, resumed playback, and stop. A real movie check is pending. |
| Apple TV | [Watch history settings](https://support.apple.com/guide/tvapp/iphone-and-ipad-settings-atvb56f341b4/web) and [video partner resources](https://developer.apple.com/programs/video-partner/resources/) do not document a general subscription history reader. | Separate Apple TV hardware from the current app. The Apple TV app may play subscription titles, purchases, or channels. Its app ID alone cannot distinguish their origin. |

Prime Video also uses the reader path. Check **Lecteurs → Santé** for signal loss and pending identification. If an app withholds its timeline, the collector was offline, or an end signal is missing, a gap in history cannot prove that a watch finished.

## Verification

Run `npm test` and the [collector tests](../README.md#development) with isolated data. They cover end decisions, disconnections, replay after restart, account boundaries, and delivery to configured destinations. A real tracker check requires a genuine completed watch on an authorized account. Confirm the local watch and each destination separately. Never manufacture a completed watch in a live account for diagnostics.

See [Automatic playback](../README.md#automatic-playback) for timing rules and [Destinations](../README.md#destinations) for credential requirements.
