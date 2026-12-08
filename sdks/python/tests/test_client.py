"""Tests of the client against an HTTP server started by the test itself."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Optional, Tuple

from bonnie import (
    APIConnectionError,
    APITimeoutError,
    AuthenticationError,
    BadRequestError,
    Bonnie,
    BonnieError,
    ConcurrencyLimitError,
    NotFoundError,
    RateLimitError,
    ServerError,
    parse_retry_after,
    sign_webhook_payload,
    verify_webhook_signature,
)

Reply = Tuple[int, Dict[str, str], bytes]


def reply_json(status: int, body: Any, headers: Optional[Dict[str, str]] = None) -> Reply:
    merged = {"Content-Type": "application/json"}
    merged.update(headers or {})
    return status, merged, json.dumps(body).encode("utf-8")


class Seen:
    def __init__(self, method: str, path: str, headers: Dict[str, str], body: bytes) -> None:
        self.method = method
        self.path = path
        self.headers = headers
        self.body = body

    @property
    def line(self) -> str:
        return "%s %s" % (self.method, self.path)

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


class FakeServer:
    """A loopback HTTP server whose behaviour each test sets with ``handler``."""

    def __init__(self) -> None:
        self.seen: List[Seen] = []
        self.handler: Callable[[Seen], Reply] = lambda request: reply_json(200, {"data": {}})
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _serve(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                request = Seen(self.command, self.path, {k.lower(): v for k, v in self.headers.items()}, body)
                outer.seen.append(request)
                try:
                    status, headers, payload = outer.handler(request)
                    self.send_response(status)
                    for key, value in headers.items():
                        self.send_header(key, value)
                    self.send_header("Content-Length", str(len(payload)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(payload)
                except (BrokenPipeError, ConnectionError):
                    pass

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _serve

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class ClientTestCase(unittest.TestCase):
    server: FakeServer

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = FakeServer()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.close()

    def setUp(self) -> None:
        self.server.seen.clear()
        self.sleeps: List[float] = []

    def client(self, **kwargs: Any) -> Bonnie:
        options: Dict[str, Any] = {"api_key": "test-key", "base_url": self.server.url}
        options.update(kwargs)
        bonnie = Bonnie(**options)
        # Record the waits between retries instead of sleeping through them.
        bonnie.http._sleep = self.sleeps.append  # type: ignore[assignment]
        return bonnie


class RequestTests(ClientTestCase):
    def test_sends_key_and_json_and_unwraps_data(self) -> None:
        self.server.handler = lambda request: reply_json(
            200, {"data": {"id": "s1", "cdp_url": "ws://x", "live_view_url": "http://y"}}
        )
        session = self.client().sessions.create(browser={"headless": {"active": True}})
        self.assertEqual(session["id"], "s1")
        seen = self.server.seen[0]
        self.assertEqual(seen.line, "POST /v1/sessions")
        self.assertEqual(seen.headers["bonnie-api-key"], "test-key")
        self.assertEqual(seen.headers["content-type"], "application/json")
        self.assertEqual(seen.json(), {"browser": {"headless": {"active": True}}})

    def test_encodes_paths_and_queries(self) -> None:
        bonnie = self.client()
        bonnie.profiles.retrieve("a b/c")
        bonnie.sessions.list(page=2, limit=20, tags=["a", "b"], proxy=False, status=None)
        self.assertEqual(self.server.seen[0].path, "/v1/profiles/a%20b%2Fc")
        self.assertEqual(self.server.seen[1].path, "/v1/sessions?page=2&limit=20&tags=a%2Cb&proxy=false")

    def test_text_and_binary_bodies(self) -> None:
        self.server.handler = lambda request: (200, {"Content-Type": "text/markdown; charset=utf-8"}, b"# Title")
        markdown = self.client().tools.fetch_webpage("http://127.0.0.1/x", format="markdown", session_id="abc")
        self.assertEqual(markdown, "# Title")
        self.assertEqual(self.server.seen[0].path, "/v1/tools/fetch/webpage?sessionId=abc")
        self.assertEqual(self.server.seen[0].json(), {"url": "http://127.0.0.1/x", "format": "markdown"})

        self.server.handler = lambda request: (
            200,
            {"Content-Type": "image/png", "Content-Disposition": 'attachment; filename="shot.png"'},
            b"\x01\x02\x03",
        )
        image = self.client().sessions.screenshot("abc")
        self.assertEqual(image.data, b"\x01\x02\x03")
        self.assertEqual(image.content_type, "image/png")
        self.assertEqual(image.filename, "shot.png")

    def test_multipart_upload(self) -> None:
        self.server.handler = lambda request: reply_json(200, {"data": {"file_paths": ["/uploads/a.txt"]}})
        result = self.client().sessions.uploads.create("s1", ("a.txt", b"hello", "text/plain"))
        self.assertEqual(result["file_paths"], ["/uploads/a.txt"])
        seen = self.server.seen[0]
        self.assertTrue(seen.headers["content-type"].startswith("multipart/form-data; boundary="))
        self.assertIn(b'name="file"; filename="a.txt"', seen.body)
        self.assertIn(b"Content-Type: text/plain", seen.body)
        self.assertIn(b"hello", seen.body)

        self.client().volumes.files.upload("v1", b"data", path="dir/a.bin", overwrite=True)
        body = self.server.seen[1].body
        self.assertIn(b'name="path"\r\n\r\ndir/a.bin', body)
        self.assertIn(b'name="overwrite"\r\n\r\ntrue', body)

    def test_routes_of_the_remaining_resources(self) -> None:
        bonnie = self.client()
        bonnie.tasks.v2.run("t1", sync=True)
        bonnie.tasks.run_by_name("nightly", async_=True)
        bonnie.tasks.versions.retrieve("t1", "3")
        bonnie.webhooks.test("w1", "session.ready")
        bonnie.events.signal("done", {"ok": True})
        bonnie.batch_sessions.cancel("b1")
        bonnie.volumes.files.stat("v1", "dir/a.txt")
        bonnie.identities.dynamic.start("s1", "http://127.0.0.1/login", "127.0.0.1")
        bonnie.applications.auth_flows.update("a1", "f1", name="x")
        bonnie.tools.web_task_status("wf1")
        bonnie.sessions.agent.respond_to_human_intervention("s1", "yes")
        bonnie.actions.run("example.test", "search", inputs={"q": "x"})
        bonnie.sessions.mouse.click("s1", selector="#go")
        bonnie.sessions.keyboard.shortcut("s1", ["Control", "a"], hold_time=10)
        self.assertEqual(
            [seen.line for seen in self.server.seen],
            [
                "POST /v2/tasks/t1/run",
                "POST /v1/task/run/nightly",
                "GET /v1/task/t1/3",
                "POST /v1/webhooks/w1/test",
                "POST /v1/events/done",
                "PATCH /v1/batch-sessions/b1",
                "GET /v1/volumes/v1/files/stat?path=dir%2Fa.txt",
                "POST /v1/identities/dynamic/start/s1",
                "PATCH /v1/applications/a1/auth-flows/f1",
                "GET /v1/tools/perform-web-task/wf1/status",
                "POST /v1/sessions/s1/agent/respond-to-human-intervention",
                "POST /v1/actions/example.test/search/run",
                "POST /v1/sessions/s1/mouse/click",
                "POST /v1/sessions/s1/keyboard/shortcut",
            ],
        )
        self.assertEqual(self.server.seen[0].json(), {"input_params": {}, "sync": True})
        self.assertEqual(self.server.seen[1].json(), {"async": True})
        self.assertEqual(self.server.seen[12].json(), {"selector": "#go"})
        self.assertEqual(self.server.seen[13].json(), {"keys": ["Control", "a"], "holdTime": 10})

    def test_lists_identities_across_applications(self) -> None:
        def handler(request: Seen) -> Reply:
            if request.path == "/v1/applications":
                return reply_json(200, {"applications": [{"id": "a1", "name": "Portal"}, {"id": "a2", "name": "Mail"}]})
            if request.path == "/v1/applications/a1/identities":
                return reply_json(200, {"identities": [{"id": "i1", "name": "demo"}]})
            return reply_json(200, {"identities": []})

        self.server.handler = handler
        identities = self.client().identities.list()
        self.assertEqual(
            identities, [{"id": "i1", "name": "demo", "application_id": "a1", "application_name": "Portal"}]
        )

    def test_environment_defaults(self) -> None:
        previous = {name: os.environ.get(name) for name in ("BONNIE_API_KEY", "BONNIE_BASE_URL")}
        try:
            os.environ["BONNIE_API_KEY"] = "env-key"
            os.environ["BONNIE_BASE_URL"] = "http://127.0.0.1:9/"
            bonnie = Bonnie()
            self.assertEqual(bonnie.api_key, "env-key")
            self.assertEqual(bonnie.base_url, "http://127.0.0.1:9")
            del os.environ["BONNIE_BASE_URL"]
            self.assertEqual(Bonnie(api_key="k").base_url, "http://127.0.0.1:4780")
        finally:
            for name, value in previous.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value


class ErrorTests(ClientTestCase):
    def test_typed_errors(self) -> None:
        self.server.handler = lambda request: reply_json(
            401, {"error": {"code": 401, "message": "Missing or invalid API key."}}
        )
        with self.assertRaises(AuthenticationError) as caught:
            self.client().sessions.list_active()
        self.assertIsInstance(caught.exception, BonnieError)
        self.assertEqual(caught.exception.status, 401)
        self.assertEqual(caught.exception.code, 401)
        self.assertEqual(str(caught.exception), "Missing or invalid API key.")

        self.server.handler = lambda request: reply_json(404, {"error": {"code": 404, "message": "Session not found."}})
        with self.assertRaises(NotFoundError):
            self.client().sessions.retrieve("nope")

        self.server.handler = lambda request: reply_json(400, {"error": {"code": "invalid_body", "message": "bad"}})
        with self.assertRaises(BadRequestError) as bad:
            self.client().sessions.tags.set("s1", [])
        self.assertEqual(bad.exception.code, "invalid_body")

    def test_rate_limit_versus_concurrency_limit(self) -> None:
        self.server.handler = lambda request: reply_json(
            429, {"error": {"code": 429, "message": "Too many requests."}}, {"Retry-After": "7"}
        )
        with self.assertRaises(RateLimitError) as limited:
            self.client(max_retries=0).sessions.create()
        self.assertEqual(limited.exception.retry_after, 7)
        self.assertEqual(limited.exception.status, 429)

        self.server.seen.clear()
        self.server.handler = lambda request: reply_json(429, {"error": {"code": 429, "message": "Too many sessions."}})
        with self.assertRaises(ConcurrencyLimitError) as busy:
            self.client().sessions.create()
        self.assertNotIsInstance(busy.exception, RateLimitError)
        self.assertEqual(busy.exception.status, 429)
        # A concurrency limit is never retried.
        self.assertEqual(len(self.server.seen), 1)
        self.assertEqual(self.sleeps, [])

    def test_parse_retry_after(self) -> None:
        self.assertEqual(parse_retry_after("3"), 3)
        self.assertIsNone(parse_retry_after(None))
        self.assertIsNone(parse_retry_after("soon"))
        now = 1893456000.0  # 2030-01-01T00:00:00Z
        self.assertEqual(parse_retry_after("Tue, 01 Jan 2030 00:00:10 GMT", now), 10)


class RetryTests(ClientTestCase):
    def test_retries_rate_limited_requests_for_any_method(self) -> None:
        calls = {"count": 0}

        def handler(request: Seen) -> Reply:
            calls["count"] += 1
            if calls["count"] == 1:
                return reply_json(429, {"error": {"code": 429, "message": "Slow down."}}, {"Retry-After": "2"})
            return reply_json(200, {"data": {"id": "s2"}})

        self.server.handler = handler
        self.assertEqual(self.client().sessions.create()["id"], "s2")
        self.assertEqual(calls["count"], 2)
        self.assertEqual(self.sleeps, [2])

    def test_retries_5xx_for_idempotent_methods_only(self) -> None:
        calls = {"count": 0}

        def flaky(request: Seen) -> Reply:
            calls["count"] += 1
            if calls["count"] < 3:
                return reply_json(503, {"error": {"code": 503, "message": "Unavailable."}})
            return reply_json(200, {"data": {"count": 0, "items": []}})

        self.server.handler = flaky
        self.assertEqual(self.client().profiles.list()["count"], 0)
        self.assertEqual(calls["count"], 3)
        self.assertEqual(len(self.sleeps), 2)
        self.assertLess(self.sleeps[0], self.sleeps[1] * 1.01 + 1)

        self.server.seen.clear()
        self.server.handler = lambda request: reply_json(500, {"error": {"code": 500, "message": "Boom."}})
        with self.assertRaises(ServerError):
            self.client().sessions.create()
        self.assertEqual(len(self.server.seen), 1)

        self.server.seen.clear()
        with self.assertRaises(ServerError):
            self.client(max_retries=1).profiles.list()
        self.assertEqual(len(self.server.seen), 2)

    def test_timeout(self) -> None:
        def slow(request: Seen) -> Reply:
            time.sleep(0.6)
            return reply_json(200, {"data": {}})

        self.server.handler = slow
        with self.assertRaises(APITimeoutError) as caught:
            self.client(timeout=0.1, max_retries=0).profiles.list()
        self.assertIsInstance(caught.exception, APIConnectionError)
        self.assertEqual(caught.exception.status, 0)

    def test_unreachable_server(self) -> None:
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        with self.assertRaises(APIConnectionError):
            Bonnie(api_key="k", base_url="http://127.0.0.1:%d" % port, max_retries=0).health()

    def test_with_options_copies_the_client(self) -> None:
        bonnie = self.client()
        quick = bonnie.with_options(timeout=1.5, max_retries=0)
        self.assertEqual(quick.http.timeout, 1.5)
        self.assertEqual(quick.http.max_retries, 0)
        self.assertEqual(quick.base_url, bonnie.base_url)
        self.assertEqual(quick.api_key, "test-key")


class WebhookSignatureTests(unittest.TestCase):
    SECRET = "whsec_test_secret"
    BODY = json.dumps({"event_type": "session.ready", "data": {"session_id": "abc"}})
    T = 1800000000

    def header(self, timestamp: int, body: str, secret: Optional[str] = None) -> str:
        mac = hmac.new((secret or self.SECRET).encode(), ("%d.%s" % (timestamp, body)).encode(), hashlib.sha256)
        return "t=%d,v1=%s" % (timestamp, mac.hexdigest())

    def test_accepts_a_valid_signature(self) -> None:
        header = self.header(self.T, self.BODY)
        self.assertTrue(verify_webhook_signature(self.SECRET, self.BODY, header, 300, now=self.T + 10))
        self.assertTrue(verify_webhook_signature(self.SECRET, self.BODY.encode(), header, 300, now=self.T - 299))

    def test_matches_sign_webhook_payload(self) -> None:
        self.assertEqual(sign_webhook_payload(self.SECRET, self.BODY, self.T), self.header(self.T, self.BODY))
        self.assertTrue(verify_webhook_signature(self.SECRET, self.BODY, sign_webhook_payload(self.SECRET, self.BODY)))

    def test_rejects_tampering_wrong_secret_and_stale_timestamps(self) -> None:
        header = self.header(self.T, self.BODY)
        self.assertFalse(verify_webhook_signature(self.SECRET, self.BODY + " ", header, 300, now=self.T))
        self.assertFalse(verify_webhook_signature("other", self.BODY, header, 300, now=self.T))
        self.assertFalse(verify_webhook_signature(self.SECRET, self.BODY, header, 300, now=self.T + 301))
        self.assertTrue(verify_webhook_signature(self.SECRET, self.BODY, header, 1000, now=self.T + 301))

    def test_rejects_malformed_headers(self) -> None:
        for bad in ["", "v1=abc", "t=%d" % self.T, "t=%d,v1=zz" % self.T, "t=abc,v1=" + "a" * 64, None]:
            self.assertFalse(verify_webhook_signature(self.SECRET, self.BODY, bad, 300, now=self.T))

    def test_accepts_any_of_several_signatures(self) -> None:
        current = self.header(self.T, self.BODY).split(",")
        old = self.header(self.T, self.BODY, "old-secret").split(",")[1]
        header = ",".join([current[0], old, current[1]])
        self.assertTrue(verify_webhook_signature(self.SECRET, self.BODY, header, 300, now=self.T))


if __name__ == "__main__":
    unittest.main()
