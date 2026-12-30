"""Publish account-scoped collector telemetry to Scroblrr."""

import asyncio
import base64
import http.client
import json
import socket
import os
import re
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError


ACTIVE_STATES = {"playing", "paused", "buffering"}
ARTWORK_LIMIT = 96 * 1024
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{32,256}")
PROJECT = Path(__file__).resolve().parents[1]
LOCATION_TITLE = re.compile(r"^(?:[a-z][a-z0-9+.-]*://|[a-z]:[/\\]|[/\\])", re.IGNORECASE)
LOG_LEVELS = ("trace", "debug", "info", "warn", "error", "silent")
LOG_LEVEL = os.environ.get("STREAMRR_LOG_LEVEL", "info").strip().lower()


def log_event(level, event, **fields):
    threshold = LOG_LEVEL if LOG_LEVEL in LOG_LEVELS else "info"
    if LOG_LEVELS.index(level) < LOG_LEVELS.index(threshold):
        return
    entry = dict(fields, time=datetime.now(timezone.utc).isoformat(timespec="milliseconds"), level=level, event=event)
    print(json.dumps(entry), file=sys.stderr if level in {"warn", "error"} else sys.stdout, flush=True)


def log_error(level, event, error, **fields):
    status = getattr(error, "code", None)
    if isinstance(status, int) and 100 <= status <= 599:
        fields["httpStatus"] = status
    log_event(level, event, errorType=type(error).__name__, **fields)


def display_media_title(value):
    title = value.strip() if isinstance(value, str) else ""
    return title[:200] if title and not LOCATION_TITLE.match(title) else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Keep the collector credential on the configured origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class LocalSocket(http.client.HTTPConnection):
    """The embedded worker can only reach the server's private telemetry socket."""

    def __init__(self, path):
        super().__init__("localhost", timeout=8)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class DockerCollectorAuthorization:
    def __init__(self, context, owner, executable="docker"):
        self.command = [executable, "--context", context, "compose", "--project-directory", str(PROJECT),
                        "exec", "-T", "scroblrr", "node", "--input-type=module", "-e",
                        "import { readLocalCollectorKey } from './machine.js'; "
                        "process.stdout.write(await readLocalCollectorKey(process.env.DATA_DIR ?? '/data', process.argv[1]));",
                        "--", owner or ""]
        self.cached = None
        self.lock = threading.Lock()

    def token(self, rejected=None):
        with self.lock:
            if self.cached and self.cached != rejected:
                return self.cached
            try:
                result = subprocess.run(self.command, check=True, capture_output=True, text=True, timeout=8)
                key = result.stdout.strip()
            except (OSError, subprocess.SubprocessError, UnicodeError):
                raise RuntimeError("Could not authorize the collector through local Docker") from None
            if not TOKEN_PATTERN.fullmatch(key):
                raise RuntimeError("Local Docker returned an invalid collector authorization")
            self.cached = key
            return key


def add_local_collector_arguments(parser):
    parser.add_argument("--docker-context", help="Authorize automatically through this local Scroblrr Docker context")
    parser.add_argument("--collector-owner", help="Local Scroblrr username when the Docker service has multiple accounts")


def local_docker_settings(token_file):
    try:
        settings = json.loads(token_file.with_name("collector-docker.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    if not isinstance(settings, dict) or not isinstance(settings.get("context"), str) or not settings["context"]:
        raise RuntimeError("Invalid local Docker collector settings")
    owner = settings.get("owner", "")
    executable = settings.get("executable", "docker")
    if not isinstance(owner, str) or not isinstance(executable, str) or not executable:
        raise RuntimeError("Invalid local Docker collector settings")
    return settings["context"], owner, executable


def collector_endpoint(server, token_file, docker_context=None, collector_owner=None):
    if path := os.environ.get("SCROBLRR_LAN_SOCKET"):
        return "/api/collector/", Path(path)
    base = urllib.parse.urlsplit(server)
    loopback = base.hostname in {"localhost", "127.0.0.1", "::1"}
    if (not base.hostname or base.username or base.password or base.query or base.fragment or
            base.path not in {"", "/"} or base.scheme != "https" and not (base.scheme == "http" and loopback)):
        raise RuntimeError("Use an HTTPS Scroblrr origin or an HTTP loopback address")
    if docker_context:
        if not loopback:
            raise RuntimeError("Automatic Docker authorization requires a loopback Scroblrr origin")
        token = DockerCollectorAuthorization(docker_context, collector_owner)
    elif loopback and (settings := local_docker_settings(token_file)):
        token = DockerCollectorAuthorization(*settings)
    else:
        token = token_file.read_text(encoding="utf-8").strip()
        if not TOKEN_PATTERN.fullmatch(token):
            raise RuntimeError("Invalid Scroblrr collector token file")
    return server.rstrip("/") + "/api/collector/", token


def post_telemetry(endpoint, token, body):
    if isinstance(token, Path):
        connection = LocalSocket(str(token))
        try:
            connection.request("POST", endpoint, json.dumps(body), {"Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 202:
                raise HTTPError(endpoint, response.status, "Collector request rejected", response.headers, None)
            return json.load(response)
        finally:
            connection.close()
    if not isinstance(token, DockerCollectorAuthorization):
        return post_with_token(endpoint, token, body)
    key = token.token()
    try:
        return post_with_token(endpoint, key, body)
    except HTTPError as error:
        if error.code != 401:
            raise
        error.close()
        return post_with_token(endpoint, token.token(rejected=key), body)


def post_with_token(endpoint, token, body):
    request = urllib.request.Request(endpoint, data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
    })
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect).open(request, timeout=8) as response:
        if response.status != 202:
            raise RuntimeError("The Scroblrr collector endpoint did not acknowledge telemetry")
        return json.load(response)


def with_manufacturer(playback, manufacturer):
    if not isinstance(manufacturer, str) or not manufacturer.strip():
        return playback
    attributes = {**playback.get("attributes", {}), "manufacturer": manufacturer.strip()[:100]}
    return {**playback, "attributes": attributes}


def send_snapshot(endpoint, token, device, payload, key=None, label=None, observed_at=None):
    body = {"device": device, "playback": payload}
    if observed_at is not None:
        body["observedAt"] = observed_at
    if key:
        body["artworkKey"] = key
    if label:
        body["label"] = label[:200]
    try:
        response = post_telemetry(endpoint, token, body)
    except (OSError, RuntimeError) as error:
        log_error("debug", "collector.snapshot_rejected", error, device=device)
        raise
    log_event("trace", "collector.snapshot_sent", device=device, state=payload.get("state"))
    return response.get("artworkNeeded", False)


async def send_desktop_snapshot(endpoint, token, device, label, payload, key=None):
    return await asyncio.to_thread(send_snapshot, endpoint, token, device, payload, key=key, label=label)


class PlaybackArtwork:
    """Fetch optional artwork without holding up playback updates."""

    def __init__(self, endpoint, token, read_image):
        self.endpoint = endpoint
        self.token = token
        self.read_image = read_image
        self.current = {}
        self.attempts = {}
        self.pending = set()

    def update(self, current):
        self.current = current
        self.attempts = {device: record for device, record in self.attempts.items() if device in current}

    async def transmit(self, endpoint, token, device, label, payload):
        artwork = self.current.get(device)
        if artwork is None:
            return await send_desktop_snapshot(endpoint, token, device, label, payload)

        key, reference = artwork
        needed = await send_desktop_snapshot(endpoint, token, device, label, payload, key)
        now = asyncio.get_running_loop().time()
        previous_key, retry_at = self.attempts.get(device, (None, 0))
        if needed and len(self.pending) < 2 and (key != previous_key or now >= retry_at):
            self.attempts[device] = (key, now + 60)
            task = asyncio.create_task(self.upload(device, key, reference))
            self.pending.add(task)
            task.add_done_callback(self.pending.discard)
        return needed

    async def upload(self, device, key, reference):
        try:
            image = await self.read_image(reference)
            if image is None or self.current.get(device, (None,))[0] != key:
                return
            image_type, contents = image
            await asyncio.to_thread(post_telemetry, self.endpoint, self.token, {
                "device": device, "key": key, "type": image_type, "data": base64.b64encode(contents).decode("ascii"),
            })
        except (OSError, RuntimeError, ValueError, TypeError, ImportError):
            # Optional artwork can disappear or be denied without changing playback state.
            return

    async def drain(self):
        await asyncio.gather(*self.pending)

    async def close(self):
        for task in self.pending:
            task.cancel()
        await asyncio.gather(*self.pending, return_exceptions=True)


async def publish_players(endpoint, token, readings, previous, transmit=send_desktop_snapshot):
    candidates = [device for device, (_, payload) in readings.items() if payload["state"] in ACTIVE_STATES]
    selected = ([device for device in candidates if device in previous] + [device for device in candidates if device not in previous])[:8]
    updates = {device: readings[device] for device in selected}
    for device, label in previous.items():
        if device not in updates:
            updates[device] = readings.get(device, (label, {"state": "unavailable"}))

    async def publish(device, label, payload):
        try:
            await transmit(endpoint, token, device, label, payload)
            return True
        except (OSError, RuntimeError, ValueError):
            return False

    results = await asyncio.gather(*(publish(device, label, payload) for device, (label, payload) in updates.items()))
    return {device: readings[device][0] for device in selected}, all(results)
