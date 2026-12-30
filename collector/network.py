"""Discover local network players and report their read-only playback status."""

import argparse
import asyncio
import hashlib
import json
import math
import os
import socket
import sys
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pyatv
import pychromecast
from aiohttp import ClientSession, ClientTimeout, DummyCookieJar, TCPConnector
from pyatv.const import DeviceModel, PairingRequirement, Protocol
from pyatv.storage.file_storage import FileStorage
from pychromecast.const import CAST_TYPE_AUDIO, CAST_TYPE_GROUP
from pychromecast.controllers.media import (
    METADATA_TYPE_MOVIE, METADATA_TYPE_MUSICTRACK, METADATA_TYPE_PHOTO, METADATA_TYPE_TVSHOW,
)
from pychromecast.discovery import CastBrowser, SimpleCastListener
from pychromecast.error import PyChromecastError
from pychromecast.response_handler import WaitResponse
from zeroconf import Zeroconf

from apple_tv import load_fallback_host, monitor
from dlna import discover_dlna
from network_artwork import public_image_socket, public_image_url, read_network_image
from telemetry import (ACTIVE_STATES, DockerCollectorAuthorization, PlaybackArtwork,
                       add_local_collector_arguments, collector_endpoint, log_error, log_event, post_telemetry, send_snapshot,
                       with_manufacturer)


APPLE_TV_MODELS = {
    DeviceModel.Gen2, DeviceModel.Gen3, DeviceModel.Gen4, DeviceModel.Gen4K,
    DeviceModel.AppleTV4KGen2, DeviceModel.AppleTV4KGen3, DeviceModel.AppleTVGen1,
}
CAST_STATES = {"PLAYING": "playing", "PAUSED": "paused", "BUFFERING": "buffering",
               "LOADING": "buffering", "IDLE": "idle"}
CAST_TYPES = {METADATA_TYPE_MOVIE: "movie", METADATA_TYPE_TVSHOW: "tvshow",
              METADATA_TYPE_MUSICTRACK: "music", METADATA_TYPE_PHOTO: "image"}


def small_text(value):
    return value[:200] if isinstance(value, str) else None


def number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def cast_payload(receiver, media):
    state = CAST_STATES.get(media.player_state, "idle")
    if state == "idle" and media.idle_reason == "FINISHED":
        state = "ended"
    content_type = small_text(media.content_type) or ""
    media_type = CAST_TYPES.get(media.metadata_type)
    if not media_type:
        media_type = "video" if content_type.startswith("video/") else "music" if content_type.startswith("audio/") else ""
    content_id = media.content_id
    identity = hashlib.sha256(content_id.encode()).hexdigest() if isinstance(content_id, str) and content_id else None
    return {"state": state, "attributes": {
        "app_id": small_text(receiver.app_id), "app_name": small_text(receiver.display_name),
        "media_content_type": media_type, "media_content_id": identity,
        "media_title": small_text(media.title), "media_series_title": small_text(media.series_title),
        "media_season": number(media.season), "media_episode": number(media.episode),
        "media_duration": number(media.duration), "media_position": number(media.current_time),
    }}


def cast_artwork(receiver, playback, status):
    if playback["state"] not in ACTIVE_STATES or not isinstance(status, dict):
        return None
    extended = status.get("extendedStatus")
    media = status.get("media") or (extended.get("media") if isinstance(extended, dict) else None)
    metadata = media.get("metadata") if isinstance(media, dict) else None
    if not isinstance(metadata, dict):
        return None
    images = metadata.get("images")
    candidates = [image.get("url") for image in images[:8] if isinstance(image, dict)] if isinstance(images, list) else []
    candidates.append(metadata.get("posterUrl"))
    url = next((url for candidate in candidates if (url := public_image_url(candidate)) is not None), None)
    if url is not None:
        attributes = playback["attributes"]
        identity = [str(url), receiver.session_id, status.get("mediaSessionId"),
                    *(attributes.get(field) for field in ("media_content_id", "media_title", "media_series_title",
                                                           "media_season", "media_episode"))]
        return hashlib.sha256(json.dumps(identity).encode()).hexdigest(), url


def read_cast(cast):
    if not cast.socket_client.is_connected:
        return {"state": "unavailable"}, None
    if cast.cast_type in {CAST_TYPE_AUDIO, CAST_TYPE_GROUP}:
        return {"state": "audio-output"}, None
    receiver = cast.status
    media = cast.media_controller
    if cast.is_idle or media.namespace not in receiver.namespaces:
        return {"state": "idle"}, None
    response = WaitResponse(4, "media status")
    cast.socket_client.send_app_message(media.namespace, {"type": "GET_STATUS"}, callback_function=response.callback)
    response.wait_response()
    if not cast.status or cast.status.session_id != receiver.session_id:
        return {"state": "unavailable"}, None
    if not response.response or response.response.get("type") != "MEDIA_STATUS":
        return {"state": "unavailable"}, None
    statuses = response.response.get("status")
    if not isinstance(statuses, list) or not statuses:
        return {"state": "idle"}, None
    playback = cast_payload(receiver, media.status)
    return playback, cast_artwork(receiver, playback, statuses[0])


async def watch_cast(info, zeroconf, endpoint, token, images):
    device = f"cast-{info.uuid.hex}"
    label = info.friendly_name or "Google Cast"
    cast = pychromecast.get_chromecast_from_cast_info(info, zeroconf, tries=2, retry_wait=2, timeout=4)
    cast.media_controller.supporting_app_id = None
    artwork = PlaybackArtwork(endpoint + "artwork", token, lambda url: read_network_image(images, url))
    try:
        await asyncio.to_thread(cast.wait, 6)
        reported = False
        while True:
            playback, image = await asyncio.to_thread(read_cast, cast)
            playback = with_manufacturer(playback, info.manufacturer)
            artwork.update({device: image} if image else {})
            await artwork.transmit(endpoint + "players", token, device, label, playback)
            if playback["state"] == "unavailable":
                return
            if not reported:
                log_event("info", "collector.reporting", device=device, source="cast")
                reported = True
            await asyncio.sleep(10)
    except (OSError, RuntimeError, PyChromecastError) as error:
        # A receiver or the service may be offline. Other receivers continue independently.
        log_error("debug", "collector.reconnecting", error, device=device, source="cast")
        await asyncio.sleep(5)
    finally:
        await artwork.close()
        await asyncio.to_thread(cast.disconnect, 5)


async def stop_tasks(tasks):
    for task in tasks.values():
        task.cancel()
    await asyncio.gather(*tasks.values(), return_exceptions=True)


async def discover_cast(endpoint, token):
    async with ClientSession(connector=TCPConnector(family=socket.AF_INET, limit=8, socket_factory=public_image_socket),
                             timeout=ClientTimeout(total=4), cookie_jar=DummyCookieJar(), trust_env=False) as images:
        await watch_cast_receivers(endpoint, token, images)


async def watch_cast_receivers(endpoint, token, images):
    discovery = Zeroconf()
    try:
        browser = CastBrowser(SimpleCastListener(), discovery)
        browser.start_discovery()
    except Exception:
        await asyncio.to_thread(discovery.close)
        raise
    tasks = {}
    try:
        while True:
            receivers = browser.devices.copy()
            for uuid, task in list(tasks.items()):
                if task.done():
                    tasks.pop(uuid)
                    if not task.cancelled() and task.exception() is not None:
                        log_error("warn", "collector.stopped", task.exception(), source="cast")
            for uuid, info in receivers.items():
                if uuid not in tasks and len(tasks) < 8:
                    tasks[uuid] = asyncio.create_task(watch_cast(info, browser.zc, endpoint, token, images))
            await asyncio.sleep(5)
    finally:
        await stop_tasks(tasks)
        await asyncio.to_thread(browser.stop_discovery)


def apple_devices(configs, excluded):
    for config in configs:
        if not config.identifier or config.name in excluded or config.device_info.model not in APPLE_TV_MODELS:
            continue
        primary = config.get_service(Protocol.AirPlay)
        identifier = primary.identifier if primary and primary.identifier else config.identifier
        device = "atv-" + hashlib.sha256(identifier.encode()).hexdigest()[:32]
        yield device, config, any(service.enabled and service.credentials for service in config.services)


def supports_pairing(config):
    service = config.get_service(Protocol.AirPlay)
    return bool(service and service.enabled and service.pairing in {PairingRequirement.Optional, PairingRequirement.Mandatory})


async def pair_discovered(config, storage_path, pin, waiting):
    if not supports_pairing(config):
        raise RuntimeError("AirPlay pairing is unavailable")
    loop = asyncio.get_running_loop()
    storage = FileStorage(str(storage_path), loop)
    await storage.load()
    handler = await asyncio.wait_for(pyatv.pair(config, Protocol.AirPlay, loop, storage=storage), 12)
    try:
        if not handler.device_provides_pin:
            raise RuntimeError("The device does not display a pairing code")
        await asyncio.wait_for(handler.begin(), 12)
        waiting()
        handler.pin(int(await asyncio.wait_for(pin, 120)))
        await asyncio.wait_for(handler.finish(), 15)
        if not handler.has_paired:
            raise RuntimeError("Apple TV declined the pairing attempt")
        await storage.save()
        storage_path.chmod(0o600)
    finally:
        await handler.close()


async def watch_pairing(options, endpoint, token, candidates, blocked):
    agent = str(uuid4())
    active = job = pin = result = None
    ready = False

    async def perform(attempt, device):
        nonlocal result

        def report(status):
            nonlocal result
            result = {"id": attempt, "status": status}

        try:
            await pair_discovered(candidates[device], options.storage, pin, lambda: report("waiting"))
            candidates.pop(device, None)
            blocked.discard(device)
            report("paired")
        except Exception as error:
            log_error("warn", "collector.pairing_failed", error, device=device, source="apple_tv")
            report("failed")

    try:
        while True:
            reported = result
            try:
                commands = await asyncio.to_thread(post_telemetry, endpoint, token,
                    {"agent": agent, "devices": list(candidates), "result": reported})
            except (OSError, RuntimeError):
                await asyncio.sleep(2)
                continue
            if not ready:
                log_event("info", "collector.pairing_registered", source="apple_tv")
                ready = True
            if result is reported:
                result = None
            attempt = commands.get("active")
            if active and active != attempt:
                job.cancel()
                await asyncio.gather(job, return_exceptions=True)
                active = job = pin = result = None
            if attempt and commands.get("start") and job is None:
                active = attempt
                pin = asyncio.get_running_loop().create_future()
                job = asyncio.create_task(perform(attempt, commands["start"]))
            if pin and not pin.done() and active == attempt and commands.get("pin") is not None:
                pin.set_result(commands["pin"])
            await asyncio.sleep(2 if active else 8)
    finally:
        if job is not None:
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)


async def discover_apple(options, endpoint, token, candidates, blocked):
    loop = asyncio.get_running_loop()
    options.storage.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fallback = load_fallback_host(options.storage.with_suffix(".host"))
    tasks = {}
    try:
        async def mark_unpaired(device, name):
            with suppress(OSError, RuntimeError):
                await asyncio.to_thread(send_snapshot, endpoint, token, device, {"state": "pairing-required"}, label=name)

        last_seen = {}
        while True:
            storage = FileStorage(str(options.storage), loop)
            await storage.load()
            configs = await pyatv.scan(loop, storage=storage)
            if fallback and not any(str(config.address) == fallback for config in configs):
                configs.extend(await pyatv.scan(loop, hosts=[fallback], storage=storage))
            devices = {device: (config, paired) for device, config, paired in apple_devices(configs, options.exclude_apple)}
            now = loop.time()
            last_seen.update((device, now) for device in tasks if device in devices)
            for device, task in list(tasks.items()):
                if now - last_seen[device] > 45:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                if task.done():
                    tasks.pop(device)
                    last_seen.pop(device)
                    if not task.cancelled():
                        error = task.exception()
                        if error is not None:
                            log_error("warn", "collector.stopped", error, device=device, source="apple_tv")
                        # Only an explicit pairing failure requires user intervention.
                        elif task.result() is False:
                            blocked.add(device)
            unpaired = []
            candidates.clear()
            # Reserve the limited reader slots for existing pairings before new candidates.
            for device in sorted(devices, key=lambda key: devices[key][1], reverse=True):
                config, paired = devices[device]
                if device in tasks or len(tasks) + len(unpaired) >= 7:
                    continue
                if paired and device not in blocked:
                    reader_options = SimpleNamespace(server=options.server, token_file=options.token_file, storage=options.storage,
                        docker_context=options.docker_context, collector_owner=options.collector_owner,
                        name=config.name, host=None, device=device, interval=10, once=False, paired_only=True)
                    tasks[device] = asyncio.create_task(monitor(reader_options, storage, loop, config))
                    last_seen[device] = now
                else:
                    if supports_pairing(config):
                        candidates[device] = config
                    unpaired.append(mark_unpaired(device, config.name))
            await asyncio.gather(*unpaired)
            await asyncio.sleep(10)
    finally:
        candidates.clear()
        await stop_tasks(tasks)


async def supervise(source, worker, *args):
    """Keep outages local to the affected discovery protocol."""
    loop = asyncio.get_running_loop()
    delay = 5
    while True:
        started = loop.time()
        try:
            await worker(*args)
            return
        except Exception as error:
            if loop.time() - started >= 60:
                delay = 5
            log_error("warn", "collector.worker_failed", error, source=source, retrySeconds=delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 60)


async def run(options):
    endpoint, token = collector_endpoint(options.server, options.token_file, options.docker_context, options.collector_owner)
    candidates, blocked = {}, set()
    log_event("info", "collector.discovery_started", sources=["apple_tv", "cast", "dlna"])
    async with asyncio.TaskGroup() as services:
        services.create_task(supervise("apple_tv", discover_apple, options, endpoint + "players", token, candidates, blocked))
        if isinstance(token, (DockerCollectorAuthorization, Path)):
            services.create_task(supervise("pairing", watch_pairing, options, endpoint + "pairing", token, candidates, blocked))
        services.create_task(supervise("cast", discover_cast, endpoint, token))
        services.create_task(supervise("dlna", discover_dlna, endpoint, token))


def main():
    settings = Path.home() / ".config" / "streamrr"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exclude-apple", action="append", default=[], help="Skip a device already covered by a dedicated Apple TV collector")
    parser.add_argument("--storage", type=Path, default=settings / "appletv.json")
    parser.add_argument("--token-file", type=Path, default=settings / "collector.token")
    parser.add_argument("--server", default="http://127.0.0.1:8787")
    add_local_collector_arguments(parser)
    os.umask(0o077)
    try:
        asyncio.run(run(parser.parse_args()))
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
