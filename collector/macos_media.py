"""Forward playback from authorized native macOS players."""

import argparse
import asyncio
import hashlib
import json
import math
import os
import re
import socket
import sys
from pathlib import Path

from telemetry import (ACTIVE_STATES, ARTWORK_LIMIT, PlaybackArtwork, add_local_collector_arguments,
                       collector_endpoint, display_media_title, publish_players)


APPS = {"tv": "Apple TV", "music": "Musique", "quicktime": "QuickTime"}
ARTWORK_KEY = re.compile(r"[a-f0-9]{64}")


async def probe_output(path, args, timeout, limit):
    process = await asyncio.create_subprocess_exec(str(path), *args, stdout=asyncio.subprocess.PIPE,
                                                   stderr=asyncio.subprocess.DEVNULL)
    try:
        output, _ = await asyncio.wait_for(process.communicate(), timeout)
    except (TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.kill()
        await process.wait()
        raise
    if process.returncode != 0 or len(output) > limit:
        raise RuntimeError("The macOS media probe returned an invalid response")
    return output


async def read_probe(path, authorize=False):
    args = ("--authorize",) if authorize else ()
    output = await probe_output(path, args, 120 if authorize else 18, 65536)
    values = json.loads(output)
    if not isinstance(values, list):
        raise ValueError("The macOS media probe must return a list of players")
    return [value for value in values if isinstance(value, dict) and
            isinstance(value.get("app"), str) and value["app"] in APPS]


async def read_artwork(path, reference):
    app, key = reference
    data = await probe_output(path, ("--artwork", app, key), 12, ARTWORK_LIMIT)
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", data
    return None


def seconds(value):
    if type(value) in (int, float) and 0 <= value <= 8 * 3600 and math.isfinite(value):
        return value
    return None


def episode_number(value, lower, upper):
    return value if type(value) is int and lower <= value <= upper else None


def playback_payload(reading):
    state = reading.get("state")
    if not isinstance(state, str) or state not in ACTIVE_STATES:
        return {"state": "idle" if state == "idle" else "unavailable"}
    app = reading["app"]
    title = display_media_title(reading.get("title"))
    kind = reading.get("kind")
    if app == "tv" and kind in ("movie", "episode"):
        media_type = kind
    else:
        media_type = "music" if app == "music" else "other"
    attributes = {"app_name": APPS[app], "media_title": title, "media_content_type": media_type,
                  "media_duration": seconds(reading.get("duration")), "media_position": seconds(reading.get("position"))}
    if media_type == "episode":
        attributes.update(media_series_title=display_media_title(reading.get("series")),
                          media_season=episode_number(reading.get("season"), 0, 1000),
                          media_episode=episode_number(reading.get("episode"), 1, 100000))
    return {"state": state, "attributes": attributes}


def device_id(host, app):
    key = hashlib.sha256(f"{host}\0{app}".encode()).hexdigest()[:32]
    return f"macos-{key}"


def playback_readings(readings, host):
    return {device_id(host, reading["app"]): (APPS[reading["app"]], playback_payload(reading)) for reading in readings}


def playback_artwork(readings, host):
    images = {}
    for reading in readings:
        key = reading.get("artworkKey")
        app = reading["app"]
        if app in ("tv", "music") and reading.get("state") in ("playing", "paused") and (
                isinstance(key, str) and ARTWORK_KEY.fullmatch(key)):
            images[device_id(host, app)] = key, (app, key)
    return images


async def run(options):
    if options.authorize:
        statuses = await read_probe(options.probe, authorize=True)
        if not statuses:
            print("Ouvre l’une des apps prises en charge pour demander l’accès à cette app.", file=sys.stderr)
            return 1
        for reading in statuses:
            status = "autorisé" if reading.get("state") == "authorized" else "autorisation requise"
            print(f"{APPS[reading['app']]} · {status}")
        return 0 if all(value.get("state") == "authorized" for value in statuses) else 1
    endpoint, token = collector_endpoint(options.server, options.token_file, options.docker_context, options.collector_owner)
    host = f"{socket.gethostname()}:{os.getuid()}"
    previous = {}
    permission_needed = set()
    failed = False
    delivery_failed = False
    artwork = PlaybackArtwork(endpoint + "artwork", token, lambda reference: read_artwork(options.probe, reference))
    try:
        while True:
            try:
                values = await read_probe(options.probe)
                readings = playback_readings(values, host)
                artwork.update(playback_artwork(values, host))
                current_permissions = {value["app"] for value in values if value.get("state") == "permission-required"}
                for app in sorted(current_permissions - permission_needed):
                    print(f"{APPS[app]} nécessite une autorisation d’automatisation.", file=sys.stderr, flush=True)
                permission_needed = current_permissions
                failed = False
            except (OSError, RuntimeError, ValueError):
                if options.once:
                    raise
                readings = {}
                artwork.update({})
                if not failed:
                    print("Le collecteur macOS n’a pas reçu de relevé des lecteurs.", file=sys.stderr, flush=True)
                failed = True
            previous, accepted = await publish_players(endpoint + "players", token, readings, previous, artwork.transmit)
            if not accepted and not delivery_failed:
                print("Scroblrr n’a pas accepté le relevé macOS.", file=sys.stderr, flush=True)
            delivery_failed = not accepted
            if options.once:
                await artwork.drain()
                return 0 if accepted and not permission_needed else 1
            await asyncio.sleep(options.interval)
    finally:
        await artwork.close()


def main():
    directory = Path.home() / ".config" / "streamrr"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", type=Path, default=directory / "macos-media-probe")
    parser.add_argument("--server", default="http://127.0.0.1:8787")
    parser.add_argument("--token-file", type=Path, default=directory / "collector.token")
    add_local_collector_arguments(parser)
    parser.add_argument("--interval", type=int, choices=range(5, 21), default=10)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Send one snapshot of each active player and exit")
    mode.add_argument("--authorize", action="store_true", help="Request automation access for currently open supported apps")
    options = parser.parse_args()
    try:
        return asyncio.run(run(options))
    except KeyboardInterrupt:
        return 130
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Le collecteur macOS a rencontré une erreur ({type(error).__name__}).", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
