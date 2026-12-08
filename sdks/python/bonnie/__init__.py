"""Python client for the Bonnie platform API. Standard library only."""

from ._client import Bonnie
from ._errors import (
    APIConnectionError,
    APITimeoutError,
    AuthenticationError,
    BadRequestError,
    BonnieError,
    ConcurrencyLimitError,
    ConflictError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    parse_retry_after,
)
from ._http import DEFAULT_BASE_URL, DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT, SDK_VERSION, BinaryResponse, HttpClient
from ._webhooks import (
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    WEBHOOK_SIGNATURE_HEADER,
    sign_webhook_payload,
    verify_webhook_signature,
)

__version__ = SDK_VERSION

__all__ = [
    "APIConnectionError",
    "APITimeoutError",
    "AuthenticationError",
    "BadRequestError",
    "BinaryResponse",
    "Bonnie",
    "BonnieError",
    "ConcurrencyLimitError",
    "ConflictError",
    "DEFAULT_BASE_URL",
    "DEFAULT_MAX_RETRIES",
    "DEFAULT_TIMEOUT",
    "DEFAULT_WEBHOOK_TOLERANCE_SECONDS",
    "HttpClient",
    "NotFoundError",
    "PermissionDeniedError",
    "RateLimitError",
    "ServerError",
    "WEBHOOK_SIGNATURE_HEADER",
    "__version__",
    "parse_retry_after",
    "sign_webhook_payload",
    "verify_webhook_signature",
]
