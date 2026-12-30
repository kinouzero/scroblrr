import asyncio
import socket
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import ClientSession, ClientTimeout, TCPConnector
from aiohttp.abc import AbstractResolver
from pyatv.const import DeviceModel, PairingRequirement, Protocol
from pychromecast.const import CAST_TYPE_AUDIO, CAST_TYPE_CHROMECAST, CAST_TYPE_GROUP
from pychromecast.controllers.media import MediaStatus
from yarl import URL

from network import apple_devices, cast_payload, discover_apple, pair_discovered, read_cast, run, supports_pairing, watch_cast
from network_artwork import public_image_socket, public_image_url, read_network_image


class NetworkPairingTests(unittest.IsolatedAsyncioTestCase):
    async def test_unavailable_cast_retries_without_restarting_other_sources(self):
        recovered = asyncio.Event()
        stopped = asyncio.Event()
        delays = []

        async def hold(*_):
            await stopped.wait()

        async def cast(*_):
            if len(delays) < 2:
                raise OSError("Multicast unavailable")
            recovered.set()
            await hold()

        async def wait(seconds):
            delays.append(seconds)

        options = SimpleNamespace(server="", token_file=None, docker_context=None, collector_owner=None)
        with (patch("network.collector_endpoint", return_value=("local/", Path("/tmp/fixture"))),
              patch("network.discover_apple", side_effect=hold) as apple,
              patch("network.discover_dlna", side_effect=hold) as dlna,
              patch("network.watch_pairing", side_effect=hold) as pairing,
              patch("network.discover_cast", cast), patch("network.asyncio.sleep", wait)):
            task = asyncio.create_task(run(options))
            try:
                await asyncio.wait_for(recovered.wait(), 1)
                self.assertEqual(delays, [5, 10])
                for worker in (apple, dlna, pairing):
                    worker.assert_awaited_once()
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

    async def test_paired_reader_takes_priority_and_restarts_after_a_worker_error(self):
        devices = [(str(i), SimpleNamespace(name=str(i)), False) for i in range(7)]
        devices.append(("paired", SimpleNamespace(name="TV"), True))
        blocked, candidates = set(), {}
        attempts = []

        async def watch(options, *_):
            attempts.append(options.device)
            if len(attempts) == 1:
                raise OSError("Temporary failure")
            return False

        announced = []

        scan = AsyncMock(side_effect=[[], [], [], asyncio.CancelledError()])

        async def next_scan(_):
            announced.append(set(candidates))

        with TemporaryDirectory() as directory:
            options = SimpleNamespace(storage=Path(directory) / "devices.json", server="", token_file=None,
                                      docker_context=None, collector_owner=None, exclude_apple=[])
            with (patch("network.pyatv.scan", scan), patch("network.apple_devices", return_value=devices),
                  patch("network.monitor", watch), patch("network.supports_pairing", return_value=True),
                  patch("network.send_snapshot"), patch("network.asyncio.sleep", next_scan)):
                with self.assertRaises(asyncio.CancelledError):
                    await discover_apple(options, "local", None, candidates, blocked)
        self.assertEqual(attempts, ["paired", "paired"])
        self.assertEqual(blocked, {"paired"})
        self.assertEqual(len(announced[-1]), 7)
        self.assertIn("paired", announced[-1])
        self.assertFalse(candidates)

    async def test_only_explicit_pairing_opens_one_pin_prompt_and_persists_credentials(self):
        service = SimpleNamespace(enabled=True, pairing=PairingRequirement.Mandatory)
        config = SimpleNamespace(get_service=lambda protocol: service if protocol == Protocol.AirPlay else None)
        handler = SimpleNamespace(device_provides_pin=True, has_paired=True, begin=AsyncMock(), finish=AsyncMock(),
                                  close=AsyncMock(), pin=Mock())
        storage = SimpleNamespace(load=AsyncMock(), save=AsyncMock())
        waiting = asyncio.Event()
        pin = asyncio.get_running_loop().create_future()
        with TemporaryDirectory() as directory:
            path = Path(directory) / "devices.json"
            path.touch()
            with patch("network.pyatv.pair", new=AsyncMock(return_value=handler)) as pair, patch("network.FileStorage", return_value=storage):
                self.assertTrue(supports_pairing(config))
                pair.assert_not_awaited()
                job = asyncio.create_task(pair_discovered(config, path, pin, waiting.set))
                await asyncio.wait_for(waiting.wait(), 1)
                handler.begin.assert_awaited_once()
                handler.finish.assert_not_awaited()
                pin.set_result("0123")
                await job
                pair.assert_awaited_once()
                handler.pin.assert_called_once_with(123)
                handler.finish.assert_awaited_once()
                handler.close.assert_awaited_once()
                storage.save.assert_awaited_once()
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    async def test_disabled_pairing_contacts_no_device(self):
        service = SimpleNamespace(enabled=True, pairing=PairingRequirement.Disabled)
        config = SimpleNamespace(get_service=lambda _: service)
        with patch("network.pyatv.pair", new=AsyncMock()) as pair:
            self.assertFalse(supports_pairing(config))
            with self.assertRaises(RuntimeError):
                await pair_discovered(config, None, None, None)
            pair.assert_not_awaited()


class CastManufacturerTests(unittest.IsolatedAsyncioTestCase):
    async def test_cast_reports_manufacturer_even_when_named_after_a_room(self):
        info = SimpleNamespace(uuid=SimpleNamespace(hex="fixture"), friendly_name="Living room", manufacturer="Sony")
        with patch("network.pychromecast.get_chromecast_from_cast_info"), \
                patch("network.read_cast", return_value=({"state": "unavailable"}, None)), \
                patch("telemetry.send_snapshot", return_value=False) as send:
            await watch_cast(info, None, "http://fixture/", "key", None)
        self.assertEqual(send.call_args.kwargs["label"], "Living room")
        self.assertEqual(send.call_args.args[3]["attributes"]["manufacturer"], "Sony")


class NetworkPlaybackTests(unittest.TestCase):
    def setUp(self):
        self.receiver = SimpleNamespace(app_id="app", display_name="Example player", session_id="1",
                                        namespaces=["urn:x-cast:com.google.cast.media"])

    def test_cast_payload_keeps_episode_metadata_and_hides_content_urls(self):
        media = MediaStatus()
        media.update({"status": [{
            "playerState": "PLAYING", "currentTime": 315,
            "media": {"contentId": "https://example.test/video?credential=fixture", "duration": 1200,
                      "metadata": {"metadataType": 2, "title": "Pilot", "seriesTitle": "Series", "season": 1, "episode": 2}},
        }]})
        payload = cast_payload(self.receiver, media)
        self.assertEqual(payload["state"], "playing")
        self.assertEqual(payload["attributes"]["media_content_type"], "tvshow")
        self.assertEqual(payload["attributes"]["media_episode"], 2)
        self.assertEqual(payload["attributes"]["media_series_title"], "Series")
        self.assertEqual(payload["attributes"]["media_position"], 315)
        self.assertNotIn("credential", payload["attributes"]["media_content_id"])

    def test_empty_cast_session_clears_cached_media_without_sending_control_commands(self):
        previous = MediaStatus()
        previous.player_state = "PLAYING"
        previous.media_metadata = {"title": "Previous title"}
        caster = SimpleNamespace(status=self.receiver, is_idle=False, cast_type=None,
            media_controller=SimpleNamespace(namespace=self.receiver.namespaces[0], status=previous))

        def send(namespace, payload, callback_function):
            self.assertEqual(namespace, self.receiver.namespaces[0])
            self.assertEqual(payload, {"type": "GET_STATUS"})
            callback_function(True, {"type": "MEDIA_STATUS", "status": []})

        caster.socket_client = SimpleNamespace(is_connected=True, send_app_message=send)
        self.assertEqual(read_cast(caster), ({"state": "idle"}, None))
        caster.socket_client.is_connected = False
        self.assertEqual(read_cast(caster), ({"state": "unavailable"}, None))

    def test_cast_audio_devices_and_groups_report_their_role_without_polling_media(self):
        for cast_type in (CAST_TYPE_AUDIO, CAST_TYPE_GROUP):
            with self.subTest(cast_type=cast_type):
                cast = SimpleNamespace(cast_type=cast_type, socket_client=SimpleNamespace(is_connected=True))
                self.assertEqual(read_cast(cast), ({"state": "audio-output"}, None))
                cast.socket_client.is_connected = False
                self.assertEqual(read_cast(cast), ({"state": "unavailable"}, None))

    def test_cast_artwork_tracks_current_metadata_without_exposing_urls(self):
        image = "https://cdn.example.test/poster.png?key=fixture"
        media = MediaStatus()
        data = {"type": "MEDIA_STATUS", "status": [{"playerState": "PAUSED", "mediaSessionId": 2,
            "media": {"contentId": "https://video.example.test/media?key=fixture", "metadata": {
                "title": "Pilot", "season": 1, "episode": 1,
                "images": [None, {"url": "http://cdn.example.test/other"}, {"url": image}],
            }}}]}

        def send(namespace, payload, callback_function):
            media.update(data)
            callback_function(True, data)

        caster = SimpleNamespace(status=self.receiver, is_idle=False, cast_type=CAST_TYPE_CHROMECAST,
            socket_client=SimpleNamespace(is_connected=True, send_app_message=send),
            media_controller=SimpleNamespace(namespace=self.receiver.namespaces[0], status=media))
        playback, (key, reference) = read_cast(caster)
        self.assertEqual(playback["state"], "paused")
        self.assertNotIn("key=fixture", str(playback))
        self.assertEqual(reference, URL(image))
        self.assertRegex(key, r"^[a-f0-9]{64}$")
        data["status"][0]["currentTime"] = 42
        self.assertEqual(read_cast(caster)[1][0], key)
        data["status"][0]["media"]["metadata"]["episode"] = 2
        self.assertNotEqual(read_cast(caster)[1][0], key)
        del data["status"][0]["media"]
        self.assertIsNone(read_cast(caster)[1])

    def test_cast_artwork_rejects_non_https_and_credentials(self):
        for value in ("http://example.test/cover", "https://example.test:444/cover",
                      "https://:secret@example.test/cover", "https://example.test/cover#fragment", "file:///cover",
                      "https://example.test:bad/cover"):
            with self.subTest(value=value):
                self.assertIsNone(public_image_url(value))

    def test_image_connector_only_creates_sockets_for_public_ipv4(self):
        def info(host, port=443, family=socket.AF_INET):
            return family, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (host, port)

        with patch("network_artwork.socket.socket") as make_socket:
            for candidate in (info("127.0.0.1"), info("192.168.10.2"), info("169.254.169.254"),
                              info("100.64.0.5"), info("239.0.0.1"), info("::ffff:127.0.0.1", family=socket.AF_INET6),
                              info("1.1.1.1", 80)):
                with self.assertRaises(OSError):
                    public_image_socket(candidate)
            make_socket.assert_not_called()
            self.assertIs(public_image_socket(info("1.1.1.1")), make_socket.return_value)
            make_socket.assert_called_once_with(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP)

    def test_apple_discovery_keeps_stable_identity_and_respects_pairing(self):
        def tv(name, identifier, credentials, model=DeviceModel.Gen4K):
            airplay = SimpleNamespace(identifier="stable-id", enabled=True, credentials=credentials)
            return SimpleNamespace(name=name, identifier=identifier, device_info=SimpleNamespace(model=model),
                services=[airplay], get_service=lambda protocol: airplay if protocol == Protocol.AirPlay else None)

        first = tv("Bedroom", "protocol-id", None)
        renamed = tv("New Bedroom", "new-protocol-id", "fixture")
        skipped = tv("Living room", "legacy", "fixture")
        speaker = tv("Speaker", "speaker", None, DeviceModel.HomePod)
        [(device, _, paired)] = apple_devices([first, skipped, speaker], {"Living room"})
        [(new_device, _, now_paired)] = apple_devices([renamed], set())
        self.assertEqual(device, new_device)
        self.assertFalse(paired)
        self.assertTrue(now_paired)


class NetworkArtworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_cast_image_connector_checks_resolved_addresses_before_connecting(self):
        seen = []

        class FixtureResolver(AbstractResolver):
            async def resolve(self, host, port=0, family=socket.AF_INET):
                return [{"hostname": host, "host": "127.0.0.1", "port": port, "family": family,
                         "proto": socket.IPPROTO_TCP, "flags": 0}]

            async def close(self):
                pass

        def factory(info):
            seen.append(info[-1])
            return public_image_socket(info)

        connector = TCPConnector(family=socket.AF_INET, socket_factory=factory, resolver=FixtureResolver())
        async with ClientSession(connector=connector, timeout=ClientTimeout(total=2)) as session:
            self.assertIsNone(await read_network_image(session, URL("https://cdn.example.test/poster.png")))
        self.assertEqual(seen, [("127.0.0.1", 443)])
