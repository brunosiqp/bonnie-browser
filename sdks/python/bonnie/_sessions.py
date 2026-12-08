"""Session resources."""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional, Sequence

from ._errors import BonnieError
from ._http import BinaryResponse, FileInput, HttpClient, Resource, drop_none, quote, unwrap

Json = Dict[str, Any]


def _base(session_id: str) -> str:
    return "/v1/sessions/" + quote(session_id)


class SessionTags(Resource):
    def get(self, session_id: str) -> List[str]:
        """Tags of a session; an empty list when it has none."""
        body = self._http.request("GET", _base(session_id) + "/tags")
        return (body or {}).get("tags") or []

    def set(self, session_id: str, tags: Sequence[str]) -> Json:
        """Replaces all tags of a session."""
        return self._http.request("PUT", _base(session_id) + "/tags", body={"tags": list(tags)})

    def clear(self, session_id: str) -> Json:
        return self._http.request("DELETE", _base(session_id) + "/tags")


class SessionTokens(Resource):
    def create(
        self,
        session_id: str,
        *,
        scopes: Optional[Sequence[str]] = None,
        allowed_ips: Optional[Sequence[str]] = None,
        expires_in: Optional[int] = None,
        single_use: Optional[bool] = None,
    ) -> Json:
        """Mints session tokens. Without ``scopes``, one token per scope is minted."""
        body = drop_none(
            {
                "scopes": list(scopes) if scopes is not None else None,
                "allowed_ips": list(allowed_ips) if allowed_ips is not None else None,
                "expires_in": expires_in,
                "single_use": single_use,
            }
        )
        return unwrap(self._http.request("POST", _base(session_id) + "/tokens", body=body))

    def list(self, session_id: str) -> List[Json]:
        data = unwrap(self._http.request("GET", _base(session_id) + "/tokens"))
        return (data or {}).get("tokens") or []

    def retrieve(self, session_id: str, token_id: str) -> Json:
        return unwrap(self._http.request("GET", _base(session_id) + "/tokens/" + quote(token_id)))

    def revoke(self, session_id: str, token_id: str) -> Json:
        return unwrap(self._http.request("DELETE", _base(session_id) + "/tokens/" + quote(token_id)))


class SessionUploads(Resource):
    def create(self, session_id: str, file: FileInput, *, extract: Optional[bool] = None) -> Json:
        """Uploads a file into the session so that pages can pick it in a file chooser."""
        return unwrap(
            self._http.request(
                "POST", _base(session_id) + "/uploads", files={"file": file}, query={"extract": extract}
            )
        )


class SessionDownloads(Resource):
    def list(self, session_id: str) -> Json:
        """Files the browser downloaded during the session."""
        return unwrap(self._http.request("GET", _base(session_id) + "/downloads"))


class SessionRecordings(Resource):
    def list(self, session_id: str) -> Json:
        return unwrap(self._http.request("GET", _base(session_id) + "/recordings"))

    def pause(self, session_id: str) -> Json:
        return unwrap(self._http.request("POST", _base(session_id) + "/recordings/pause"))

    def resume(self, session_id: str) -> Json:
        return unwrap(self._http.request("POST", _base(session_id) + "/recordings/resume"))

    def fetch_primary(self, session_id: str, *, artifact: Optional[str] = None) -> BinaryResponse:
        """Downloads the primary recording, or one of its side files (``timings``, ``console``, ``har``)."""
        return self._http.request(
            "GET", _base(session_id) + "/recordings/primary/fetch", query={"artifact": artifact}, expect="binary"
        )

    def delete(self, session_id: str, recording_id: str) -> Json:
        return unwrap(self._http.request("DELETE", _base(session_id) + "/recordings/" + quote(recording_id)))


class SessionMouse(Resource):
    def click(
        self,
        session_id: str,
        *,
        x: Optional[float] = None,
        y: Optional[float] = None,
        selector: Optional[str] = None,
        index: Optional[int] = None,
        timeout: Optional[float] = None,
        button: Optional[str] = None,
    ) -> Json:
        """Clicks at coordinates, or on the element matching a CSS selector."""
        body = drop_none({"x": x, "y": y, "selector": selector, "index": index, "timeout": timeout, "button": button})
        return self._http.request("POST", _base(session_id) + "/mouse/click", body=body)

    def double_click(self, session_id: str, x: float, y: float, *, button: Optional[str] = None) -> Json:
        return self._point(session_id, "/mouse/doubleClick", x, y, button)

    def down(self, session_id: str, x: float, y: float, *, button: Optional[str] = None) -> Json:
        return self._point(session_id, "/mouse/down", x, y, button)

    def up(self, session_id: str, x: float, y: float, *, button: Optional[str] = None) -> Json:
        return self._point(session_id, "/mouse/up", x, y, button)

    def move(self, session_id: str, x: float, y: float) -> Json:
        return self._point(session_id, "/mouse/move", x, y, None)

    def drag_and_drop(
        self,
        session_id: str,
        start_x: float,
        start_y: float,
        end_x: float,
        end_y: float,
        *,
        button: Optional[str] = None,
    ) -> Json:
        body = drop_none({"startX": start_x, "startY": start_y, "endX": end_x, "endY": end_y, "button": button})
        return self._http.request("POST", _base(session_id) + "/drag-and-drop", body=body)

    def _point(self, session_id: str, suffix: str, x: float, y: float, button: Optional[str]) -> Json:
        return self._http.request("POST", _base(session_id) + suffix, body=drop_none({"x": x, "y": y, "button": button}))


class SessionKeyboard(Resource):
    def type(self, session_id: str, text: str, *, delay: Optional[int] = None) -> Json:
        """Types text at the focused element. ``delay`` is milliseconds between keys."""
        return self._http.request(
            "POST", _base(session_id) + "/keyboard/type", body=drop_none({"text": text, "delay": delay})
        )

    def shortcut(self, session_id: str, keys: Sequence[str], *, hold_time: Optional[int] = None) -> Json:
        """Presses keys together, for example ``["Control", "a"]``."""
        return self._http.request(
            "POST",
            _base(session_id) + "/keyboard/shortcut",
            body=drop_none({"keys": list(keys), "holdTime": hold_time}),
        )


class SessionClipboard(Resource):
    def get(self, session_id: str) -> str:
        data = unwrap(self._http.request("GET", _base(session_id) + "/clipboard"))
        return (data or {}).get("text") or ""

    def set(self, session_id: str, text: str) -> Json:
        return self._http.request("POST", _base(session_id) + "/clipboard", body={"text": text})

    def copy(self, session_id: str) -> str:
        """Copies the current selection into the session clipboard and returns it."""
        body = self._http.request("POST", _base(session_id) + "/copy")
        return (body or {}).get("text") or ""

    def paste(self, session_id: str, text: str) -> Json:
        """Inserts text at the cursor."""
        return self._http.request("POST", _base(session_id) + "/paste", body={"text": text})


class SessionAgentFiles(Resource):
    def upload(self, session_id: str, file: FileInput, *, extract: Optional[bool] = None) -> Json:
        return unwrap(
            self._http.request(
                "POST", _base(session_id) + "/agent/files", files={"file": file}, query={"extract": extract}
            )
        )

    def list(self, session_id: str) -> List[Json]:
        data = unwrap(self._http.request("GET", _base(session_id) + "/agent/files"))
        return (data or {}).get("files") or []


class SessionAgent(Resource):
    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.files = SessionAgentFiles(http)

    def pause(self, session_id: str) -> Json:
        """Pauses the agent working in the session."""
        return unwrap(self._http.request("POST", _base(session_id) + "/agent/pause"))

    def resume(self, session_id: str) -> Json:
        return unwrap(self._http.request("POST", _base(session_id) + "/agent/resume"))

    def pending_interventions(self) -> Json:
        """Sessions whose agent is waiting for a person."""
        return unwrap(self._http.request("GET", "/v1/sessions/pending-interventions"))

    def requested_human_intervention(self, session_id: str) -> Json:
        return unwrap(self._http.request("GET", _base(session_id) + "/agent/requested-human-intervention"))

    def respond_to_human_intervention(self, session_id: str, response: Any, *, request_id: Optional[str] = None) -> Json:
        """Answers a pending request so the agent can continue."""
        body = drop_none({"requestId": request_id, "response": response})
        return unwrap(
            self._http.request("POST", _base(session_id) + "/agent/respond-to-human-intervention", body=body)
        )


class Sessions(Resource):
    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.tags = SessionTags(http)
        self.tokens = SessionTokens(http)
        self.uploads = SessionUploads(http)
        self.downloads = SessionDownloads(http)
        self.recordings = SessionRecordings(http)
        self.mouse = SessionMouse(http)
        self.keyboard = SessionKeyboard(http)
        self.clipboard = SessionClipboard(http)
        self.agent = SessionAgent(http)

    def create(self, config: Optional[Json] = None, **sections: Any) -> Json:
        """Starts a browser session and waits until it accepts connections.

        Pass the configuration as a dict, or its sections as keywords::

            bonnie.sessions.create(browser={"headless": {"active": True}})
        """
        return unwrap(self._http.request("POST", "/v1/sessions", body={**(config or {}), **sections}))

    def create_async(self, config: Optional[Json] = None, **sections: Any) -> Json:
        """Starts a session without waiting; poll with ``async_status`` or ``wait_until_ready``."""
        return unwrap(self._http.request("POST", "/v1/sessions/async", body={**(config or {}), **sections}))

    def async_status(self, request_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/sessions/async/" + quote(request_id) + "/status"))

    def wait_until_ready(self, request_id: str, *, poll_interval: float = 0.5, wait_timeout: float = 120.0) -> Json:
        """Polls an async creation until the session is ready."""
        deadline = time.monotonic() + wait_timeout
        while True:
            status = self.async_status(request_id)
            state = status.get("status")
            if state in ("ready", "completed"):
                return status
            if state in ("failed", "cancelled"):
                detail = (status.get("session") or {}).get("error")
                raise BonnieError("Session creation %s%s" % (state, ": " + detail if detail else "."), body=status)
            if time.monotonic() >= deadline:
                raise BonnieError("Timed out waiting for the session to become ready.", body=status)
            time.sleep(poll_interval)

    def list(self, **params: Any) -> Json:
        """Paginated list of sessions, running and ended.

        Accepts ``page``, ``limit``, ``sort_by``, ``sort_order``, ``search``,
        ``status`` and the filters of ``list_active``.
        """
        return unwrap(self._http.request("GET", "/v1/sessions", query=params))

    def list_active(self, **filters: Any) -> Json:
        """Sessions that are running now. Filters: ``tags``, ``created_from``, ``created_to``, ``profile_name``..."""
        return unwrap(self._http.request("GET", "/v1/sessions/all/status", query=filters))

    def retrieve(self, session_id: str) -> Json:
        return unwrap(self._http.request("GET", _base(session_id)))

    def delete(self, session_id: str) -> Json:
        """Ends a session."""
        return unwrap(self._http.request("DELETE", _base(session_id)))

    def delete_all(self) -> Json:
        """Ends every running session."""
        return unwrap(self._http.request("DELETE", "/v1/sessions/all"))

    def history(self, **params: Any) -> Json:
        """Usage over time: ``from_date``, ``to_date``, ``granularity``, ``metrics``, ``page``, ``limit``."""
        return self._http.request("GET", "/v1/sessions/history", query=params)

    def pages(self, session_id: str) -> Json:
        """Open pages (tabs) of a running session."""
        return unwrap(self._http.request("GET", _base(session_id) + "/pages"))

    def screenshot(self, session_id: str) -> BinaryResponse:
        """PNG screenshot of the active page."""
        return self._http.request("GET", _base(session_id) + "/screenshot", expect="binary")

    def goto(self, session_id: str, url: str) -> Json:
        """Navigates the active page."""
        return self._http.request("POST", _base(session_id) + "/goto", body={"url": url})

    def scroll(
        self,
        session_id: str,
        x: float,
        y: float,
        delta_y: float,
        *,
        delta_x: Optional[float] = None,
        steps: Optional[int] = None,
        use_os: Optional[bool] = None,
    ) -> Json:
        body = drop_none({"x": x, "y": y, "deltaY": delta_y, "deltaX": delta_x, "steps": steps, "useOs": use_os})
        return self._http.request("POST", _base(session_id) + "/scroll", body=body)
