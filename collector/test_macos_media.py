import asyncio
import base64
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from macos_media import playback_artwork, playback_payload, playback_readings, read_probe, run
from telemetry import PlaybackArtwork


EPISODE = {"app": "tv", "state": "playing", "kind": "episode", "title": "The opening",
           "series": "Example series", "season": 2, "episode": 3, "duration": 1200, "position": 32.5}
KEY = "a" * 64
JPEG = bytes.fromhex("ffd8ff")


class MacosMediaTests(unittest.IsolatedAsyncioTestCase):
    def test_explicit_apple_tv_episode_preserves_series_and_position(self):
        self.assertEqual(playback_payload(EPISODE), {"state": "playing", "attributes": {
            "app_name": "Apple TV", "media_title": "The opening", "media_content_type": "episode",
            "media_series_title": "Example series", "media_season": 2, "media_episode": 3,
            "media_duration": 1200, "media_position": 32.5,
        }})
        self.assertEqual(playback_payload({**EPISODE, "app": "quicktime", "kind": "movie"})["attributes"]["media_content_type"], "other")
        self.assertEqual(playback_payload({**EPISODE, "app": "music"})["attributes"]["media_content_type"], "music")

    def test_paths_and_ambiguous_metadata_are_filtered(self):
        payload = playback_payload({"app": "tv", "state": "paused", "title": "file:///private/movie.m4v",
                                    "position": False, "duration": float("inf")})
        self.assertIsNone(payload["attributes"]["media_title"])
        self.assertIsNone(payload["attributes"]["media_duration"])
        self.assertIsNone(payload["attributes"]["media_position"])
        self.assertEqual(payload["attributes"]["media_content_type"], "other")
        readings = playback_readings([EPISODE, {"app": "music", "state": "permission-required"}], "fixture")
        self.assertEqual(len(readings), 2)
        self.assertEqual({value["state"] for _, value in readings.values()}, {"playing", "unavailable"})

    def test_artwork_keys_are_accepted_only_for_active_tv_and_music(self):
        readings = [{**EPISODE, "artworkKey": KEY},
                    {"app": "music", "state": "idle", "artworkKey": KEY},
                    {"app": "quicktime", "state": "playing", "artworkKey": KEY}]
        images = playback_artwork(readings, "fixture")
        self.assertEqual(list(images.values()), [(KEY, ("tv", KEY))])
        self.assertEqual(playback_artwork([{**EPISODE, "artworkKey": "../invalid"}], "fixture"), {})

    async def test_old_artwork_is_discarded_when_the_player_changes_media(self):
        released = asyncio.Event()

        async def image(_):
            await released.wait()
            return "image/jpeg", JPEG

        scope = PlaybackArtwork("https://example.test/api/collector/artwork", "fixture", image)
        scope.update({"device": (KEY, ("tv", KEY))})
        with patch("telemetry.send_desktop_snapshot", return_value=True), patch("telemetry.post_telemetry") as send:
            await scope.transmit("https://example.test/api/collector/players", "fixture", "device", "Apple TV", {"state": "playing"})
            scope.update({"device": ("b" * 64, ("tv", "b" * 64))})
            released.set()
            await scope.drain()
        send.assert_not_called()

    @unittest.skipUnless(os.name == "posix", "The fake native probe uses a POSIX shell")
    async def test_native_probe_response_is_read_without_shell_interpolation(self):
        with tempfile.TemporaryDirectory() as directory:
            probe = Path(directory) / "probe with spaces"
            probe.write_text("#!/bin/sh\nprintf '%s' '[{\"app\":\"music\",\"state\":\"idle\"},{\"app\":\"unrecognized\"}]'\n",
                             encoding="utf-8")
            probe.chmod(0o700)
            self.assertEqual(await read_probe(probe), [{"app": "music", "state": "idle"}])

    async def test_fixture_probe_uploads_artwork_to_account_scoped_telemetry(self):
        received = []
        token = "macos_fixture_abcdefghijklmnopqrstuvwxyz"

        class FixtureHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers["Content-Length"])
                received.append((self.path, self.headers["Authorization"], json.loads(self.rfile.read(length))))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"accepted":true,"artworkNeeded":true}')

            def log_message(self, *_):
                pass

        with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler) as server:
            key = Path(directory) / "key"
            key.write_text(token, encoding="utf-8")
            options = SimpleNamespace(probe=Path(directory) / "probe", server=f"http://127.0.0.1:{server.server_port}",
                                      docker_context=None, collector_owner=None,
                                      token_file=key, once=True, authorize=False)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                with (
                    patch("macos_media.read_probe", return_value=[{**EPISODE, "artworkKey": KEY}]),
                    patch("macos_media.read_artwork", return_value=("image/jpeg", JPEG)) as read,
                ):
                    self.assertEqual(await run(options), 0)
                    read.assert_awaited_once_with(options.probe, ("tv", KEY))
            finally:
                await asyncio.to_thread(server.shutdown)
                thread.join()
        [(path, authorization, body), (image_path, image_auth, image)] = received
        self.assertEqual(path, "/api/collector/players")
        self.assertEqual(authorization, f"Bearer {token}")
        self.assertEqual(body["label"], "Apple TV")
        self.assertEqual(body["playback"], playback_payload(EPISODE))
        self.assertEqual(body["artworkKey"], KEY)
        self.assertEqual(image_path, "/api/collector/artwork")
        self.assertEqual(image_auth, authorization)
        self.assertEqual(image["key"], body["artworkKey"])
        self.assertEqual(base64.b64decode(image["data"]), JPEG)
