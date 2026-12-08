"""HTTP layer shared by every resource: auth, encoding, errors, retries and timeouts."""

from __future__ import annotations

import json
import mimetypes
import os
import random
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Dict, Mapping, NamedTuple, Optional, Tuple, Union

from ._errors import (
    APIConnectionError,
    APITimeoutError,
    BonnieError,
    RateLimitError,
    ServerError,
    error_from_response,
)

DEFAULT_BASE_URL = "http://127.0.0.1:4780"
DEFAULT_TIMEOUT = 60.0
DEFAULT_MAX_RETRIES = 2
SDK_VERSION = "1.0.0"

_IDEMPOTENT = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})
_MAX_BACKOFF = 8.0
_MAX_RETRY_AFTER = 60.0

#: bytes, a path, an open binary file, or ``(filename, content, content_type)``.
FileInput = Union[bytes, bytearray, str, "os.PathLike[str]", Any, Tuple[str, Any, Optional[str]]]


class BinaryResponse(NamedTuple):
    """A non-JSON response body."""

    data: bytes
    content_type: str
    filename: Optional[str] = None


def quote(value: Any) -> str:
    """Encodes one path segment."""
    text = str(value)
    if text == "":
        raise BonnieError("A path parameter is empty.")
    return urllib.parse.quote(text, safe="")


def drop_none(values: Mapping[str, Any]) -> Dict[str, Any]:
    return {key: value for key, value in values.items() if value is not None}


def unwrap(body: Any) -> Any:
    """Returns ``body["data"]`` for the ``{"data": ...}`` envelope, otherwise the body."""
    if isinstance(body, dict) and "data" in body:
        return body["data"]
    return body


def _query_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (list, tuple)):
        return ",".join(str(item) for item in value)
    return str(value)


def _read_file(value: FileInput) -> Tuple[str, bytes, str]:
    filename = "file"
    content_type: Optional[str] = None
    if isinstance(value, tuple):
        filename, content, content_type = (list(value) + [None, None])[:3]
        filename = filename or "file"
    else:
        content = value
    if isinstance(content, (str, os.PathLike)) and not isinstance(value, tuple):
        path = os.fspath(content)
        filename = os.path.basename(path) or filename
        with open(path, "rb") as handle:
            data = handle.read()
    elif isinstance(content, str):
        data = content.encode("utf-8")
    elif isinstance(content, (bytes, bytearray, memoryview)):
        data = bytes(content)
    elif hasattr(content, "read"):
        data = content.read()
        if isinstance(data, str):
            data = data.encode("utf-8")
        name = getattr(content, "name", None)
        if isinstance(name, str) and not isinstance(value, tuple):
            filename = os.path.basename(name) or filename
    else:
        raise BonnieError("Unsupported file value: %r" % type(content).__name__)
    if not content_type:
        content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    return filename, data, content_type


def encode_multipart(fields: Mapping[str, Any], files: Mapping[str, FileInput]) -> Tuple[bytes, str]:
    """Encodes text fields and files as ``multipart/form-data``."""
    boundary = "bonnie-" + uuid.uuid4().hex
    chunks = []

    def clean(text: str) -> str:
        return text.replace('"', "%22").replace("\r", "").replace("\n", "")

    for name, value in fields.items():
        if value is None:
            continue
        chunks.append(
            ('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n' % (boundary, clean(name))).encode("utf-8")
            + _query_value(value).encode("utf-8")
            + b"\r\n"
        )
    for name, value in files.items():
        filename, data, content_type = _read_file(value)
        chunks.append(
            (
                '--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: %s\r\n\r\n'
                % (boundary, clean(name), clean(filename), content_type)
            ).encode("utf-8")
            + data
            + b"\r\n"
        )
    chunks.append(("--%s--\r\n" % boundary).encode("ascii"))
    return b"".join(chunks), "multipart/form-data; boundary=" + boundary


def _filename_of(disposition: Optional[str]) -> Optional[str]:
    if not disposition:
        return None
    star = re.search(r"filename\*=(?:UTF-8'')?([^;]+)", disposition, re.IGNORECASE)
    if star:
        return urllib.parse.unquote(star.group(1).strip().strip('"'))
    plain = re.search(r'filename="?([^";]+)"?', disposition, re.IGNORECASE)
    return plain.group(1).strip() if plain else None


class HttpClient:
    """Sends requests to the platform and turns failures into typed errors."""

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        default_headers: Optional[Mapping[str, str]] = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.api_key = api_key if api_key is not None else (os.environ.get("BONNIE_API_KEY") or None)
        self.base_url = (base_url or os.environ.get("BONNIE_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries
        self.default_headers = dict(default_headers or {})
        self._sleep = sleep

    def url(self, path: str, query: Optional[Mapping[str, Any]] = None) -> str:
        url = self.base_url + (path if path.startswith("/") else "/" + path)
        pairs = [(key, _query_value(value)) for key, value in (query or {}).items() if value is not None]
        return url + ("?" + urllib.parse.urlencode(pairs) if pairs else "")

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        fields: Optional[Mapping[str, Any]] = None,
        files: Optional[Mapping[str, FileInput]] = None,
        expect: str = "json",
        timeout: Optional[float] = None,
        idempotent: Optional[bool] = None,
    ) -> Any:
        """Sends one request, retrying transient failures.

        ``expect`` is ``"json"``, ``"text"`` or ``"binary"``. A rate-limited
        request (429 with ``Retry-After``) is retried for any method; 5xx and
        connection failures only for idempotent methods.
        """
        url = self.url(path, query)
        retry_unsafe = method in _IDEMPOTENT if idempotent is None else idempotent
        attempt = 0
        while True:
            try:
                return self._attempt(method, url, body, fields, files, expect, timeout)
            except BonnieError as error:
                if attempt >= self.max_retries:
                    raise
                delay = self._retry_delay(error, attempt, retry_unsafe)
                if delay is None:
                    raise
                self._sleep(delay)
                attempt += 1

    @staticmethod
    def _retry_delay(error: BonnieError, attempt: int, idempotent: bool) -> Optional[float]:
        if isinstance(error, RateLimitError):
            return error.retry_after if error.retry_after <= _MAX_RETRY_AFTER else None
        transient = isinstance(error, ServerError) or (
            isinstance(error, APIConnectionError) and not isinstance(error, APITimeoutError)
        )
        if not transient or not idempotent:
            return None
        return min(_MAX_BACKOFF, 0.5 * (2**attempt)) * (0.75 + random.random() * 0.5)

    def _attempt(
        self,
        method: str,
        url: str,
        body: Any,
        fields: Optional[Mapping[str, Any]],
        files: Optional[Mapping[str, FileInput]],
        expect: str,
        timeout: Optional[float],
    ) -> Any:
        headers = {
            "Accept": "application/json" if expect == "json" else "*/*",
            "User-Agent": "bonnie-sdk-python/" + SDK_VERSION,
        }
        headers.update(self.default_headers)
        if self.api_key:
            headers["bonnie-api-key"] = self.api_key
        data: Optional[bytes] = None
        if files is not None:
            data, headers["Content-Type"] = encode_multipart(fields or {}, files)
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        limit = self.timeout if timeout is None else timeout
        try:
            with urllib.request.urlopen(request, timeout=limit if limit and limit > 0 else None) as response:
                raw = response.read()
                response_headers = {key.lower(): value for key, value in response.headers.items()}
                status = response.status
        except urllib.error.HTTPError as error:
            try:
                raw = error.read()
            finally:
                error.close()
            error_headers = {key.lower(): value for key, value in error.headers.items()}
            text = raw.decode("utf-8", "replace")
            try:
                parsed: Any = json.loads(text) if text else None
            except ValueError:
                parsed = text
            raise error_from_response(error.code, parsed, error_headers) from None
        except (socket.timeout, TimeoutError) as error:
            raise APITimeoutError("The request timed out after %s seconds." % limit) from error
        except urllib.error.URLError as error:
            if isinstance(error.reason, (socket.timeout, TimeoutError)):
                raise APITimeoutError("The request timed out after %s seconds." % limit) from error
            raise APIConnectionError("Could not reach %s (%s)." % (self.base_url, error.reason)) from error
        except (ConnectionError, OSError) as error:
            raise APIConnectionError("Could not reach %s (%s)." % (self.base_url, error)) from error

        if expect == "binary":
            return BinaryResponse(
                raw,
                response_headers.get("content-type", "application/octet-stream"),
                _filename_of(response_headers.get("content-disposition")),
            )
        text = raw.decode("utf-8", "replace")
        if expect == "text":
            return text
        if not text:
            return None
        try:
            return json.loads(text)
        except ValueError as error:
            raise BonnieError(
                "The response is not valid JSON.", status=status, body=text[:2000], headers=response_headers
            ) from error


class Resource:
    """Base class of the resource groups."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http
