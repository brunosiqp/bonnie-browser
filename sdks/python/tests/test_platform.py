"""Tests of the client against a running platform.

They run only when ``BONNIE_E2E=1``. ``tools/sdk/with-platform.mjs`` starts a
platform and a local target app and sets ``BONNIE_BASE_URL``, ``BONNIE_API_KEY``
and ``BONNIE_TEST_TARGET``::

    node tools/sdk/with-platform.mjs -- python -m unittest discover -s sdks/python/tests -t sdks/python
"""

from __future__ import annotations

import os
import unittest

from bonnie import AuthenticationError, Bonnie, NotFoundError

E2E = os.environ.get("BONNIE_E2E") == "1"
TARGET = os.environ.get("BONNIE_TEST_TARGET", "")


@unittest.skipUnless(E2E, "needs a running platform (BONNIE_E2E=1)")
class PlatformTest(unittest.TestCase):
    def setUp(self) -> None:
        self.bonnie = Bonnie()

    def test_health_and_openapi(self) -> None:
        self.assertEqual(self.bonnie.health().get("status"), "ok")
        document = self.bonnie.openapi()
        self.assertIn("/v1/sessions", document["paths"])

    def test_wrong_key_is_refused(self) -> None:
        with self.assertRaises(AuthenticationError):
            Bonnie(api_key="not-a-key", max_retries=0).sessions.list()

    def test_unknown_session(self) -> None:
        with self.assertRaises(NotFoundError):
            self.bonnie.sessions.retrieve("missing")

    def test_session_lifecycle(self) -> None:
        session = self.bonnie.sessions.create(browser={"headless": {"active": True}})
        session_id = session["id"]
        try:
            self.assertTrue(session["cdp_url"].startswith("ws"))
            self.assertIn(session_id, session["live_view_url"])
            found = self.bonnie.sessions.retrieve(session_id)
            self.assertEqual(found.get("session_id") or found.get("id"), session_id)

            self.bonnie.sessions.goto(session_id, TARGET)
            pages = self.bonnie.sessions.pages(session_id)
            items = pages if isinstance(pages, list) else pages.get("items") or pages.get("pages") or []
            self.assertTrue(any(TARGET.rstrip("/") in str(page.get("url", "")) for page in items), pages)

            shot = self.bonnie.sessions.screenshot(session_id)
            self.assertEqual(shot.data[:8], b"\x89PNG\r\n\x1a\n")

            self.bonnie.sessions.tags.set(session_id, ["python", "e2e"])
            self.assertEqual(sorted(self.bonnie.sessions.tags.get(session_id)), ["e2e", "python"])

            live = self.bonnie.sessions.tokens.list(session_id)
            self.assertIsInstance(live, list)
            for entry in live:
                self.assertNotIn("token", entry)
        finally:
            self.bonnie.sessions.delete(session_id)

    def test_tools_fetch_webpage(self) -> None:
        text = self.bonnie.tools.fetch_webpage(TARGET)
        self.assertTrue(text)

    def test_profiles_and_webhooks_listing(self) -> None:
        self.bonnie.profiles.list()
        self.assertIsInstance(self.bonnie.webhooks.list(), list)


if __name__ == "__main__":
    unittest.main()
