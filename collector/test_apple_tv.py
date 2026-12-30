import asyncio
import plistlib
import unittest
from contextlib import aclosing
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pyatv.const import DeviceState, MediaType
from pyatv.exceptions import NotSupportedError
from pyatv.interface import ArtworkInfo, Playing

from apple_tv import (COCOA_EPOCH, PlaybackListener, SnapshotDelivery, apply_display_offset, artwork_key, load_display_offsets,
                      playback_payload, playback_snapshots, poll_interval, read_artwork, scan, snapshot)


class AppleTvDeliveryTests(unittest.IsolatedAsyncioTestCase):
    def test_credit_polling_applies_only_to_advancing_video_near_the_end(self):
        def period(position, state="playing", kind="tvshow", duration=1400, interval=10):
            return poll_interval({"state": state, "attributes": {"media_content_type": kind,
                                 "media_duration": duration, "media_position": position}}, interval)

        self.assertEqual(period(1119), 10)
        self.assertEqual(period(1120), 5)
        self.assertEqual(period(7199, duration=7500), 10)
        self.assertEqual(period(7200, duration=7500, kind="movie"), 5)
        self.assertEqual(period(1400, kind="video"), 5)
        self.assertEqual(period(1300, interval=3), 3)
        self.assertEqual(period(1300, state="paused"), 10)
        self.assertEqual(period(1300, kind="music"), 10)
        self.assertEqual(period(1300, duration=None), 10)
        self.assertEqual(period(None), 10)
        self.assertEqual(period(1401), 10)

    async def test_server_outage_keeps_the_terminal_signal_in_order_with_its_original_timestamp(self):
        queued = SnapshotDelivery("apple-tv")
        first_attempt = asyncio.Event()
        resumed = asyncio.Event()
        finished = asyncio.Event()
        received = []
        attempts = []

        async def transmit(payload, observed_at):
            attempts.append(observed_at)
            if not resumed.is_set():
                first_attempt.set()
                raise ConnectionRefusedError()
            received.append((payload["state"], observed_at))
            if payload["state"] == "idle":
                finished.set()

        async def retry_after_server_returns(_):
            await resumed.wait()

        queued.append({"state": "playing"})
        with patch("apple_tv.asyncio.sleep", retry_after_server_returns):
            task = asyncio.create_task(queued.send(transmit))
            try:
                await asyncio.wait_for(first_attempt.wait(), 1)
                queued.append({"state": "idle"})
                resumed.set()
                await asyncio.wait_for(finished.wait(), 1)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self.assertEqual([state for state, _ in received], ["playing", "idle"])
        self.assertEqual(attempts[0], attempts[1])
        self.assertLess(received[0][1], received[1][1])


class AppleTvArtworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_artwork_is_bound_to_the_same_media_before_and_after_fetch(self):
        app = SimpleNamespace(identifier="com.amazon.aiv.aivapp", name="Prime Video")
        first = Playing(device_state=DeviceState.Playing, title="First", position=3)
        progress = Playing(device_state=DeviceState.Paused, title="First", position=12)
        second = Playing(device_state=DeviceState.Playing, title="Second", position=2)
        image = ArtworkInfo(b"image", "image/png", 320, 180)
        key = artwork_key(playback_payload(first, app))
        self.assertEqual(artwork_key(playback_payload(progress, app)), key)
        self.assertNotEqual(artwork_key(playback_payload(second, app)), key)
        self.assertIsNone(artwork_key({"state": "idle"}))

        async def artwork(width):
            self.assertEqual(width, 320)
            return image

        async def playing():
            return next(snapshots)

        controller = SimpleNamespace(metadata=SimpleNamespace(app=app, playing=playing, artwork=artwork))
        snapshots = iter([first, progress])
        self.assertEqual(await read_artwork(controller, key), image)
        snapshots = iter([first, second])
        self.assertIsNone(await read_artwork(controller, key))
        snapshots = iter([second])
        self.assertIsNone(await read_artwork(controller, key))


class AppleTvPlaybackTests(unittest.TestCase):
    def test_display_offsets_apply_only_to_the_configured_app(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "appletv.display-offsets.json"
            self.assertEqual(load_display_offsets(path), {})
            path.write_text('{"com.amazon.aiv.AIVApp": 7}', encoding="utf-8")
            offsets = load_display_offsets(path)
        playing = Playing(device_state=DeviceState.Paused, position=888, total_time=3051)
        prime = playback_payload(playing, SimpleNamespace(identifier="com.amazon.aiv.AIVApp"))
        disney = playback_payload(playing, SimpleNamespace(identifier="com.disney.disneyplus"))
        for payload in (prime, disney):
            apply_display_offset(payload, offsets)
            self.assertEqual(payload["attributes"]["media_position"], 888)
        self.assertEqual(prime["attributes"]["media_display_position_offset"], 7)
        self.assertNotIn("media_display_position_offset", disney["attributes"])

    def test_display_offsets_reject_invalid_values(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "appletv.display-offsets.json"
            for value in ("true", "61", "NaN"):
                path.write_text('{"com.amazon.aiv.AIVApp": ' + value + '}', encoding="utf-8")
                with self.assertRaises(ValueError):
                    load_display_offsets(path)

    def test_fractional_mrp_timing_is_forwarded_only_for_the_matching_item(self):
        now = COCOA_EPOCH + 100.5
        fields = {"elapsedTime": 888.25, "elapsedTimeTimestamp": 100.125, "playbackRate": 1}
        state = SimpleNamespace(item_identifier="episode", metadata_field=fields.get)
        controller = SimpleNamespace(metadata=SimpleNamespace(app=None,
            get=lambda _: SimpleNamespace(psm=SimpleNamespace(playing=state))))
        with patch("apple_tv.time.time", return_value=now):
            for playback_state, position in [(DeviceState.Playing, 888.625), (DeviceState.Paused, 888.25)]:
                playing = Playing(device_state=playback_state, hash="episode", position=888, total_time=3051)
                attributes = snapshot(controller, playing)["attributes"]
                self.assertEqual(attributes["media_position"], 888)
                self.assertEqual(attributes["media_display_position"], position)
                self.assertEqual(attributes["media_display_position_sampled_at"], round(now * 1000))
            different = Playing(device_state=DeviceState.Playing, hash="other", position=888, total_time=3051)
            self.assertNotIn("media_display_position", snapshot(controller, different)["attributes"])

    def test_native_episode_preserves_app_and_playback_fields(self):
        playing = Playing(
            media_type=MediaType.TV, device_state=DeviceState.Playing,
            title="Example Episode", series_name="Example series", season_number=2,
            episode_number=4, content_identifier="episode-id", position=1200, total_time=1500,
        )
        result = playback_payload(playing, SimpleNamespace(identifier="com.disney.disneyplus", name="Disney+"))
        self.assertEqual(result["state"], "playing")
        self.assertEqual(result["attributes"], {
            "app_id": "com.disney.disneyplus", "app_name": "Disney+", "media_content_type": "tvshow",
            "media_content_id": "episode-id", "media_title": "Example Episode", "media_series_title": "Example series",
            "media_season": 2, "media_episode": 4, "media_duration": 1500, "media_position": 1200,
        })

    def test_no_app_is_reported_as_unknown_metadata(self):
        self.assertIsNone(playback_payload(Playing(), None)["attributes"]["app_id"])

    def test_disney_native_episode_decodes_compact_artist_marker(self):
        app = SimpleNamespace(identifier="com.disney.disneyplus", name="Disney+")
        for season, expected in [(None, (3, 3, "J'apprends à faire pousser des zombies")),
                                 (2, (2, None, "Percy Jackson et les Olympiens"))]:
            playing = Playing(device_state=DeviceState.Playing, title="Percy Jackson et les Olympiens",
                              artist="S3:E3 J'apprends à faire pousser des zombies", season_number=season)
            attributes = playback_payload(playing, app)["attributes"]
            self.assertEqual((attributes["media_season"], attributes["media_episode"], attributes["media_title"]), expected)
            if season is None:
                self.assertEqual(attributes["media_series_title"], "Percy Jackson et les Olympiens")
                self.assertEqual(attributes["media_content_type"], "tvshow")

    def test_disney_native_episode_accepts_a_numbered_season_without_a_prefix(self):
        playing = Playing(device_state=DeviceState.Playing, title="American Horror Story",
                          artist="13\u00a0: E11 La fin heureuse de Madison")
        for app_id in ["com.disney.disneyplus", "com.amazon.aiv.aivapp"]:
            attributes = playback_payload(playing, SimpleNamespace(identifier=app_id))["attributes"]
            if app_id == "com.disney.disneyplus":
                self.assertEqual((attributes["media_season"], attributes["media_episode"]), (13, 11))
                self.assertEqual(attributes["media_series_title"], "American Horror Story")
                self.assertEqual(attributes["media_title"], "La fin heureuse de Madison")
            else:
                self.assertIsNone(attributes["media_season"])
                self.assertIsNone(attributes["media_episode"])

    def test_explicit_artist_episode_label_is_independent_of_the_app(self):
        playing = Playing(device_state=DeviceState.Playing, title="Example show", artist="S2:E4 An episode title")
        for app_id in ["com.netflix.Netflix", "com.cbs.ott", "com.apple.tvwatchlist"]:
            attributes = playback_payload(playing, SimpleNamespace(identifier=app_id))["attributes"]
            self.assertEqual((attributes["media_season"], attributes["media_episode"]), (2, 4))
            self.assertEqual(attributes["media_title"], "An episode title")
            self.assertEqual(attributes["media_series_title"], "Example show")

    def test_native_apple_episode_metadata_is_used_only_for_the_current_item(self):
        uid = plistlib.UID
        data = plistlib.dumps({
            "$archiver": "NSKeyedArchiver", "$top": {"root": uid(1)}, "$objects": [
                "$null", {"NS.keys": [uid(2)], "NS.objects": [uid(3)]}, "TVRAdditionalMetadata",
                {"NS.keys": [uid(4), uid(5), uid(6)], "NS.objects": [uid(7), uid(8), uid(9)]},
                "mdta/com.apple.hls.episode-title", "avkt/com.apple.avkit.seasonNumber",
                "avkt/com.apple.avkit.episodeNumber", "An episode title", "1", "4",
            ],
        }, fmt=plistlib.FMT_BINARY)
        playback = Playing(media_type=MediaType.Video, device_state=DeviceState.Paused, title="Example show", hash="item")
        for app_id, item, blob, expected in [
                ("com.apple.TVWatchList", "item", data, 4),
                ("com.apple.TVWatchList", "different", data, None),
                ("com.apple.TVWatchList", "item", b"invalid archive", None),
                ("com.amazon.aiv.AIVApp", "item", data, 4),
                ("com.amazon.amazonvideo.livingroom", "item", data, 4),
                ("com.amazon.aiv.AIVApp", "different", data, None)]:
            metadata = SimpleNamespace(item_identifier=item, metadata_field={"nowPlayingInfoData": blob}.get)
            app = SimpleNamespace(identifier=app_id)
            controller = SimpleNamespace(metadata=SimpleNamespace(app=app,
                get=lambda _: SimpleNamespace(psm=SimpleNamespace(playing=metadata))))
            attributes = snapshot(controller, playback)["attributes"]
            self.assertEqual(attributes["media_episode"], expected)
            if expected:
                self.assertEqual(attributes["media_title"], "An episode title")
                self.assertEqual(attributes["media_series_title"], "Example show")

    def test_prime_native_episode_decodes_the_localized_artist_field(self):
        playing = Playing(media_type=MediaType.Video, device_state=DeviceState.Playing,
                          title="Example series", artist="Saison\u00a01, ép.\u00a01 A sample episode")
        app = SimpleNamespace(identifier="com.amazon.aiv.AIVApp", name="Prime Video")
        attributes = playback_payload(playing, app)["attributes"]
        self.assertEqual(attributes["media_content_type"], "tvshow")
        self.assertEqual(attributes["media_series_title"], "Example series")
        self.assertEqual(attributes["media_title"], "A sample episode")
        self.assertEqual((attributes["media_season"], attributes["media_episode"]), (1, 1))

    def test_prime_native_episode_decodes_an_abbreviated_marker_without_a_comma(self):
        playing = Playing(media_type=MediaType.Video, device_state=DeviceState.Playing,
                          title="Example series", artist="S.\u00a01 Ép.\u00a05 Sample title")
        app = SimpleNamespace(identifier="com.amazon.aiv.AIVApp", name="Prime Video")
        attributes = playback_payload(playing, app)["attributes"]
        self.assertEqual(attributes["media_series_title"], "Example series")
        self.assertEqual(attributes["media_title"], "Sample title")
        self.assertEqual((attributes["media_season"], attributes["media_episode"]), (1, 5))

    def test_prime_native_episode_accepts_numbers_when_the_title_is_absent(self):
        playing = Playing(media_type=MediaType.Video, series_name="Example series", artist="S1E5")
        app = SimpleNamespace(identifier="com.amazon.aiv.aivapp", name="Prime Video")
        attributes = playback_payload(playing, app)["attributes"]
        self.assertEqual(attributes["media_title"], "Example series")
        self.assertEqual((attributes["media_season"], attributes["media_episode"]), (1, 5))

    def test_prime_video_without_explicit_episode_marker_remains_ambiguous(self):
        playing = Playing(media_type=MediaType.Video, title="Example", artist="A person")
        app = SimpleNamespace(identifier="com.amazon.aiv.AIVApp", name="Prime Video")
        attributes = playback_payload(playing, app)["attributes"]
        self.assertEqual(attributes["media_content_type"], "video")
        self.assertIsNone(attributes["media_series_title"])

    def test_canal_native_subtitle_is_display_metadata(self):
        playing = Playing(media_type=MediaType.Video, title="Example show", artist="Guest episode")
        app = SimpleNamespace(identifier="com.canalplusdistrib.mycanal.prod", name="CANAL+")
        fields = playback_payload(playing, app)["attributes"]
        self.assertEqual(fields["media_title"], "Example show")
        self.assertEqual(fields["media_subtitle"], "Guest episode")
        self.assertIsNone(fields["media_episode"])
        self.assertNotIn("media_subtitle", playback_payload(playing, None)["attributes"])


class StubUpdater:
    def __init__(self, supported=True):
        self.listener = None
        self.supported = supported
        self.started = False
        self.stopped = False

    def start(self):
        if not self.supported:
            raise NotSupportedError
        self.started = True

    def stop(self):
        self.stopped = True

    def emit(self, state, title="Fixture"):
        self.listener.playstatus_update(self, Playing(device_state=state, title=title))


class AppleTvSnapshotTests(unittest.IsolatedAsyncioTestCase):
    async def test_unicast_is_used_only_when_multicast_does_not_find_the_configured_device(self):
        opts = SimpleNamespace(host=None, name="Living room Apple TV")
        expected = SimpleNamespace(name=opts.name)
        other = SimpleNamespace(name="Other Apple TV")
        loop = asyncio.get_running_loop()
        with patch("apple_tv.pyatv.scan", new=AsyncMock(side_effect=[[other], [expected]])) as discover:
            self.assertIs(await scan(opts, None, loop, fallback_host="192.0.2.1"), expected)
            self.assertEqual([call.kwargs["hosts"] for call in discover.await_args_list], [None, ["192.0.2.1"]])
        with patch("apple_tv.pyatv.scan", new=AsyncMock(return_value=[expected])) as discover:
            self.assertIs(await scan(opts, None, loop, fallback_host="192.0.2.1"), expected)
            discover.assert_awaited_once()

    async def test_transient_push_updates_keep_their_order_and_stop_on_close(self):
        updater = StubUpdater()

        async def playing():
            return Playing(device_state=DeviceState.Playing)

        controller = SimpleNamespace(push_updater=updater, metadata=SimpleNamespace(playing=playing, app=None))
        async with aclosing(playback_snapshots(controller, 10, once=False)) as snapshots:
            self.assertEqual((await anext(snapshots))["state"], "playing")
            self.assertTrue(updater.started)
            updater.emit(DeviceState.Paused)
            updater.emit(DeviceState.Stopped)
            updater.emit(DeviceState.Playing, title="Next episode")
            received = [await asyncio.wait_for(anext(snapshots), 0.5) for _ in range(3)]
            self.assertEqual([payload["state"] for payload in received], ["paused", "stopped", "playing"])
            self.assertEqual(received[-1]["attributes"]["media_title"], "Next episode")
        self.assertTrue(updater.stopped)
        self.assertIsNone(updater.listener)

    async def test_a_poll_cannot_overwrite_a_newer_notification(self):
        updater = StubUpdater()

        async def playing():
            updater.emit(DeviceState.Stopped)
            return Playing(device_state=DeviceState.Playing)

        controller = SimpleNamespace(push_updater=updater, metadata=SimpleNamespace(playing=playing, app=None))
        async with aclosing(playback_snapshots(controller, 10, once=False)) as snapshots:
            self.assertEqual((await asyncio.wait_for(anext(snapshots), 0.5))["state"], "stopped")

    async def test_polling_continues_when_notifications_are_unsupported(self):
        updater = StubUpdater(supported=False)
        samples = iter((DeviceState.Playing, DeviceState.Paused))

        async def playing():
            return Playing(device_state=next(samples))

        controller = SimpleNamespace(push_updater=updater, metadata=SimpleNamespace(playing=playing, app=None))
        async with aclosing(playback_snapshots(controller, 0.01, once=False)) as snapshots:
            self.assertEqual((await anext(snapshots))["state"], "playing")
            self.assertEqual((await asyncio.wait_for(anext(snapshots), 0.5))["state"], "paused")

    async def test_one_snapshot_does_not_subscribe(self):
        updater = StubUpdater()

        async def playing():
            return Playing(device_state=DeviceState.Paused)

        controller = SimpleNamespace(push_updater=updater, metadata=SimpleNamespace(playing=playing, app=None))
        snapshots = [payload async for payload in playback_snapshots(controller, 10, once=True)]
        self.assertEqual([payload["state"] for payload in snapshots], ["paused"])
        self.assertFalse(updater.started)

    async def test_overflow_marks_the_gap_before_the_latest_update(self):
        listener = PlaybackListener(SimpleNamespace(metadata=SimpleNamespace(app=None)))
        for _ in range(16):
            listener.enqueue({"state": "playing"})
        listener.enqueue({"state": "stopped"})
        self.assertEqual(listener.queue.get_nowait(), {"state": "unavailable"})
        self.assertEqual(listener.queue.get_nowait(), {"state": "stopped"})
        self.assertTrue(listener.queue.empty())


class AppleTvReconnectTests(unittest.IsolatedAsyncioTestCase):
    async def test_blocked_controller_reconnects_without_losing_queued_terminal(self):
        from apple_tv import monitor
        from pyatv.exceptions import BlockedStateError

        with TemporaryDirectory() as directory:
            storage = Path(directory) / "fixture.json"
            storage.touch()
            options = SimpleNamespace(storage=storage, device="fixture", once=False, server="", token_file=None,
                                      docker_context=None, collector_owner=None, interval=0)
            config = SimpleNamespace(identifier="fixture", name="fixture")
            controller = SimpleNamespace(close=lambda: [])
            sent = asyncio.Event()
            loop = asyncio.get_running_loop()
            calls = []

            async def snapshots(*args):
                if not calls:
                    calls.append(True)
                    yield {"state": "idle"}
                    raise BlockedStateError("disconnected")
                await asyncio.wait_for(sent.wait(), 1)

            def send(*args):
                loop.call_soon_threadsafe(sent.set)
                return False

            with (patch("apple_tv.collector_endpoint", return_value=("", "")),
                  patch("apple_tv.scan", AsyncMock(return_value=config)),
                  patch("apple_tv.pyatv.connect", AsyncMock(return_value=controller)) as connect,
                  patch("apple_tv.playback_snapshots", snapshots),
                  patch("apple_tv.send_snapshot", side_effect=send) as publish):
                await asyncio.wait_for(monitor(options, None, loop, config), 2)
                self.assertEqual(connect.await_count, 2)
                self.assertEqual(publish.call_args.args[3]["state"], "idle")
