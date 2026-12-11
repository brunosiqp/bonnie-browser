"""Resources other than sessions."""

from __future__ import annotations

import json
import time
from typing import Any, Dict, List, Optional, Sequence

from ._errors import BonnieError
from ._http import BinaryResponse, FileInput, HttpClient, Resource, drop_none, quote, unwrap

Json = Dict[str, Any]

_FINAL_RUN_STATES = frozenset({"success", "failure", "timeout", "cancelled"})


class Profiles(Resource):
    def create(self, name: str, *, session_id: str, description: Optional[str] = None, **extra: Any) -> Json:
        """Saves the browser state of a running session as a named profile once the session ends."""
        body = drop_none({"name": name, "session_id": session_id, "description": description, "source": "session", **extra})
        return unwrap(self._http.request("POST", "/v1/profiles", body=body))

    def list(self) -> Json:
        return unwrap(self._http.request("GET", "/v1/profiles"))

    def retrieve(self, name: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/profiles/" + quote(name)))

    def delete(self, name: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/profiles/" + quote(name)))


class Tools(Resource):
    def fetch_webpage(
        self, url: Optional[str] = None, *, format: Optional[str] = None, session_id: Optional[str] = None, **params: Any
    ) -> str:
        """Rendered content of a page as HTML (default) or Markdown."""
        return self._http.request(
            "POST",
            "/v1/tools/fetch/webpage",
            body=drop_none({"url": url, "format": format, **params}),
            query={"sessionId": session_id},
            expect="text",
        )

    def screenshot(self, url: Optional[str] = None, *, session_id: Optional[str] = None, **params: Any) -> BinaryResponse:
        """Screenshot of a URL, or of the active page of ``session_id``.

        Options: ``width``, ``height``, ``image_quality``, ``wait``,
        ``scroll_all_content``, ``capture_full_height``.
        """
        return self._http.request(
            "POST",
            "/v1/tools/screenshot",
            body=drop_none({"url": url, **params}),
            query={"sessionId": session_id},
            expect="binary",
        )

    def page_pdf(self, url: Optional[str] = None, *, session_id: Optional[str] = None, **params: Any) -> BinaryResponse:
        """PDF of a URL, or of the active page of ``session_id``."""
        return self._http.request(
            "POST",
            "/v1/tools/page-pdf",
            body=drop_none({"url": url, **params}),
            query={"sessionId": session_id},
            expect="binary",
        )

    def perform_web_task(
        self, prompt: str, *, url: Optional[str] = None, session_id: Optional[str] = None, **params: Any
    ) -> Json:
        """Asks the platform agent to carry out a task described in natural language.

        With ``async_=True`` the answer carries a ``workflow_id`` for
        ``web_task_status``. Other options: ``max_steps``, ``output_schema``,
        ``secret_values``, ``human_intervention``, ``tags``.
        """
        if "async_" in params:
            params["async"] = params.pop("async_")
        return unwrap(
            self._http.request(
                "POST",
                "/v1/tools/perform-web-task",
                body=drop_none({"prompt": prompt, "url": url, **params}),
                query={"sessionId": session_id},
            )
        )

    def web_task_status(self, workflow_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/tools/perform-web-task/" + quote(workflow_id) + "/status"))

    def execute_code(self, code: str, *, session_id: Optional[str] = None) -> Json:
        """Runs automation code inside a session (a short-lived one when ``session_id`` is omitted)."""
        return self._http.request("POST", "/v1/tools/execute-code", body={"code": code}, query={"sessionId": session_id})


class TaskVersions(Resource):
    def list(self, task_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/task/" + quote(task_id) + "/versions"))

    def latest(self, task_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/task/" + quote(task_id) + "/latest"))

    def retrieve(self, task_id: str, version: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/task/%s/%s" % (quote(task_id), quote(version))))

    def update(self, task_id: str, version: str, **params: Any) -> Json:
        """Updates ``code``, ``description`` or ``browserConfiguration`` of a version."""
        return unwrap(self._http.request("POST", "/v1/task/%s/%s" % (quote(task_id), quote(version)), body=params))

    def delete(self, task_id: str, version: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/task/%s/%s" % (quote(task_id), quote(version))))


class TaskDraft(Resource):
    def retrieve(self, task_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/task/" + quote(task_id) + "/draft"))

    def save(self, task_id: str, code: str, **params: Any) -> Json:
        """Saves the working copy of a task without deploying it."""
        return unwrap(
            self._http.request("POST", "/v1/task/" + quote(task_id) + "/draft", body={"code": code, **params})
        )


class TaskExecutions(Resource):
    def list(self, task_id: str, **params: Any) -> Json:
        """Executions of a task: ``page``, ``limit``, ``status``, ``version``."""
        return unwrap(self._http.request("GET", "/v1/task/" + quote(task_id) + "/executions", query=params))

    def retrieve(self, task_id: str, execution_id: str) -> Json:
        return unwrap(
            self._http.request("GET", "/v1/task/%s/executions/%s" % (quote(task_id), quote(execution_id)))
        )


class TasksV2(Resource):
    """The run-oriented task interface (``/v2/tasks``)."""

    def run(self, task_id: str, input_params: Optional[Json] = None, **params: Any) -> Json:
        """Starts a run. With ``sync=True`` the answer already carries the final state."""
        body = drop_none({"input_params": input_params or {}, **params})
        return self._http.request("POST", "/v2/tasks/" + quote(task_id) + "/run", body=body)

    def run_status(self, run_id: str) -> Json:
        return self._http.request("GET", "/v2/tasks/runs/" + quote(run_id) + "/status")

    def wait_for_run(self, run_id: str, *, poll_interval: float = 1.0, wait_timeout: float = 600.0) -> Json:
        """Polls a run until it reaches a final state."""
        deadline = time.monotonic() + wait_timeout
        while True:
            run = self.run_status(run_id)
            if run.get("status") in _FINAL_RUN_STATES:
                return run
            if time.monotonic() >= deadline:
                raise BonnieError("Timed out waiting for the task run to finish.", body=run)
            time.sleep(poll_interval)

    def generate(self, task_name: str, task_prompt: str, **params: Any) -> Json:
        """Generates a task from a natural-language description."""
        if "async_" in params:
            params["async"] = params.pop("async_")
        body = drop_none({"taskName": task_name, "taskPrompt": task_prompt, **params})
        return self._http.request("POST", "/v2/tasks/generate", body=body)

    def generation_status(self, task_id: str) -> Json:
        return self._http.request("GET", "/v2/tasks/" + quote(task_id) + "/generation-status")


class Tasks(Resource):
    """Stored tasks: reusable automations with versions, drafts and executions."""

    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.versions = TaskVersions(http)
        self.draft = TaskDraft(http)
        self.executions = TaskExecutions(http)
        self.v2 = TasksV2(http)

    def create(self, name: str, *, code: Optional[str] = None, description: Optional[str] = None, **params: Any) -> Json:
        body = drop_none({"name": name, "language": "typescript", "code": code, "description": description, **params})
        return unwrap(self._http.request("POST", "/v1/task", body=body))

    def list(self, *, page: Optional[int] = None, limit: Optional[int] = None) -> Json:
        return unwrap(self._http.request("GET", "/v1/task", query={"page": page, "limit": limit}))

    def retrieve(self, task_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/task/" + quote(task_id)))

    def update(self, task_id: str, *, name: Optional[str] = None, description: Optional[str] = None) -> Json:
        body = drop_none({"name": name, "description": description})
        return unwrap(self._http.request("PUT", "/v1/task/" + quote(task_id), body=body))

    def delete(self, task_id: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/task/" + quote(task_id)))

    def deploy(self, task_id: str, **params: Any) -> Json:
        """Deploys the draft (or the given ``code``) as a new version."""
        return unwrap(self._http.request("POST", "/v1/task/" + quote(task_id) + "/deploy", body=params))

    def run(self, task_id: str, *, inputs: Optional[Json] = None, **params: Any) -> Json:
        """Runs a task by id. Options: ``version``, ``sessionId``, ``cleanupSessions``, ``async_``."""
        if "async_" in params:
            params["async"] = params.pop("async_")
        body = drop_none({"taskId": task_id, "inputs": inputs, **params})
        return unwrap(self._http.request("POST", "/v1/task/run", body=body))

    def run_by_name(self, task_name: str, *, inputs: Optional[Json] = None, **params: Any) -> Json:
        """Runs the latest version of a task by name."""
        if "async_" in params:
            params["async"] = params.pop("async_")
        body = drop_none({"inputs": inputs, **params})
        return unwrap(self._http.request("POST", "/v1/task/run/" + quote(task_name), body=body))


class ApplicationAuthFlows(Resource):
    def list(self, application_id: str) -> List[Json]:
        body = self._http.request("GET", "/v1/applications/" + quote(application_id) + "/auth-flows")
        return (body or {}).get("auth_flows") or []

    def create(self, application_id: str, name: str, methods: Sequence[str], **params: Any) -> Json:
        body = drop_none({"name": name, "methods": list(methods), **params})
        return self._http.request("POST", "/v1/applications/" + quote(application_id) + "/auth-flows", body=body)

    def update(self, application_id: str, auth_flow_id: str, **params: Any) -> Json:
        return self._http.request(
            "PATCH",
            "/v1/applications/%s/auth-flows/%s" % (quote(application_id), quote(auth_flow_id)),
            body=drop_none(params),
        )

    def delete(self, application_id: str, auth_flow_id: str) -> Json:
        return self._http.request(
            "DELETE", "/v1/applications/%s/auth-flows/%s" % (quote(application_id), quote(auth_flow_id))
        )


class Applications(Resource):
    """Applications: the sites identities sign in to."""

    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.auth_flows = ApplicationAuthFlows(http)

    def create(self, source: str, *, name: Optional[str] = None, description: Optional[str] = None) -> Json:
        body = drop_none({"source": source, "name": name, "description": description})
        return self._http.request("POST", "/v1/applications", body=body)

    def list(self, *, search: Optional[str] = None) -> List[Json]:
        body = self._http.request("GET", "/v1/applications", query={"search": search})
        return (body or {}).get("applications") or []

    def retrieve(self, application_id: str) -> Json:
        return self._http.request("GET", "/v1/applications/" + quote(application_id))

    def delete(self, application_id: str) -> Json:
        return self._http.request("DELETE", "/v1/applications/" + quote(application_id))

    def identities(self, application_id: str, *, search: Optional[str] = None, metadata: Optional[Json] = None) -> List[Json]:
        """Identities stored for an application."""
        query = {"search": search, "metadata": json.dumps(metadata) if metadata is not None else None}
        body = self._http.request("GET", "/v1/applications/" + quote(application_id) + "/identities", query=query)
        return (body or {}).get("identities") or []

    def create_token(self, application_id: str, callback_url: str) -> Json:
        """Mints a one-time token for the page where a person enters credentials."""
        return self._http.request(
            "POST", "/v1/applications/" + quote(application_id) + "/tokens", body={"callbackUrl": callback_url}
        )


class DynamicIdentities(Resource):
    """Interactive sign-in that discovers the login steps of a site inside a session."""

    def start(self, session_id: str, url: str, host: str) -> Json:
        return self._http.request(
            "POST", "/v1/identities/dynamic/start/" + quote(session_id), body={"url": url, "host": host}
        )

    def state(self, session_id: str) -> Json:
        return self._http.request("GET", "/v1/identities/dynamic/state/" + quote(session_id))

    def resolve(self, session_id: str, **answer: Any) -> Json:
        """Answers the current step: ``option_index`` + ``values`` for a form, ``choice`` for a decision."""
        return self._http.request("POST", "/v1/identities/dynamic/resolve/" + quote(session_id), body=answer)

    def finalize(self, session_id: str, *, identity_name: Optional[str] = None, profile_name: Optional[str] = None) -> Json:
        body = drop_none({"identity_name": identity_name, "profile_name": profile_name})
        return self._http.request("POST", "/v1/identities/dynamic/finalize/" + quote(session_id), body=body)


class Identities(Resource):
    """Identities: stored credentials that sessions and tasks can sign in with."""

    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.dynamic = DynamicIdentities(http)

    def create(self, source: str, *, validate_async: Optional[bool] = None, **params: Any) -> Json:
        """Creates an identity for the site at ``source``.

        Options: ``name``, ``credentials``, ``metadata``, ``applicationName``.
        """
        return self._http.request(
            "POST",
            "/v1/identities",
            body=drop_none({"source": source, **params}),
            query={"validateAsync": validate_async},
        )

    def list(self, *, application_id: Optional[str] = None) -> List[Json]:
        """Identities of one application, or of every application.

        The API lists identities per application, so the unfiltered form makes
        one call per application.
        """
        applications = Applications(self._http)
        targets = [{"id": application_id}] if application_id else applications.list()
        out: List[Json] = []
        for application in targets:
            for identity in applications.identities(application["id"]):
                entry = dict(identity)
                entry["application_id"] = application["id"]
                if application.get("name"):
                    entry["application_name"] = application["name"]
                out.append(entry)
        return out

    def retrieve(self, identity_id: str) -> Json:
        return self._http.request("GET", "/v1/identities/" + quote(identity_id))

    def update(self, identity_id: str, **params: Any) -> Json:
        return self._http.request("PUT", "/v1/identities/" + quote(identity_id), body=drop_none(params))

    def delete(self, identity_id: str) -> Json:
        return self._http.request("DELETE", "/v1/identities/" + quote(identity_id))

    def reauthenticate(self, identity_id: str, *, sync: Optional[bool] = None) -> Json:
        """Signs the identity in again, refreshing its stored browser state."""
        return self._http.request(
            "POST", "/v1/identities/" + quote(identity_id) + "/reauthenticate", body=drop_none({"sync": sync})
        )


class Webhooks(Resource):
    """Webhooks: signed HTTP callbacks for platform events."""

    def create(self, url: str, subscribed_events: Sequence[str], *, description: Optional[str] = None) -> Json:
        """Registers an endpoint. The answer carries the signing ``secret``; store it."""
        body = drop_none({"url": url, "subscribed_events": list(subscribed_events), "description": description})
        return self._http.request("POST", "/v1/webhooks", body=body)

    def list(self) -> List[Json]:
        body = self._http.request("GET", "/v1/webhooks")
        return (body or {}).get("webhooks") or []

    def retrieve(self, webhook_id: str) -> Json:
        return self._http.request("GET", "/v1/webhooks/" + quote(webhook_id))

    def update(self, webhook_id: str, **params: Any) -> Json:
        """Changes ``url``, ``description``, ``subscribed_events`` or ``enabled``."""
        return self._http.request("PATCH", "/v1/webhooks/" + quote(webhook_id), body=drop_none(params))

    def delete(self, webhook_id: str) -> Json:
        return self._http.request("DELETE", "/v1/webhooks/" + quote(webhook_id))

    def rotate_secret(self, webhook_id: str) -> Json:
        return self._http.request("POST", "/v1/webhooks/" + quote(webhook_id) + "/rotate-secret")

    def test(self, webhook_id: str, event_type: str) -> Json:
        """Sends a sample event of the given type to the endpoint."""
        return self._http.request(
            "POST", "/v1/webhooks/" + quote(webhook_id) + "/test", body={"event_type": event_type}
        )

    def events(self, webhook_id: str, **params: Any) -> Json:
        """Delivery attempts: ``limit``, ``offset``, ``status``, ``event_type``, ``since``, ``until``."""
        return self._http.request("GET", "/v1/webhooks/" + quote(webhook_id) + "/events", query=params)


class Events(Resource):
    """Named signals for coordinating automations."""

    def signal(self, event_name: str, data: Json) -> Json:
        """Publishes an event; calls waiting for it receive ``data``."""
        return unwrap(self._http.request("POST", "/v1/events/" + quote(event_name), body={"data": data}))

    def wait(self, event_name: str, *, timeout_ms: Optional[int] = None) -> Json:
        """Blocks until the event is published or ``timeout_ms`` elapses."""
        # The server holds the request open, so the transport timeout must outlast it.
        transport = timeout_ms / 1000.0 + 10.0 if timeout_ms is not None else None
        return unwrap(
            self._http.request(
                "POST",
                "/v1/events/" + quote(event_name) + "/wait",
                body=drop_none({"timeoutMs": timeout_ms}),
                timeout=transport,
            )
        )


class BatchSessions(Resource):
    """Batches: many sessions created from one configuration."""

    def create(self, count: int, configuration: Optional[Json] = None, **params: Any) -> Json:
        body = drop_none({"count": count, "configuration": configuration, **params})
        return unwrap(self._http.request("POST", "/v1/batch-sessions", body=body))

    def list(self, **params: Any) -> Json:
        return unwrap(self._http.request("GET", "/v1/batch-sessions", query=params))

    def retrieve(self, batch_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/batch-sessions/" + quote(batch_id)))

    def cancel(self, batch_id: str) -> Json:
        return unwrap(
            self._http.request("PATCH", "/v1/batch-sessions/" + quote(batch_id), body={"status": "cancelled"})
        )

    def delete(self, batch_id: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/batch-sessions/" + quote(batch_id)))

    def retry(self, batch_id: str, *, retry_failed_only: Optional[bool] = None, max_retries: Optional[int] = None) -> Json:
        body = drop_none({"retry_failed_only": retry_failed_only, "max_retries": max_retries})
        return unwrap(self._http.request("POST", "/v1/batch-sessions/" + quote(batch_id) + "/retry", body=body))


class VolumeFiles(Resource):
    def list(self, volume_id: str, **params: Any) -> Json:
        """Files of a volume: ``path``, ``recursive``, ``cursor``, ``limit``."""
        return unwrap(self._http.request("GET", "/v1/volumes/" + quote(volume_id) + "/files", query=params))

    def upload(self, volume_id: str, file: FileInput, *, path: Optional[str] = None, overwrite: Optional[bool] = None) -> Json:
        return unwrap(
            self._http.request(
                "POST",
                "/v1/volumes/" + quote(volume_id) + "/files",
                files={"file": file},
                fields={"path": path, "overwrite": overwrite},
            )
        )

    def delete(
        self, volume_id: str, *, path: Optional[str] = None, prefix: Optional[str] = None, recursive: Optional[bool] = None
    ) -> Json:
        query = {"path": path, "prefix": prefix, "recursive": recursive}
        return unwrap(self._http.request("DELETE", "/v1/volumes/" + quote(volume_id) + "/files", query=query))

    def upload_url(self, volume_id: str, path: str, *, content_type: Optional[str] = None, size: Optional[int] = None) -> Json:
        body = drop_none({"path": path, "content_type": content_type, "size": size})
        return unwrap(self._http.request("POST", "/v1/volumes/" + quote(volume_id) + "/files/upload-url", body=body))

    def stat(self, volume_id: str, path: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/volumes/" + quote(volume_id) + "/files/stat", query={"path": path}))

    def download_url(self, volume_id: str, path: str) -> Json:
        return unwrap(
            self._http.request(
                "GET", "/v1/volumes/" + quote(volume_id) + "/files/download", query={"path": path, "redirect": False}
            )
        )

    def paths(self, volume_id: str, **params: Any) -> Json:
        return unwrap(self._http.request("GET", "/v1/volumes/" + quote(volume_id) + "/paths", query=params))

    def create_directory(self, volume_id: str, path: str) -> Json:
        return unwrap(self._http.request("POST", "/v1/volumes/" + quote(volume_id) + "/directories", body={"path": path}))


class Volumes(Resource):
    """Volumes: file storage that sessions can mount."""

    def __init__(self, http: HttpClient) -> None:
        super().__init__(http)
        self.files = VolumeFiles(http)

    def create(self, name: str) -> Json:
        return unwrap(self._http.request("POST", "/v1/volumes", body={"name": name}))

    def list(self, *, include_deleted: Optional[bool] = None, state: Optional[str] = None) -> Json:
        return unwrap(self._http.request("GET", "/v1/volumes", query={"include_deleted": include_deleted, "state": state}))

    def retrieve(self, volume_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/volumes/" + quote(volume_id)))

    def retrieve_by_name(self, name: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/volumes/by-name/" + quote(name)))

    def delete(self, volume_id: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/volumes/" + quote(volume_id)))


def _as_list(data: Any) -> List[Json]:
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        return data.get("items") or []
    return []


class Extensions(Resource):
    """Browser extensions that sessions can load."""

    def upload(self, name: str, file: FileInput) -> Json:
        return unwrap(self._http.request("POST", "/v1/extensions", files={"file": file}, fields={"name": name}))

    def list(self) -> List[Json]:
        return _as_list(unwrap(self._http.request("GET", "/v1/extensions")))

    def retrieve(self, extension_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/extensions/" + quote(extension_id)))

    def delete(self, extension_id: str) -> Json:
        return unwrap(unwrap(self._http.request("DELETE", "/v1/extensions/" + quote(extension_id))))


class Certificates(Resource):
    """Certificates trusted by the browsers of new sessions."""

    def upload(self, name: str, file: FileInput, *, description: Optional[str] = None) -> Json:
        return unwrap(
            self._http.request(
                "POST", "/v1/certificates", files={"file": file}, fields={"name": name, "description": description}
            )
        )

    def list(self) -> List[Json]:
        return _as_list(unwrap(self._http.request("GET", "/v1/certificates")))

    def delete(self, name: str) -> Json:
        return unwrap(self._http.request("DELETE", "/v1/certificates/" + quote(name)))


class Integrations(Resource):
    """Connections to external secret stores."""

    def create(self, name: str, type: str, credentials: Json) -> Json:
        data = unwrap(
            self._http.request("POST", "/v1/integrations", body={"name": name, "type": type, "credentials": credentials})
        )
        return (data or {}).get("integration") or data

    def list(self) -> List[Json]:
        data = unwrap(self._http.request("GET", "/v1/integrations"))
        return (data or {}).get("integrations") or []

    def delete(self, integration_id: str) -> Json:
        data = unwrap(self._http.request("DELETE", "/v1/integrations/" + quote(integration_id)))
        return (data or {}).get("integration") or data


class Billing(Resource):
    def retrieve(self, **params: Any) -> Json:
        """Usage totals: ``from_date``, ``to_date``, ``granularity``."""
        return self._http.request("GET", "/v1/billing", query=params)


class AgentAccess(Resource):
    """Self-service access for autonomous agents: solve a challenge, receive an API key."""

    def describe(self) -> Json:
        return self._http.request("GET", "/v1/agent-access")

    def challenge(self) -> Json:
        return self._http.request("GET", "/v1/agent-access/challenge")

    def appendix(self, appendix_ref: str) -> Json:
        return self._http.request("GET", "/v1/agent-access/appendix/" + quote(appendix_ref))

    def submit(self, token: str, answer: str, **params: Any) -> Json:
        return self._http.request("POST", "/v1/agent-access", body=drop_none({"token": token, "answer": answer, **params}))


class Actions(Resource):
    """Ready-made actions for specific sites."""

    def list(self, *, site: Optional[str] = None) -> List[Json]:
        """Actions stored on the platform, optionally only those of one host."""
        data = unwrap(self._http.request("GET", "/v1/site-actions", query={"host": site}))
        if isinstance(data, dict) and "actions" in data:
            return data.get("actions") or []
        return _as_list(data)

    def retrieve(self, action_id: str) -> Json:
        return unwrap(self._http.request("GET", "/v1/site-actions/%s" % quote(action_id)))

    def run(self, action_id: str, session_id: str, *, params: Optional[Json] = None) -> Json:
        """Runs an action in a session that is already on the site of the action."""
        return unwrap(
            self._http.request(
                "POST",
                "/v1/site-actions/%s/run" % quote(action_id),
                query={"sessionId": session_id},
                body={"params": params or {}},
            )
        )
