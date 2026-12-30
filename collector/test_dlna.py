import asyncio
import base64
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer
from async_upnp_client.const import HttpRequest
from async_upnp_client.exceptions import UpnpError
from yarl import URL

from dlna import (AV_TRANSPORT, CONNECTION_MANAGER, RENDERER, RendererRequester, artwork_url, discovery_endpoint,
                  has_audio_only_sink, read_renderer, track_metadata, watch_renderer)
from network_artwork import read_network_image
from telemetry import ARTWORK_LIMIT


TRACK = """<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"
    xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">
    <item><dc:title>Example</dc:title><upnp:class>object.item.videoItem.movie</upnp:class></item>
</DIDL-Lite>"""
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=")


class DlnaTests(unittest.IsolatedAsyncioTestCase):
    def test_audio_only_formats_exclude_video_and_unknown_renderers(self):
        audio = "http-get:*:MP3:*,http-get:*:audio/L16;rate=44100;channels=2:*,http-get:*:application/ogg:*"
        self.assertTrue(has_audio_only_sink(audio))
        for sink in (None, "", "http-get:*:application/ogg:*", "malformed",
                     audio + ",http-get:*:video/mp4:*", audio + ",http-get:*:*:*",
                     audio + ",http-get:*:application/octet-stream:*"):
            with self.subTest(sink=sink):
                self.assertFalse(has_audio_only_sink(sink))

    async def test_audio_only_renderer_reports_output_without_polling_playback(self):
        device = SimpleNamespace(device_type=RENDERER + "1", friendly_name="Fixture speaker")

        async def protocol_info():
            return {"Sink": "http-get:*:audio/flac:*"}

        def action(name):
            self.assertEqual(name, "GetProtocolInfo")
            return SimpleNamespace(async_call=protocol_info)

        device.services = {
            "transport": SimpleNamespace(service_type=AV_TRANSPORT + "1", has_action=lambda _: True, device=device),
            "connections": SimpleNamespace(service_type=CONNECTION_MANAGER + "1", has_action=lambda _: True, action=action),
        }
        with patch("dlna.UpnpFactory") as factory, patch("telemetry.send_snapshot", side_effect=asyncio.CancelledError) as send:
            async def load_device(_):
                return SimpleNamespace(all_devices=[device])
            factory.return_value.async_create_device = load_device
            with self.assertRaises(asyncio.CancelledError):
                await watch_renderer(None, "http://fixture/", "key", "dlna-fixture", URL("http://fixture/device.xml"))
        self.assertEqual(send.call_args.args[3], {"state": "audio-output"})
        self.assertIsNone(send.call_args.kwargs["key"])

    async def test_device_description_and_soap_reply_reach_the_collector(self):
        service_type = AV_TRANSPORT + "1"
        description = f"""<root xmlns="urn:schemas-upnp-org:device-1-0"><device>
            <deviceType>{RENDERER}1</deviceType><friendlyName>Fixture TV</friendlyName><manufacturer>LG Electronics</manufacturer>
            <UDN>uuid:fixture</UDN><serviceList><service><serviceType>{service_type}</serviceType>
            <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
            <SCPDURL>/avt.xml</SCPDURL><controlURL>/control</controlURL><eventSubURL>/event</eventSubURL>
            </service></serviceList></device></root>"""
        scpd = """<scpd xmlns="urn:schemas-upnp-org:service-1-0"><actionList>
            <action><name>GetTransportInfo</name><argumentList>
            <argument><name>InstanceID</name><direction>in</direction><relatedStateVariable>Id</relatedStateVariable></argument>
            <argument><name>CurrentTransportState</name><direction>out</direction><relatedStateVariable>State</relatedStateVariable></argument>
            </argumentList></action></actionList><serviceStateTable>
            <stateVariable sendEvents="no"><name>Id</name><dataType>ui4</dataType></stateVariable>
            <stateVariable sendEvents="no"><name>State</name><dataType>string</dataType></stateVariable>
            </serviceStateTable></scpd>"""

        async def device(_):
            return web.Response(text=description, content_type="text/xml")

        async def service(_):
            return web.Response(text=scpd, content_type="text/xml")

        async def transport(request):
            self.assertIn("GetTransportInfo", request.headers["SOAPAction"])
            return web.Response(text=f"""<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
                <s:Body><u:GetTransportInfoResponse xmlns:u="{service_type}">
                <CurrentTransportState>PLAYING</CurrentTransportState>
                </u:GetTransportInfoResponse></s:Body></s:Envelope>""", content_type="text/xml")

        app = web.Application()
        app.add_routes([web.get("/device.xml", device), web.get("/avt.xml", service), web.post("/control", transport)])
        async with TestServer(app) as fixture, ClientSession() as session:
            with patch("telemetry.send_snapshot", side_effect=asyncio.CancelledError) as send:
                with self.assertRaises(asyncio.CancelledError):
                    await watch_renderer(session, "http://fixture/", "key", "dlna-fixture", fixture.make_url("/device.xml"))
            self.assertEqual(send.call_args.kwargs["label"], "Fixture TV")
            self.assertEqual(send.call_args.args[3]["attributes"]["manufacturer"], "LG Electronics")
            self.assertEqual(send.call_args.args[3]["state"], "playing")

    async def test_report_active_metadata_and_poll_read_only_actions(self):
        requests = []

        class Renderer:
            has_action = staticmethod(lambda name: name == "GetPositionInfo")

            def action(self, name):
                async def call(**kwargs):
                    requests.append((name, kwargs))
                    return answers[name]
                return SimpleNamespace(async_call=call)

        answers = {"GetTransportInfo": {"CurrentTransportState": "PLAYING"},
                   "GetPositionInfo": {"TrackMetaData": TRACK, "TrackDuration": "0:20:00", "RelTime": "0:05:15.5"}}
        renderer = Renderer()
        device_url = URL("http://192.168.10.2:4001/device.xml")
        self.assertEqual(await read_renderer(renderer, device_url), ({"state": "playing", "attributes": {
            "app_name": "DLNA", "media_title": "Example", "media_content_type": "video",
            "media_duration": 1200, "media_position": 315.5,
        }}, None))
        answers["GetTransportInfo"]["CurrentTransportState"] = "STOPPED"
        self.assertEqual(await read_renderer(renderer, device_url), ({"state": "idle"}, None))
        self.assertEqual(requests, [("GetTransportInfo", {"InstanceID": 0}), ("GetPositionInfo", {"InstanceID": 0}),
                                    ("GetTransportInfo", {"InstanceID": 0})])
        answers["GetTransportInfo"]["CurrentTransportState"] = "PAUSED_PLAYBACK"
        answers["GetPositionInfo"].update({
            "TrackMetaData": TRACK.replace("</item>", "<upnp:albumArtURI>/poster.jpg</upnp:albumArtURI></item>"),
            "TrackURI": "http://192.168.10.3/private.mp4",
        })
        playback, (key, reference) = await read_renderer(renderer, device_url)
        self.assertEqual(playback["state"], "paused")
        self.assertNotIn("192.168", str(playback))
        self.assertEqual(reference, device_url.with_path("/poster.jpg"))
        answers["GetPositionInfo"]["RelTime"] = "0:05:16"
        self.assertEqual((await read_renderer(renderer, device_url))[1][0], key)
        answers["GetPositionInfo"]["TrackURI"] = "http://192.168.10.3/next.mp4"
        self.assertNotEqual((await read_renderer(renderer, device_url))[1][0], key)

    async def test_dlna_artwork_reaches_the_collector_endpoint_when_requested(self):
        uploaded = asyncio.Event()
        snapshots, uploads = [], []

        async def image(request):
            self.assertNotIn("Authorization", request.headers)
            return web.Response(body=PNG, content_type="image/png")

        async def players(request):
            self.assertEqual(request.headers["Authorization"], "Bearer fixture")
            snapshots.append(await request.json())
            return web.json_response({"artworkNeeded": True}, status=202)

        async def artwork(request):
            self.assertEqual(request.headers["Authorization"], "Bearer fixture")
            uploads.append(await request.json())
            uploaded.set()
            return web.json_response({}, status=202)

        app = web.Application()
        app.add_routes([web.get("/poster", image), web.post("/collector/players", players), web.post("/collector/artwork", artwork)])
        device = SimpleNamespace(device_type=RENDERER + "1", friendly_name="Fixture TV")
        device.services = {"transport": SimpleNamespace(service_type=AV_TRANSPORT + "1",
            has_action=lambda _: True, device=device)}
        async with TestServer(app) as fixture, ClientSession() as session:
            key = "a" * 64
            with patch("dlna.UpnpFactory") as factory, patch("dlna.read_renderer", return_value=(
                    {"state": "paused"}, (key, fixture.make_url("/poster")))):
                async def load_device(_):
                    return SimpleNamespace(all_devices=[device])
                factory.return_value.async_create_device = load_device
                task = asyncio.create_task(watch_renderer(session, str(fixture.make_url("/collector/")),
                                                          "fixture", "dlna-fixture", fixture.make_url("/device.xml")))
                try:
                    await asyncio.wait_for(uploaded.wait(), 4)
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(snapshots, [{"device": "dlna-fixture", "label": "Fixture TV", "playback": {"state": "paused"},
                                      "artworkKey": key}])
        self.assertEqual(uploads, [{"device": "dlna-fixture", "key": key, "type": "image/png",
                                    "data": base64.b64encode(PNG).decode()}])

    async def test_dlna_artwork_rejects_bad_responses_and_redirects(self):
        async def get(request):
            kind = request.match_info["kind"]
            if kind == "redirect":
                raise web.HTTPFound("/valid")
            self.assertNotEqual(kind, "valid")
            if kind == "large":
                return web.Response(body=PNG + bytes(ARTWORK_LIMIT), content_type="image/png")
            if kind == "signature":
                return web.Response(body=b"wrong", content_type="image/png")
            return web.Response(body=PNG, content_type="image/svg+xml")

        app = web.Application()
        app.router.add_get("/{kind}", get)
        async with TestServer(app) as fixture, ClientSession() as session:
            for kind in ("redirect", "large", "signature", "type"):
                self.assertIsNone(await read_network_image(session, fixture.make_url("/" + kind)))

    def test_ssdp_rejects_spoofed_locations_and_keeps_stable_identity(self):
        reply = {"_remote_addr": ("192.168.10.2", 1900), "location": "http://192.168.10.2:4001/device.xml",
                 "usn": "uuid:example-id::urn:schemas-upnp-org:device:MediaRenderer:1"}
        device, url = discovery_endpoint(reply)
        self.assertEqual(url.host, "192.168.10.2")
        moved = discovery_endpoint({**reply, "_remote_addr": ("192.168.10.3", 1900),
                                    "location": "http://192.168.10.3:4001/device.xml"})
        self.assertEqual(moved[0], device)
        for location in ("http://192.168.10.3/device.xml", "http://example.test/device.xml",
                         "http://user@192.168.10.2/device.xml", "http://192.168.10.2:99999/device.xml"):
            self.assertIsNone(discovery_endpoint({**reply, "location": location}))
        self.assertIsNone(discovery_endpoint({**reply, "_remote_addr": ("169.254.169.254", 1900),
                                              "location": "http://169.254.169.254/"}))
        self.assertEqual(track_metadata("<!DOCTYPE x [<!ENTITY x SYSTEM 'file:///local'>]><x>&x;</x>"), (None, None, None))

    def test_artwork_uses_the_renderers_origin(self):
        device_url = URL("http://192.168.10.2:4001/media/device.xml")
        self.assertEqual(artwork_url("covers/poster.jpg", device_url),
                         URL("http://192.168.10.2:4001/media/covers/poster.jpg"))
        for value in ("http://192.168.10.2:4002/poster", "//192.168.10.3:4001/poster",
                      "http://user@192.168.10.2:4001/poster", "http://:secret@192.168.10.2:4001/poster",
                      "file:///tmp/poster", "/poster#fragment", " "):
            with self.subTest(value=value):
                self.assertIsNone(artwork_url(value, device_url))

    async def test_device_description_cannot_redirect_requests_to_other_origins(self):
        origin = URL("http://192.168.10.2:4001")
        requester = RendererRequester(None, origin)
        for url in ("http://192.168.10.3:4001/control", "http://192.168.10.2:4002/control"):
            with self.assertRaises(UpnpError):
                await requester.async_http_request(HttpRequest("POST", url, {}, ""))
