"""Discover DLNA renderers and read UPnP AVTransport state."""

import asyncio
import hashlib
import ipaddress
import json
import re
from xml.etree.ElementTree import ParseError

from aiohttp import ClientError, ClientSession, ClientTimeout, DummyCookieJar
from async_upnp_client.client import UpnpRequester
from async_upnp_client.client_factory import UpnpFactory
from async_upnp_client.const import HttpResponse
from async_upnp_client.exceptions import UpnpError
from async_upnp_client.search import async_search
from defusedxml.ElementTree import fromstring
from defusedxml.common import DefusedXmlException
from yarl import URL

from network_artwork import read_network_image
from telemetry import PlaybackArtwork, display_media_title, with_manufacturer


RENDERER = "urn:schemas-upnp-org:device:MediaRenderer:"
AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:"
CONNECTION_MANAGER = "urn:schemas-upnp-org:service:ConnectionManager:"
PRIVATE_LAN = tuple(ipaddress.IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
DC = "{http://purl.org/dc/elements/1.1/}"
DIDL = "{urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/}"
UPNP = "{urn:schemas-upnp-org:metadata-1-0/upnp/}"
DLNA_STATES = {"PLAYING": "playing", "PAUSED_PLAYBACK": "paused", "TRANSITIONING": "buffering",
               "STOPPED": "idle", "NO_MEDIA_PRESENT": "idle"}
MAX_RENDERERS = 8
MAX_XML = 512 * 1024
AUDIO_ALIASES = {"mp3", "wma"}
GENERIC_CONTAINERS = {"application/ogg", "application/mpegurl", "application/x-mpegurl"}


def discovery_endpoint(headers):
    """Use only an HTTP endpoint on the address that sent the SSDP response."""
    remote = headers.get("_remote_addr")
    location = headers.get("location")
    usn = headers.get("usn")
    if not remote or not isinstance(location, str) or not isinstance(usn, str) or len(location) > 2048:
        return None
    try:
        address = ipaddress.IPv4Address(remote[0])
        url = URL(location)
        if (url.scheme != "http" or url.host != str(address) or url.user is not None or url.fragment or
                not any(address in network for network in PRIVATE_LAN)):
            return None
        url.origin()
    except (ValueError, TypeError):
        return None
    identifier = usn.split("::", 1)[0].strip().lower()
    if not re.fullmatch(r"uuid:[a-z0-9._-]{1,128}", identifier):
        return None
    return "dlna-" + hashlib.sha256(identifier.encode()).hexdigest()[:32], url


class RendererRequester(UpnpRequester):
    def __init__(self, session, origin):
        self.session = session
        self.origin = origin

    async def async_http_request(self, http_request):
        url = URL(http_request.url)
        if url.user is not None or url.origin() != self.origin or http_request.method not in {"GET", "POST"}:
            raise UpnpError("UPnP endpoint outside the renderer origin")
        async with self.session.request(http_request.method, url, headers=http_request.headers, data=http_request.body,
                                        allow_redirects=False) as response:
            if 300 <= response.status < 400:
                raise UpnpError("UPnP redirect rejected")
            body = bytearray()
            async for chunk in response.content.iter_chunked(16384):
                body.extend(chunk)
                if len(body) > MAX_XML:
                    raise UpnpError("UPnP response too large")
            return HttpResponse(response.status, response.headers, body.decode("utf-8-sig", errors="replace"))


def duration_seconds(value):
    match = re.fullmatch(r"(\d{1,3}):([0-5]\d):([0-5]\d)(\.\d{1,3})?", str(value))
    if match is None:
        return None
    hours, minutes, seconds, fraction = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + int(seconds) + float(fraction or 0)


def track_metadata(text):
    if not isinstance(text, str) or len(text) > 16384:
        return None, None, None
    try:
        root = fromstring(text, forbid_dtd=True)
    except (ParseError, DefusedXmlException):
        return None, None, None
    item = root if root.tag == DIDL + "item" else root.find(f".//{DIDL}item")
    title = item.findtext(DC + "title") if item is not None else root.findtext(f".//{DC}title")
    media_class = (item.findtext(UPNP + "class", default="") if item is not None else
                   root.findtext(f".//{UPNP}class", default=""))
    kind = next((kind for prefix, kind in (("videoItem", "video"), ("audioItem", "music"), ("imageItem", "image"))
                 if media_class.startswith("object.item." + prefix)), None)
    return display_media_title(title), kind, item.findtext(UPNP + "albumArtURI") if item is not None else None


def artwork_url(value, device_url):
    if not value or len(value) > 2048:
        return None
    value = value.strip()
    if not value:
        return None
    try:
        url = device_url.join(URL(value))
        if url.raw_user is None and url.raw_password is None and not url.fragment and url.origin() == device_url.origin():
            return url
    except ValueError:
        return None


async def read_renderer(service, device_url):
    transport = await service.action("GetTransportInfo").async_call(InstanceID=0)
    state = DLNA_STATES.get(transport.get("CurrentTransportState"), "unavailable")
    if state not in {"playing", "paused", "buffering"}:
        return {"state": state}, None
    position = {}
    if service.has_action("GetPositionInfo"):
        try:
            position = await service.action("GetPositionInfo").async_call(InstanceID=0)
        except UpnpError:
            pass
    title, media_type, art = track_metadata(position.get("TrackMetaData"))
    url = artwork_url(art, device_url)
    artwork = None
    if url is not None:
        identity = [str(url), title, media_type, position.get("Track"), position.get("TrackURI")]
        artwork = (hashlib.sha256(json.dumps(identity).encode()).hexdigest(), url)
    playback = {"state": state, "attributes": {"app_name": "DLNA", "media_title": title, "media_content_type": media_type,
        "media_duration": duration_seconds(position.get("TrackDuration")), "media_position": duration_seconds(position.get("RelTime"))}}
    return playback, artwork


def has_audio_only_sink(sink):
    if not isinstance(sink, str) or not sink.strip():
        return False
    fields = [entry.split(":", 3) for entry in sink.split(",") if entry.strip()]
    if any(len(entry) != 4 for entry in fields):
        return False
    formats = {entry[2].split(";", 1)[0].strip().lower() for entry in fields}
    audio = {mime for mime in formats if mime.startswith("audio/") or mime in AUDIO_ALIASES}
    # Generic playlist and Ogg entries do not identify a media type on their own.
    return bool(audio) and not (formats - audio - GENERIC_CONTAINERS)


async def renderer_is_audio_output(device):
    service = next((service for service in device.services.values()
                    if service.service_type.startswith(CONNECTION_MANAGER) and service.has_action("GetProtocolInfo")), None)
    if service is None:
        return False
    try:
        info = await service.action("GetProtocolInfo").async_call()
    except (ClientError, UpnpError, TimeoutError, ValueError):
        return False
    return has_audio_only_sink(info.get("Sink"))


async def watch_renderer(session, endpoint, token, device, url):
    requester = RendererRequester(session, url.origin())
    renderer = await UpnpFactory(requester, non_strict=True).async_create_device(str(url))
    service = next((service for candidate in renderer.all_devices if candidate.device_type.startswith(RENDERER)
                    for service in candidate.services.values() if service.service_type.startswith(AV_TRANSPORT)
                    and service.has_action("GetTransportInfo")), None)
    if service is None:
        return
    label = service.device.friendly_name or "DLNA"
    audio_output = await renderer_is_audio_output(service.device)
    artwork = PlaybackArtwork(endpoint + "artwork", token, lambda reference: read_network_image(session, reference))
    try:
        while True:
            playback, image = ({"state": "audio-output"}, None) if audio_output else await read_renderer(service, url)
            playback = with_manufacturer(playback, getattr(service.device, "manufacturer", None))
            artwork.update({device: image} if image else {})
            try:
                await artwork.transmit(endpoint + "players", token, device, label, playback)
            except (OSError, RuntimeError):
                # A local service restart should not trigger fresh UPnP device description requests.
                pass
            await asyncio.sleep(10)
    finally:
        await artwork.close()


async def discover_dlna(endpoint, token):
    tasks = {}
    loop = asyncio.get_running_loop()
    async with ClientSession(timeout=ClientTimeout(total=4), cookie_jar=DummyCookieJar()) as session:
        try:
            while True:
                candidates = {}

                async def on_response(headers):
                    candidate = discovery_endpoint(headers)
                    if candidate and (candidate[0] in tasks or len(candidates) < 2 * MAX_RENDERERS):
                        device, url = candidate
                        candidates[device] = url

                try:
                    await async_search(on_response, timeout=3, search_target=RENDERER + "1")
                except OSError:
                    await asyncio.sleep(15)
                    continue
                now = loop.time()
                for device, (task, url, last_seen) in list(tasks.items()):
                    current = candidates.get(device, url)
                    if now - last_seen > 95 or current != url:
                        task.cancel()
                    if task.cancelling() or task.done():
                        await asyncio.gather(task, return_exceptions=True)
                        del tasks[device]
                    elif device in candidates:
                        tasks[device] = (task, url, now)
                for device, url in candidates.items():
                    if device not in tasks and len(tasks) < MAX_RENDERERS:
                        task = asyncio.create_task(run_renderer(session, endpoint, token, device, url))
                        tasks[device] = (task, url, now)
                await asyncio.sleep(30)
        finally:
            pending = [task for task, _, _ in tasks.values()]
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)


async def run_renderer(session, endpoint, token, device, url):
    try:
        await watch_renderer(session, endpoint, token, device, url)
    except (ClientError, UpnpError, TimeoutError, ValueError):
        # A stale description or unreachable renderer will be retried on discovery.
        return
