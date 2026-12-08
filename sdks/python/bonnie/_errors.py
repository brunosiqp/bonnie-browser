"""Errors raised by the client."""

from __future__ import annotations

import email.utils
import re
import time
from typing import Any, Dict, Optional, Union


class BonnieError(Exception):
    """Base class of every error raised by the client.

    ``status`` is the HTTP status (0 when no response was received) and
    ``code`` the value of ``error.code`` in the response body, falling back
    to the status.
    """

    def __init__(
        self,
        message: str,
        *,
        status: int = 0,
        code: Union[int, str, None] = None,
        body: Any = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code: Union[int, str] = status if code is None else code
        self.body = body
        self.headers: Dict[str, str] = headers or {}


class BadRequestError(BonnieError):
    """400 or 422: the request was rejected as invalid."""


class AuthenticationError(BonnieError):
    """401: the API key is missing or invalid."""


class PermissionDeniedError(BonnieError):
    """403: the API key lacks the scope for this call."""


class NotFoundError(BonnieError):
    """404: the resource, or the route itself, does not exist."""


class ConflictError(BonnieError):
    """409: the resource is in a state that does not allow the call."""


class ServerError(BonnieError):
    """5xx: the platform failed to handle the request."""


class RateLimitError(BonnieError):
    """429 with ``Retry-After``: too many requests in the current window.

    Waiting ``retry_after`` seconds and trying again is expected to work.
    """

    def __init__(self, message: str, retry_after: float, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.retry_after = retry_after


class ConcurrencyLimitError(BonnieError):
    """429 without ``Retry-After``: too many things are running at once.

    Retrying does not help until something ends (for example a session).
    """


class APIConnectionError(BonnieError):
    """The request never produced a response."""


class APITimeoutError(APIConnectionError):
    """The request did not finish within the configured timeout."""


def parse_retry_after(value: Optional[str], now: Optional[float] = None) -> Optional[float]:
    """Seconds from a ``Retry-After`` header (delta seconds or HTTP date)."""
    if value is None:
        return None
    text = value.strip()
    if not text:
        return None
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return float(text)
    try:
        when = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if when is None:
        return None
    current = time.time() if now is None else now
    return max(0.0, when.timestamp() - current)


def _describe(body: Any, status: int) -> "tuple[str, Union[int, str]]":
    fallback = "Request failed with status %d." % status
    if isinstance(body, dict):
        error = body.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            code = error.get("code")
            return (
                message if isinstance(message, str) and message else fallback,
                code if isinstance(code, (int, str)) and not isinstance(code, bool) else status,
            )
        if isinstance(error, str) and error:
            return error, status
        message = body.get("message")
        if isinstance(message, str) and message:
            return message, status
    if isinstance(body, str) and body.strip():
        return body.strip()[:500], status
    return fallback, status


def error_from_response(status: int, body: Any, headers: Dict[str, str]) -> BonnieError:
    """Maps an error response to the matching error class."""
    message, code = _describe(body, status)
    kwargs: Dict[str, Any] = {"status": status, "code": code, "body": body, "headers": headers}
    if status == 429:
        retry_after = parse_retry_after(headers.get("retry-after"))
        if retry_after is not None:
            return RateLimitError(message, retry_after, **kwargs)
        return ConcurrencyLimitError(message, **kwargs)
    if status in (400, 422):
        return BadRequestError(message, **kwargs)
    if status == 401:
        return AuthenticationError(message, **kwargs)
    if status == 403:
        return PermissionDeniedError(message, **kwargs)
    if status == 404:
        return NotFoundError(message, **kwargs)
    if status == 409:
        return ConflictError(message, **kwargs)
    if status >= 500:
        return ServerError(message, **kwargs)
    return BonnieError(message, **kwargs)
