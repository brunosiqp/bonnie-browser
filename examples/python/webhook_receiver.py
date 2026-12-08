"""Receives webhook deliveries and rejects any whose signature does not verify.

    BONNIE_WEBHOOK_SECRET=... python webhook_receiver.py [port]
    python webhook_receiver.py --self-test     signs a sample delivery and posts it to itself

The secret is shown once, when the webhook is registered. Standard library
only; run it with ``PYTHONPATH=../../sdks/python``.
"""

import json
import os
import sys
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

from bonnie import WEBHOOK_SIGNATURE_HEADER, sign_webhook_payload, verify_webhook_signature

SELF_TEST = "--self-test" in sys.argv[1:]
SECRET = os.environ.get("BONNIE_WEBHOOK_SECRET") or ("self-test-secret" if SELF_TEST else "")


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 (name required by the base class)
        # Verify the bytes exactly as received: parsing and re-encoding JSON would change them.
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        if not verify_webhook_signature(SECRET, raw, self.headers.get(WEBHOOK_SIGNATURE_HEADER)):
            print("Rejected a delivery with a missing, stale or wrong signature.", file=sys.stderr)
            self._answer(401)
            return
        try:
            event = json.loads(raw)
        except ValueError:
            self._answer(400)
            return
        print("Verified event: %s" % (event.get("type") or event.get("event_type") or "unknown"))
        # Answer quickly; do slow work after responding so the delivery is not retried.
        self._answer(204)

    def _answer(self, status: int) -> None:
        self.send_response(status)
        self.send_header("content-length", "0")
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        pass


def post(address: str, body: bytes, signature: str) -> int:
    request = urllib.request.Request(
        address,
        data=body,
        method="POST",
        headers={"content-type": "application/json", WEBHOOK_SIGNATURE_HEADER: signature},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def self_test(server: HTTPServer) -> int:
    address = "http://127.0.0.1:%d/" % server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    body = json.dumps({"type": "session.completed", "data": {"session_id": "example"}}).encode("utf-8")
    good = post(address, body, sign_webhook_payload(SECRET, body))
    bad = post(address, body, sign_webhook_payload("another-secret", body))
    server.shutdown()
    print("Signed with the right secret: HTTP %d. Signed with a wrong one: HTTP %d." % (good, bad))
    return 0 if (good, bad) == (204, 401) else 1


def main() -> None:
    if not SECRET:
        sys.exit("Set BONNIE_WEBHOOK_SECRET to the signing secret of the webhook.")
    ports = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    server = HTTPServer(("127.0.0.1", 0 if SELF_TEST else int(ports[0]) if ports else 8787), Receiver)
    print("Listening on http://127.0.0.1:%d/" % server.server_address[1])
    if SELF_TEST:
        sys.exit(self_test(server))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
