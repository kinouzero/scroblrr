"""Forward Linux desktop playback from the current D-Bus session."""

import argparse
import asyncio
import hashlib
import os
import re
import socket
import sys
from pathlib import Path
from urllib.parse import urlsplit

from jeepney import DBusAddress, DBusErrorResponse, Properties, message_bus
from jeepney.io.asyncio import Proxy, open_dbus_router

from telemetry import ACTIVE_STATES, collector_endpoint, display_media_title, publish_players


PLAYER_INTERFACE = "org.mpris.MediaPlayer2.Player"
PLAYER_PATH = "/org/mpris/MediaPlayer2"
BUS_PREFIX = "org.mpris.MediaPlayer2."
BUS_NAME = re.compile(r"org\.mpris\.MediaPlayer2\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*")
PLAYER_STATES = {"Playing": "playing", "Paused": "paused", "Stopped": "idle"}
PLAYER_LABELS = {"vlc": "VLC", "mpv": "mpv", "firefox": "Firefox", "chromium": "Chromium", "chrome": "Chrome"}
PLATFORM_DOMAINS = {
    "netflix.com": "Netflix", "canalplus.com": "CANAL+", "disneyplus.com": "Disney+",
    "crunchyroll.com": "Crunchyroll", "paramountplus.com": "Paramount+",
    "tv.apple.com": "Apple TV", "primevideo.com": "Prime Video",
}


def variant(properties, name, signature):
    pair = properties.get(name)
    if isinstance(pair, tuple) and len(pair) == 2 and pair[0] == signature:
        return pair[1]
    return None


def playback_platform(url):
    if not isinstance(url, str) or len(url) > 4096:
        return None
    try:
        value = urlsplit(url)
        if value.scheme != "https" or not value.hostname or value.username is not None:
            return None
        hostname = value.hostname.rstrip(".")
    except ValueError:
        return None
    return next((platform for domain, platform in PLATFORM_DOMAINS.items()
                 if hostname == domain or hostname.endswith("." + domain)), None)


def media_seconds(value):
    if type(value) is int and 0 <= value <= 8 * 3600 * 1000000:
        return value / 1000000
    return None


def playback_payload(properties, label):
    if not isinstance(properties, dict):
        return {"state": "unavailable"}
    state = PLAYER_STATES.get(variant(properties, "PlaybackStatus", "s"), "unavailable")
    if state not in ACTIVE_STATES:
        return {"state": state}
    metadata = variant(properties, "Metadata", "a{sv}")
    if not isinstance(metadata, dict):
        metadata = {}
    platform = playback_platform(variant(metadata, "xesam:url", "s"))
    return {"state": state, "attributes": {
        "app_name": platform or label,
        "media_title": display_media_title(variant(metadata, "xesam:title", "s")),
        "media_content_type": "other",
        "media_duration": media_seconds(variant(metadata, "mpris:length", "x")),
        "media_position": media_seconds(variant(properties, "Position", "x")),
    }}


def player_devices(names, host):
    used = set()
    valid = sorted({name for name in names if isinstance(name, str) and len(name) <= 255 and BUS_NAME.fullmatch(name)})
    for name in valid[:16]:
        stem = re.sub(r"\.instance_?[\w-]+$", "", name)
        identifier = name if stem in used else stem
        used.add(stem)
        key = hashlib.sha256(f"{host}\0{identifier}".encode()).hexdigest()[:32]
        app = name[len(BUS_PREFIX):].split(".", 1)[0]
        yield name, f"mpris-{key}", PLAYER_LABELS.get(app.lower(), app)


async def read_players(router, host):
    (names,) = await asyncio.wait_for(Proxy(message_bus, router).ListNames(), 3)

    async def read_player(name, device, label):
        address = DBusAddress(PLAYER_PATH, bus_name=name, interface=PLAYER_INTERFACE)
        try:
            (properties,) = await asyncio.wait_for(Proxy(Properties(address), router).get_all(), 3)
            payload = playback_payload(properties, label)
        except (DBusErrorResponse, TimeoutError):
            payload = {"state": "unavailable"}
        return device, (label, payload)

    return dict(await asyncio.gather(*(read_player(*entry) for entry in player_devices(names, host))))


def desktop_bus():
    if os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        return "SESSION"
    address = Path("/run/user") / str(os.getuid()) / "bus"
    if address.is_socket():
        return f"unix:path={address}"
    raise RuntimeError("Run the MPRIS collector inside a Linux user session with a D-Bus session bus")


async def run(options):
    endpoint, token = collector_endpoint(options.server, options.token_file)
    endpoint += "players"
    bus = desktop_bus()
    machine_file = Path("/etc/machine-id")
    host = (machine_file.read_text(encoding="utf-8").strip() if machine_file.is_file() else socket.gethostname())
    host += f":{os.getuid()}"
    previous = {}
    reporting_error = False
    reconnect_error = False
    while True:
        try:
            async with open_dbus_router(bus) as router:
                reconnect_error = False
                while True:
                    readings = await read_players(router, host)
                    previous, accepted = await publish_players(endpoint, token, readings, previous)
                    if not accepted and not reporting_error:
                        print("Scroblrr did not accept the MPRIS playback snapshot.", file=sys.stderr, flush=True)
                    reporting_error = not accepted
                    if options.once:
                        return 0 if accepted else 1
                    await asyncio.sleep(options.interval)
        except (DBusErrorResponse, EOFError, OSError, RuntimeError, TimeoutError):
            if options.once:
                raise
            previous, _ = await publish_players(endpoint, token, {}, previous)
            if not reconnect_error:
                print("MPRIS collector will reconnect to the D-Bus session.", file=sys.stderr, flush=True)
            reconnect_error = True
            await asyncio.sleep(options.interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="http://127.0.0.1:8787")
    parser.add_argument("--token-file", type=Path, default=Path.home() / ".config" / "streamrr" / "collector.token")
    parser.add_argument("--interval", type=int, choices=range(5, 21), default=10)
    parser.add_argument("--once", action="store_true", help="Send one snapshot of each active player and exit")
    try:
        return asyncio.run(run(parser.parse_args()))
    except KeyboardInterrupt:
        return 130
    except (RuntimeError, ValueError, OSError, DBusErrorResponse, EOFError) as error:
        print(f"MPRIS collector failed ({type(error).__name__}).", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
