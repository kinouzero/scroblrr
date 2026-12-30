import asyncio
import base64
import json
import tempfile
import threading
import unittest
from datetime import timedelta
from enum import Enum
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from windows_media import ARTWORK_LIMIT, playback_times, read_players, read_session, read_thumbnail, run


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=")


class Status(Enum):
    PLAYING = 4
    STOPPED = 3
    PAUSED = 5


class Session:
    def __init__(self, app_id, status=Status.PLAYING, title="Example movie", thumbnail=None):
        self.source_app_user_model_id = app_id
        self.status = status
        self.title = title
        self.thumbnail = thumbnail

    def get_playback_info(self):
        return SimpleNamespace(playback_status=self.status)

    async def try_get_media_properties_async(self):
        return SimpleNamespace(title=self.title, thumbnail=self.thumbnail)

    def get_timeline_properties(self):
        return SimpleNamespace(start_time=timedelta(seconds=10), end_time=timedelta(seconds=110),
                               position=timedelta(seconds=25.5))


class WindowsMediaTests(unittest.IsolatedAsyncioTestCase):
    async def test_sessions_expose_human_readable_labels_and_unique_device_keys(self):
        app_id = r"C:\private\Chrome.EXE"
        manager = SimpleNamespace(get_sessions=lambda: [Session(app_id), Session(app_id, Status.PAUSED, "Another title")])
        players, thumbnails = await read_players(manager, "host")
        self.assertEqual(len(players), 2)
        self.assertEqual(thumbnails, {})
        self.assertTrue(all(device.startswith("windows-") for device in players))
        next_players, _ = await read_players(manager, "host")
        self.assertEqual(list(players), list(next_players))
        (label, first), (_, second) = players.values()
        self.assertEqual(label, "Chrome")
        self.assertEqual(first, {"state": "playing", "attributes": {"app_name": "Chrome",
            "media_title": "Example movie", "media_content_type": "other", "media_duration": 100, "media_position": 15.5}})
        self.assertEqual(second["state"], "paused")
        self.assertNotIn("private", json.dumps(players))

    async def test_media_access_failure_preserves_state_and_closed_sessions_clear(self):
        session = Session("Spotify.exe", title="file:///private/album.mp3")
        payload, thumbnail = await read_session(session, "Spotify")
        self.assertIsNone(payload["attributes"]["media_title"])
        self.assertIsNone(thumbnail)
        self.assertEqual(playback_times(SimpleNamespace(position=timedelta(seconds=9))), (None, None))

        async def missing_metadata():
            raise OSError("Unavailable metadata")

        session.try_get_media_properties_async = missing_metadata
        active, _ = await read_session(session, "Spotify")
        self.assertEqual(active["state"], "playing")
        self.assertIsNone(active["attributes"]["media_title"])

        async def stop_while_reading():
            session.status = Status.STOPPED
            return SimpleNamespace(title="Old media")

        session.try_get_media_properties_async = stop_while_reading
        self.assertEqual(await read_session(session, "Spotify"), ({"state": "idle"}, None))

    async def test_playback_type_distinguishes_music_and_video_on_the_same_app(self):
        session = Session("VLC.exe")
        for kind in ("MUSIC", "VIDEO", None):
            session.get_playback_info = lambda: SimpleNamespace(playback_status=Status.PLAYING,
                                                               playback_type=SimpleNamespace(name=kind))
            payload, _ = await read_session(session, "VLC")
            self.assertEqual(payload["attributes"]["media_content_type"], kind.lower() if kind else "other")

    async def test_embedded_thumbnail_rejects_nonimages_and_oversized_or_truncated_streams(self):
        image = Thumbnail(PNG)
        self.assertEqual(await read_thumbnail(image, Reader), ("image/png", PNG))
        self.assertTrue(image.closed)
        for thumbnail in (Thumbnail(b"<svg/>"), Thumbnail(b"", size=ARTWORK_LIMIT + 1), Thumbnail(PNG, size=len(PNG) + 1)):
            self.assertIsNone(await read_thumbnail(thumbnail, Reader))
            self.assertTrue(thumbnail.closed)

    async def test_simulated_windows_session_sends_artwork_only_when_requested(self):
        requests = []
        token = "windows_fixture_abcdefghijklmnopqrstuvwxyz"
        request_artwork = True

        class FixtureHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers["Content-Length"])
                requests.append((self.path, self.headers["Authorization"], json.loads(self.rfile.read(length))))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(json.dumps({"accepted": True, "artworkNeeded": request_artwork}).encode())

            def log_message(self, *_):
                pass

        with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler) as server:
            path = Path(directory) / "key"
            path.write_text(token, encoding="utf-8")
            options = SimpleNamespace(server=f"http://127.0.0.1:{server.server_port}", token_file=path, once=True)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                manager = SimpleNamespace(get_sessions=lambda: [Session("msedge.exe", thumbnail=Thumbnail(PNG)),
                                                                Session("vlc", Status.STOPPED)])
                async def collect_thumbnail(reference):
                    return await read_thumbnail(reference, Reader)

                with (
                    patch("windows_media.session_manager", return_value=manager),
                    patch("windows_media.read_thumbnail", side_effect=collect_thumbnail),
                ):
                    self.assertEqual(await run(options), 0)
                    request_artwork = False
                    self.assertEqual(await run(options), 0)
            finally:
                await asyncio.to_thread(server.shutdown)
                thread.join()
        [(path, authorization, body), (artwork_path, artwork_authorization, artwork), (second_path, _, second)] = requests
        self.assertEqual((path, artwork_path, second_path), ("/api/collector/players", "/api/collector/artwork", "/api/collector/players"))
        self.assertEqual((authorization, artwork_authorization), (f"Bearer {token}", f"Bearer {token}"))
        self.assertEqual(body["label"], "Microsoft Edge")
        self.assertEqual(body["playback"]["attributes"]["media_title"], "Example movie")
        self.assertEqual((body["artworkKey"], body["device"]), (artwork["key"], artwork["device"]))
        self.assertEqual(second["artworkKey"], artwork["key"])
        self.assertEqual(artwork["type"], "image/png")
        self.assertEqual(base64.b64decode(artwork["data"]), PNG)


class Thumbnail:
    def __init__(self, contents, size=None):
        self.contents = contents
        self.size = len(contents) if size is None else size
        self.closed = False

    async def open_read_async(self):
        return self

    def get_input_stream_at(self, position):
        return self.contents[position:]

    def close(self):
        self.closed = True


class Reader:
    def __init__(self, contents):
        self.contents = contents

    async def load_async(self, size):
        return min(size, len(self.contents))

    def read_bytes(self, destination):
        destination[:] = self.contents[:len(destination)]

    def close(self):
        pass
