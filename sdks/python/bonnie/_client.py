"""The client object."""

from __future__ import annotations

from typing import Any, Dict, Mapping, Optional

from ._http import DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT, HttpClient
from ._resources import (
    Actions,
    AgentAccess,
    Applications,
    BatchSessions,
    Billing,
    Certificates,
    Events,
    Extensions,
    Identities,
    Integrations,
    Profiles,
    Tasks,
    Tools,
    Volumes,
    Webhooks,
)
from ._sessions import Sessions


class Bonnie:
    """Client of the Bonnie platform API.

    ::

        from bonnie import Bonnie

        bonnie = Bonnie(api_key="...")
        session = bonnie.sessions.create(browser={"headless": {"active": True}})
        print(session["cdp_url"], session["live_view_url"])
        bonnie.sessions.delete(session["id"])

    ``api_key`` defaults to the ``BONNIE_API_KEY`` environment variable and
    ``base_url`` to ``BONNIE_BASE_URL``, then ``http://127.0.0.1:4780``.
    ``timeout`` is in seconds per attempt; ``max_retries`` counts the extra
    attempts after a retryable failure.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        default_headers: Optional[Mapping[str, str]] = None,
        http_client: Optional[HttpClient] = None,
    ) -> None:
        http = http_client or HttpClient(
            api_key=api_key,
            base_url=base_url,
            timeout=timeout,
            max_retries=max_retries,
            default_headers=default_headers,
        )
        self.http = http
        self.sessions = Sessions(http)
        self.profiles = Profiles(http)
        self.tools = Tools(http)
        self.tasks = Tasks(http)
        self.applications = Applications(http)
        self.identities = Identities(http)
        self.webhooks = Webhooks(http)
        self.events = Events(http)
        self.batch_sessions = BatchSessions(http)
        self.volumes = Volumes(http)
        self.extensions = Extensions(http)
        self.certificates = Certificates(http)
        self.integrations = Integrations(http)
        self.billing = Billing(http)
        self.agent_access = AgentAccess(http)
        self.actions = Actions(http)

    @property
    def api_key(self) -> Optional[str]:
        return self.http.api_key

    @property
    def base_url(self) -> str:
        return self.http.base_url

    def with_options(self, *, timeout: Optional[float] = None, max_retries: Optional[int] = None) -> "Bonnie":
        """A copy of this client with a different timeout or retry count."""
        return Bonnie(
            api_key=self.http.api_key or "",
            base_url=self.http.base_url,
            timeout=self.http.timeout if timeout is None else timeout,
            max_retries=self.http.max_retries if max_retries is None else max_retries,
            default_headers=self.http.default_headers,
        )

    def health(self) -> Dict[str, Any]:
        """Liveness probe. Needs no API key."""
        return self.http.request("GET", "/health")

    def openapi(self) -> Dict[str, Any]:
        """OpenAPI description served by the platform."""
        return self.http.request("GET", "/v1/openapi.json")
