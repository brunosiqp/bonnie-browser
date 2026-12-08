"""Webhook signature helpers."""

from __future__ import annotations

import hashlib
import hmac
import re
import time
from typing import List, Optional, Tuple, Union

WEBHOOK_SIGNATURE_HEADER = "bonnie-signature"
DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300

Body = Union[str, bytes, bytearray, memoryview]


def _to_bytes(value: Body) -> bytes:
    return value.encode("utf-8") if isinstance(value, str) else bytes(value)


def _digest(secret: str, timestamp: int, body: Body) -> str:
    mac = hmac.new(secret.encode("utf-8"), digestmod=hashlib.sha256)
    mac.update(("%d." % timestamp).encode("ascii"))
    mac.update(_to_bytes(body))
    return mac.hexdigest()


def _parse(header: Optional[str]) -> Optional[Tuple[int, List[str]]]:
    if not isinstance(header, str):
        return None
    timestamp: Optional[int] = None
    signatures: List[str] = []
    for part in header.split(","):
        name, sep, value = part.partition("=")
        if not sep:
            continue
        name, value = name.strip(), value.strip()
        if name == "t" and re.fullmatch(r"[0-9]{1,15}", value):
            timestamp = int(value)
        elif name == "v1" and re.fullmatch(r"[0-9a-fA-F]{64}", value):
            signatures.append(value.lower())
    if timestamp is None or not signatures:
        return None
    return timestamp, signatures


def sign_webhook_payload(secret: str, body: Body, timestamp: Optional[int] = None) -> str:
    """Builds the ``t=<unix>,v1=<hex>`` header for a body.

    The signature is the HMAC-SHA256 of ``<t>.<body>`` keyed with the webhook
    secret. Useful for tests of a receiver.
    """
    moment = int(time.time()) if timestamp is None else int(timestamp)
    return "t=%d,v1=%s" % (moment, _digest(secret, moment, body))


def verify_webhook_signature(
    secret: str,
    body: Body,
    header: Optional[str],
    tolerance_seconds: float = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    now: Optional[float] = None,
) -> bool:
    """Checks the signature header of a webhook delivery.

    ``body`` must be the raw request body, exactly as received. Returns
    ``False`` for a malformed header, a mismatch, or a timestamp further than
    ``tolerance_seconds`` from the current time. The comparison is
    constant-time, and several ``v1`` values are accepted so deliveries stay
    valid while a secret is being rotated.
    """
    parsed = _parse(header)
    if parsed is None or not secret:
        return False
    timestamp, signatures = parsed
    expected = _digest(secret, timestamp, body)
    matched = False
    for signature in signatures:
        if hmac.compare_digest(expected, signature):
            matched = True
    if not matched:
        return False
    current = time.time() if now is None else now
    return abs(current - timestamp) <= tolerance_seconds
