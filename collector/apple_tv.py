"""Read Apple TV playback and publish telemetry to Scroblrr."""

import argparse
import asyncio
import base64
import getpass
import hashlib
import ipaddress
import json
import math
import os
import plistlib
import re
import sys
import time
from collections import deque
from contextlib import aclosing, suppress
from pathlib import Path
from urllib.error import HTTPError

import pyatv
from pyatv.const import DeviceState, PairingRequirement, Protocol
from pyatv.exceptions import BlockedStateError, NotSupportedError
from pyatv.interface import PushListener
from pyatv.storage.file_storage import FileStorage

from telemetry import (add_local_collector_arguments, collector_endpoint, log_error, log_event, post_telemetry,
                       send_snapshot, with_manufacturer)


class PairingUnavailableError(RuntimeError):
    """The advertised pairing policy requires a local device setting."""


COCOA_EPOCH = 978307200
PAIRING_ERRORS = (pyatv.exceptions.PairingError, pyatv.exceptions.AuthenticationError,
                  pyatv.exceptions.NoCredentialsError, pyatv.exceptions.InvalidCredentialsError)


async def scan(options, storage, loop, identifier=None, fallback_host=None):
    configs = await pyatv.scan(loop, hosts=[options.host] if options.host else None, identifier=identifier,
                               timeout=5, storage=storage)
    selected = configs if identifier else [item for item in configs if item.name == options.name]
    if not selected and not options.host and fallback_host:
        configs = await pyatv.scan(loop, hosts=[fallback_host], identifier=identifier, timeout=5, storage=storage)
        selected = configs if identifier else [item for item in configs if item.name == options.name]
    if len(selected) != 1:
        raise RuntimeError("The configured Apple TV name did not identify a single device")
    return selected[0]


async def pair(options, storage, loop):
    config = await scan(options, storage, loop)
    protocol = {"airplay": Protocol.AirPlay, "companion": Protocol.Companion}[options.pair]
    service = config.get_service(protocol)
    if service is None or not service.enabled or service.pairing is PairingRequirement.Disabled:
        raise PairingUnavailableError
    handler = await pyatv.pair(config, protocol, loop, storage=storage)
    try:
        await handler.begin()
        if not handler.device_provides_pin:
            raise RuntimeError("This pairing mode requires a PIN from the Apple TV")
        pin = await asyncio.to_thread(getpass.getpass, "Code affiché sur l’Apple TV : ")
        if not re.fullmatch(r"[0-9]{4}", pin):
            raise RuntimeError("Enter the four-digit code shown on the Apple TV")
        handler.pin(int(pin))
        await handler.finish()
        if not handler.has_paired:
            raise RuntimeError("The Apple TV declined pairing")
        await storage.save()
        options.storage.chmod(0o600)
        print("Appairage enregistré.", flush=True)
    finally:
        await handler.close()


def playback_payload(playing, app):
    state = playing.device_state.name.lower()
    if state in {"loading", "seeking"}:
        state = "buffering"
    app_id = getattr(app, "identifier", None)
    app_key = (app_id or "").lower()
    media_type = {"TV": "tvshow", "Video": "video", "Music": "music"}.get(playing.media_type.name, "")
    title, series = playing.title, playing.series_name
    season, episode = playing.season_number, playing.episode_number
    if app_id and media_type != "music" and (series or title):
        # Some Apple TV apps place an explicitly numbered episode label in the artist field.
        label = playing.artist or ""
        if app_key == "com.disney.disneyplus":
            label = re.sub(r"^\s*(\d{1,4})\s*:\s*(?=e\s*\d)", r"S\1:", label, flags=re.IGNORECASE)
        marker = re.fullmatch(
            r"\s*(?:saison|season|s\.?)\s*(\d{1,4})\s*[,.:·–—-]?\s*(?:épisode|episode|ép|ep|e)\.?\s*(\d{1,6})"
            r"(?:(?:\s*[:·–—-]\s*|\s+)([^\r\n]+?))?\s*",
            label, re.IGNORECASE,
        )
        if marker:
            parsed_season, parsed_episode = map(int, marker.group(1, 2))
            if season in (None, parsed_season) and episode in (None, parsed_episode):
                series = series or title
                if not title or title == series:
                    title = marker.group(3) or series
                season, episode = parsed_season, parsed_episode
                media_type = "tvshow"
    attributes = {
        "app_id": app_id, "app_name": getattr(app, "name", None),
        "media_content_type": media_type, "media_content_id": playing.content_identifier,
        "media_title": title, "media_series_title": series, "media_season": season, "media_episode": episode,
        "media_duration": playing.total_time, "media_position": playing.position,
    }
    if app_key == "com.canalplusdistrib.mycanal.prod" and media_type in ("video", "tvshow"):
        subtitle = (playing.artist or "").strip()
        if subtitle and subtitle != title and subtitle != series:
            attributes["media_subtitle"] = subtitle[:200]
    return {"state": state, "attributes": attributes}


def artwork_key(payload):
    attributes = payload.get("attributes", {})
    if payload["state"] not in {"playing", "paused", "buffering"} or not (
            attributes.get("media_title") or attributes.get("media_series_title")):
        return None
    fields = ("app_id", "app_name", "media_content_id", "media_title", "media_series_title",
              "media_season", "media_episode")
    identity = json.dumps([attributes.get(field) for field in fields]).encode()
    return hashlib.sha256(identity).hexdigest()


def current_mrp_item(controller, playing):
    get_metadata = getattr(controller.metadata, "get", None)
    mrp = get_metadata(Protocol.MRP) if get_metadata else None
    manager = getattr(mrp, "psm", None)
    state = manager.playing if manager is not None else None
    if state is not None and state.item_identifier and state.item_identifier == playing.hash:
        return state
    return None


def apple_episode_details(data):
    if not isinstance(data, bytes) or not 0 < len(data) <= 64 * 1024:
        return None
    try:
        archive = plistlib.loads(data, fmt=plistlib.FMT_BINARY)
        if not isinstance(archive, dict) or archive.get("$archiver") != "NSKeyedArchiver":
            return None
        objects = archive["$objects"]

        def find(node, key):
            entry = objects[node.data] if isinstance(node, plistlib.UID) else None
            if not isinstance(entry, dict):
                return None
            for name, value in zip(entry.get("NS.keys", ()), entry.get("NS.objects", ())):
                if isinstance(name, plistlib.UID) and objects[name.data] == key and isinstance(value, plistlib.UID):
                    return value
            return None

        root = find(archive["$top"]["root"], "TVRAdditionalMetadata")
        title, season, episode = (
            objects[node.data] if (node := find(root, key)) is not None else None
            for key in ("mdta/com.apple.hls.episode-title", "avkt/com.apple.avkit.seasonNumber",
                        "avkt/com.apple.avkit.episodeNumber")
        )
    except (plistlib.InvalidFileException, KeyError, IndexError, TypeError, ValueError, OverflowError, RecursionError):
        return None
    if isinstance(season, str) and re.fullmatch(r"[0-9]{1,4}", season):
        season = int(season)
    if isinstance(episode, str) and re.fullmatch(r"[0-9]{1,6}", episode):
        episode = int(episode)
    if (isinstance(title, str) and 0 < len(title.strip()) <= 200 and type(season) is int and 0 <= season <= 1000
            and type(episode) is int and 1 <= episode <= 100000):
        return title.strip(), season, episode
    return None


def precise_display_position(controller, playing, now):
    # pyatv's public Playing.position rounds down to integers.
    state = current_mrp_item(controller, playing)
    if state is None or playing.position is None:
        return None
    position = state.metadata_field("elapsedTime")
    if position is None or not math.isfinite(position):
        return None
    if playing.device_state is DeviceState.Playing:
        timestamp = state.metadata_field("elapsedTimeTimestamp")
        if not timestamp or not math.isfinite(timestamp) or state.metadata_field("playbackRate") != 1:
            return None
        elapsed = now - (COCOA_EPOCH + timestamp)
        if elapsed < 0:
            return None
        position += elapsed
    return position if position >= 0 and abs(position - playing.position) < 1.25 else None


def snapshot(controller, playing):
    app = None
    with suppress(NotSupportedError):
        app = controller.metadata.app
    payload = playback_payload(playing, app)
    attributes = payload["attributes"]
    if ((attributes.get("app_id") or "").lower() in {
            "com.apple.tvwatchlist", "com.amazon.aiv.aivapp", "com.amazon.amazonvideo.livingroom",
    }
            and attributes["media_content_type"] != "music" and attributes["media_title"]):
        state = current_mrp_item(controller, playing)
        details = apple_episode_details(state.metadata_field("nowPlayingInfoData")) if state is not None else None
        if details:
            title, season, episode = details
            series = attributes["media_series_title"] or attributes["media_title"]
            if (attributes["media_season"] in (None, season) and attributes["media_episode"] in (None, episode)
                    and series != title and attributes["media_title"] in (series, title)):
                attributes.update(media_title=title, media_series_title=series, media_season=season,
                                  media_episode=episode, media_content_type="tvshow")
    if playing.device_state in {DeviceState.Playing, DeviceState.Paused}:
        now = time.time()
        position = precise_display_position(controller, playing, now)
        if position is not None:
            payload["attributes"]["media_display_position"] = position
            payload["attributes"]["media_display_position_sampled_at"] = round(now * 1000)
    return payload


def load_display_offsets(path):
    try:
        offsets = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(offsets, dict) or any(
        not app_id or type(seconds) not in {int, float} or not -60 <= seconds <= 60
        for app_id, seconds in offsets.items()
    ):
        raise ValueError("Apple TV display offsets must map app identifiers to seconds from -60 to 60")
    return {app_id.lower(): seconds for app_id, seconds in offsets.items()}


def load_fallback_host(path):
    try:
        return str(ipaddress.IPv4Address(path.read_text(encoding="utf-8").strip()))
    except FileNotFoundError:
        return None


def apply_display_offset(payload, offsets):
    attributes = payload.get("attributes", {})
    app_id = attributes.get("app_id") or ""
    if offset := offsets.get(app_id.lower()):
        attributes["media_display_position_offset"] = offset


async def read_artwork(controller, key):
    if artwork_key(snapshot(controller, await controller.metadata.playing())) != key:
        return None
    artwork = await controller.metadata.artwork(width=320)
    if (artwork is None or artwork.mimetype not in {"image/jpeg", "image/png"} or
            not 0 < len(artwork.bytes) <= 96 * 1024):
        return None
    if artwork_key(snapshot(controller, await controller.metadata.playing())) == key:
        return artwork
    return None


async def publish_artwork(controller, endpoint, token, device, key):
    try:
        artwork = await asyncio.wait_for(read_artwork(controller, key), 5)
        if artwork:
            await asyncio.to_thread(post_telemetry, endpoint, token, {
                "device": device, "key": key, "type": artwork.mimetype,
                "data": base64.b64encode(artwork.bytes).decode("ascii"),
            })
    except Exception as error:
        # Optional artwork must never interrupt playback telemetry.
        if not isinstance(error, NotSupportedError):
            log_error("debug", "collector.artwork_failed", error, device=device, source="apple_tv")


class PlaybackListener(PushListener):
    def __init__(self, controller):
        self.controller = controller
        self.queue = asyncio.Queue(maxsize=16)
        self.revision = 0

    def enqueue(self, payload):
        if self.queue.full():
            while not self.queue.empty():
                self.queue.get_nowait()
            self.queue.put_nowait({"state": "unavailable"})
        self.queue.put_nowait(payload)

    def playstatus_update(self, updater, playstatus):
        self.revision += 1
        self.enqueue(snapshot(self.controller, playstatus))

    def playstatus_error(self, updater, exception):
        # Periodic polling also detects connection errors and triggers reconnection.
        pass


def poll_interval(payload, interval):
    """Request a final position more often only while a video approaches its credits."""
    attributes = payload.get("attributes", {})
    duration = attributes.get("media_duration")
    position = attributes.get("media_position")
    if (payload.get("state") == "playing" and attributes.get("media_content_type") in {"video", "movie", "tvshow"}
            and type(duration) in (float, int) and type(position) in (float, int)
            and 60 <= duration <= 28800 and 0 <= duration - position <= min(300, duration * 0.2)):
        return min(interval, 5)
    return interval


async def playback_snapshots(controller, interval, once):
    if once:
        yield snapshot(controller, await asyncio.wait_for(controller.metadata.playing(), 8))
        return

    listener = PlaybackListener(controller)
    updater = None
    loop = asyncio.get_running_loop()
    next_poll = loop.time()
    try:
        with suppress(NotSupportedError):
            updater = controller.push_updater
            updater.listener = listener
            updater.start()
        while True:
            if loop.time() >= next_poll:
                revision = listener.revision
                playing = await asyncio.wait_for(controller.metadata.playing(), 8)
                if listener.revision == revision:
                    listener.enqueue(snapshot(controller, playing))
                next_poll = loop.time() + interval
            remaining = next_poll - loop.time()
            if remaining > 0:
                try:
                    payload = await asyncio.wait_for(listener.queue.get(), remaining)
                except asyncio.TimeoutError:
                    continue
                # Push updates already include position. Poll only after a quiet interval.
                next_poll = loop.time() + poll_interval(payload, interval)
                yield payload
    finally:
        if updater is not None:
            with suppress(NotSupportedError, BlockedStateError):
                updater.stop()
            updater.listener = None


class SnapshotDelivery:
    """Keep collecting in order while the server is temporarily unreachable."""

    def __init__(self, device):
        self.device = device
        self.entries = deque()
        self.ready = asyncio.Event()
        self.last_observed_at = 0

    def append(self, payload):
        now = max(time.time_ns() // 1_000_000, self.last_observed_at + 1)
        if len(self.entries) >= 128:
            self.entries.clear()
            self.entries.append((now, {"state": "unavailable"}))
            log_event("warn", "collector.snapshot_backlog_full", device=self.device)
            now += 1
        self.last_observed_at = now
        self.entries.append((now, payload))
        self.ready.set()

    async def send(self, transmit):
        error_type = None
        while True:
            await self.ready.wait()
            entry = self.entries[0]
            observed_at, payload = entry
            if time.time_ns() // 1_000_000 - observed_at <= 120_000:
                try:
                    await transmit(payload, observed_at)
                    if error_type is not None:
                        log_event("info", "collector.delivery_resumed", device=self.device)
                    error_type = None
                except (OSError, RuntimeError, ValueError, BlockedStateError) as error:
                    if type(error) != error_type:
                        log_error("warn", "collector.delivery_delayed", error, device=self.device)
                    error_type = type(error)
                    if isinstance(error, HTTPError):
                        error.close()
                    if not isinstance(error, HTTPError) or error.code != 400:
                        await asyncio.sleep(2)
                        continue
            if self.entries and self.entries[0] is entry:
                self.entries.popleft()
            if not self.entries:
                self.ready.clear()


async def monitor(options, storage, loop, first_config=None):
    if not options.storage.is_file():
        raise RuntimeError("Pair the Apple TV before starting the collector")
    display_offsets = load_display_offsets(options.storage.with_suffix(".display-offsets.json"))
    fallback_host = load_fallback_host(options.storage.with_suffix(".host"))
    endpoint, token = collector_endpoint(options.server, options.token_file, options.docker_context, options.collector_owner)
    identifier = first_config.identifier if first_config else None
    reported = False
    last_error = None
    delivery = SnapshotDelivery(options.device)
    while True:
        controller = None
        delivery_task = None
        artwork_task = None
        previous_key = None
        retry_artwork_at = 0
        try:
            config = first_config or await scan(options, storage, loop, identifier, fallback_host)
            first_config = None
            paired_only = getattr(options, "paired_only", False)
            if paired_only:
                for service in config.services:
                    if not service.credentials:
                        service.enabled = False
                if not any(service.enabled for service in config.services):
                    return False
            controller = await asyncio.wait_for(pyatv.connect(config, loop, storage=storage), 12)
            log_event("debug", "collector.connected", device=options.device, source="apple_tv")

            async def transmit(payload, observed_at=None):
                nonlocal artwork_task, previous_key, retry_artwork_at, reported, last_error
                key = artwork_key(payload)
                if key != previous_key:
                    if artwork_task is not None:
                        artwork_task.cancel()
                    previous_key = key
                    retry_artwork_at = 0
                needed = await asyncio.to_thread(
                    send_snapshot, endpoint + "players", token, options.device,
                    with_manufacturer(payload, "Apple"), key, config.name, observed_at
                )
                if not reported or last_error is not None:
                    log_event("info", "collector.reporting", device=options.device, source="apple_tv")
                    reported = True
                last_error = None
                if needed and key and loop.time() >= retry_artwork_at and (
                        observed_at is None or delivery.last_observed_at == observed_at):
                    retry_artwork_at = loop.time() + 60
                    artwork_task = asyncio.create_task(
                        publish_artwork(controller, endpoint + "artwork", token, options.device, key)
                    )
                    if options.once:
                        await artwork_task

            if not options.once:
                delivery_task = asyncio.create_task(delivery.send(transmit))
            async with aclosing(playback_snapshots(controller, options.interval, options.once)) as snapshots:
                async for payload in snapshots:
                    if delivery_task is not None and delivery_task.done():
                        # Surface background failures instead of collecting into an abandoned queue.
                        error = delivery_task.exception()
                        raise RuntimeError("Snapshot delivery stopped") from error
                    apply_display_offset(payload, display_offsets)
                    if options.once:
                        await transmit(payload)
                    else:
                        delivery.append(payload)
            return
        except (OSError, RuntimeError, BlockedStateError, pyatv.exceptions.ProtocolError, *PAIRING_ERRORS,
                pyatv.exceptions.ConnectionFailedError, pyatv.exceptions.ConnectionLostError,
                pyatv.exceptions.InvalidStateError, pyatv.exceptions.OperationTimeoutError) as error:
            if options.once:
                raise
            if getattr(options, "paired_only", False) and isinstance(error, PAIRING_ERRORS):
                return False
            reason = type(error).__name__
            if reason != last_error:
                log_error("warn", "collector.reconnecting", error, device=options.device, source="apple_tv")
            last_error = reason
        finally:
            if delivery_task is not None:
                delivery_task.cancel()
                await asyncio.gather(delivery_task, return_exceptions=True)
            if artwork_task is not None:
                artwork_task.cancel()
                await asyncio.gather(artwork_task, return_exceptions=True)
            if controller is not None:
                with suppress(BlockedStateError):
                    await asyncio.gather(*controller.close(), return_exceptions=True)
        await asyncio.sleep(options.interval)


async def run(options):
    os.umask(0o077)
    options.storage.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    loop = asyncio.get_running_loop()
    storage = FileStorage(str(options.storage), loop)
    await storage.load()
    if options.pair:
        await pair(options, storage, loop)
    else:
        await monitor(options, storage, loop)


def main():
    settings = Path.home() / ".config" / "streamrr"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--name", required=True, help="Exact Apple TV discovery name")
    parser.add_argument("--device", default="apple-tv-4k", help="Stable device label in Scroblrr")
    parser.add_argument("--host", help="Optional Apple TV IP for unicast discovery")
    parser.add_argument("--storage", type=Path, default=settings / "appletv.json")
    parser.add_argument("--token-file", type=Path, default=settings / "collector.token")
    parser.add_argument("--server", default="http://127.0.0.1:8787")
    add_local_collector_arguments(parser)
    parser.add_argument("--interval", type=int, choices=range(5, 21), default=10)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--pair", choices=("airplay", "companion"))
    mode.add_argument("--once", action="store_true")
    options = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", options.device):
        parser.error("Device labels must contain 1 to 48 lowercase letters, digits, hyphens or underscores")
    try:
        asyncio.run(run(options))
    except KeyboardInterrupt:
        return 130
    except PairingUnavailableError:
        print("L’Apple TV annonce l’appairage désactivé. Vérifie les réglages AirPlay sur le boîtier.", file=sys.stderr)
        return 1
    except Exception as error:
        chain = []
        current = error
        while current and len(chain) < 4:
            status = getattr(current, "status_code", None)
            chain.append(f"{type(current).__name__} {status}" if isinstance(status, int) else type(current).__name__)
            current = current.__cause__
        log_event("error", "collector.failed", source="apple_tv", causes=chain)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
