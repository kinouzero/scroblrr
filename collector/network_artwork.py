"""Download bounded images for network playback cards."""

import ipaddress
import socket

from aiohttp import ClientError
from yarl import URL

from telemetry import ARTWORK_LIMIT


IMAGE_SIGNATURES = {"image/jpeg": b"\xff\xd8\xff", "image/png": b"\x89PNG\r\n\x1a\n"}


def public_image_url(value):
    if not isinstance(value, str) or not value or len(value) > 2048:
        return None
    try:
        url = URL(value)
        if (url.scheme == "https" and url.host and url.port == 443 and not url.fragment and
                url.raw_user is None and url.raw_password is None):
            return url
    except ValueError:
        return None


def public_image_socket(info):
    family, kind, protocol, _, address = info
    ip = ipaddress.ip_address(address[0])
    # Validate the address actually selected for the HTTPS connection, including DNS and IP literals.
    if (family != socket.AF_INET or address[1] != 443 or not ip.is_global or
            ip.is_multicast or ip.is_reserved):
        raise OSError("Artwork endpoint is outside the public IPv4 network")
    return socket.socket(family, kind, protocol)


async def read_network_image(session, url):
    try:
        async with session.get(url, headers={"Accept": "image/jpeg, image/png", "Accept-Encoding": "identity"},
                               allow_redirects=False, auto_decompress=False) as response:
            signature = IMAGE_SIGNATURES.get(response.content_type)
            if response.status != 200 or signature is None:
                return None
            contents = bytearray()
            async for chunk in response.content.iter_chunked(16384):
                contents.extend(chunk)
                if len(contents) > ARTWORK_LIMIT:
                    return None
            if contents.startswith(signature):
                return response.content_type, bytes(contents)
    except (ClientError, TimeoutError):
        return None
