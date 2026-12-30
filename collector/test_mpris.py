import json
import unittest
from unittest.mock import patch

from jeepney import HeaderFields, new_error, new_method_return

from mpris import PLAYER_INTERFACE, PLAYER_PATH, playback_payload, player_devices, read_players
from telemetry import publish_players


PROPERTIES = {
    "PlaybackStatus": ("s", "Playing"), "Position": ("x", 3500000),
    "Metadata": ("a{sv}", {"xesam:title": ("s", "Example episode"), "mpris:length": ("x", 1200000000),
                           "xesam:url": ("s", "https://www.netflix.com/watch/42?fixture-secret=1"),
                           "mpris:artUrl": ("s", "file:///private/cover.png")}),
}


class MprisTests(unittest.IsolatedAsyncioTestCase):
    def test_metadata_keeps_title_and_seconds_without_shared_urls(self):
        payload = playback_payload(PROPERTIES, "Firefox")
        self.assertEqual(payload, {"state": "playing", "attributes": {
            "app_name": "Netflix", "media_title": "Example episode", "media_content_type": "other",
            "media_duration": 1200, "media_position": 3.5,
        }})
        self.assertNotIn("fixture-secret", json.dumps(payload))
        self.assertNotIn("file:", json.dumps(payload))
        self.assertEqual(playback_payload({**PROPERTIES, "PlaybackStatus": ("s", "Stopped")}, "Firefox"), {"state": "idle"})
        spoofed = {**PROPERTIES, "Metadata": ("a{sv}", {"xesam:url": ("s", "https://netflix.com.example.test/watch")})}
        self.assertEqual(playback_payload(spoofed, "Firefox")["attributes"]["app_name"], "Firefox")
        for location in ("file:///private/cover.png", "/private/video.mkv", "https://cdn.example.test/video?secret=hidden"):
            metadata = {"xesam:title": ("s", location)}
            updated = {**PROPERTIES, "Metadata": ("a{sv}", metadata)}
            self.assertIsNone(playback_payload(updated, "Firefox")["attributes"]["media_title"])

    def test_single_player_identity_survives_restart_and_duplicate_instances_remain_distinct(self):
        first = "org.mpris.MediaPlayer2.firefox.instance1234"
        restarted = "org.mpris.MediaPlayer2.firefox.instance9876"
        [(_, device, label)] = player_devices([first, "org.freedesktop.DBus"], "host")
        self.assertEqual(label, "Firefox")
        self.assertEqual(list(player_devices([restarted], "host"))[0][1], device)
        duplicates = list(player_devices([first, restarted], "host"))
        self.assertEqual(len({entry[1] for entry in duplicates}), 2)

    async def test_queries_use_read_only_dbus_methods_and_skip_a_failed_player(self):
        good = "org.mpris.MediaPlayer2.firefox"
        bad = "org.mpris.MediaPlayer2.vlc"
        requests = []

        class FakeRouter:
            async def send_and_get_reply(self, message):
                header = message.header.fields
                member = header[HeaderFields.member]
                requests.append(member)
                if member == "ListNames":
                    return new_method_return(message, signature="as", body=([good, bad, ":1.1"],))
                self_test.assertEqual(member, "GetAll")
                self_test.assertEqual(header[HeaderFields.path], PLAYER_PATH)
                self_test.assertEqual(message.body, (PLAYER_INTERFACE,))
                if header[HeaderFields.destination] == bad:
                    return new_error(message, "org.freedesktop.DBus.Error.ServiceUnknown")
                return new_method_return(message, signature="a{sv}", body=(PROPERTIES,))

        self_test = self
        players = await read_players(FakeRouter(), "host")
        self.assertEqual(requests.count("ListNames"), 1)
        self.assertEqual(requests.count("GetAll"), 2)
        self.assertEqual({label: payload["state"] for label, payload in players.values()},
                         {"Firefox": "playing", "VLC": "unavailable"})

    async def test_only_active_and_previously_seen_readers_are_sent(self):
        playing = playback_payload(PROPERTIES, "Firefox")
        readings = {"mpris-next": ("Firefox", playing), "mpris-stopped": ("VLC", {"state": "idle"}),
                    "mpris-ignored": ("Ignored", {"state": "idle"})}
        previous = {"mpris-stopped": "VLC", "mpris-gone": "mpv"}
        with patch("telemetry.send_snapshot") as send:
            active, accepted = await publish_players("https://example.test/api/collector/players", "fixture", readings, previous)
        self.assertTrue(accepted)
        self.assertEqual(active, {"mpris-next": "Firefox"})
        states = {call.args[2]: call.args[3]["state"] for call in send.call_args_list}
        self.assertEqual(states, {"mpris-next": "playing", "mpris-stopped": "idle", "mpris-gone": "unavailable"})
