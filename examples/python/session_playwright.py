"""Starts a browser session, drives it with Playwright over CDP and ends it.

    pip install playwright
    BONNIE_API_KEY=... python session_playwright.py [url]

Run it from this directory with the client on the path, for example
``PYTHONPATH=../../sdks/python``.
"""

import os
import sys

from playwright.sync_api import sync_playwright

from bonnie import Bonnie


def main() -> None:
    target = sys.argv[1] if len(sys.argv) > 1 else "https://example.com"
    bonnie = Bonnie(base_url=os.environ.get("BONNIE_API_URL"))

    session = bonnie.sessions.create(browser={"headless": {"active": True}})
    print("Session %s started. Watch it at %s" % (session["id"], session["live_view_url"]))

    try:
        with sync_playwright() as playwright:
            # The CDP URL carries a session token, so the API key never leaves this process.
            browser = playwright.chromium.connect_over_cdp(session["cdp_url"])
            context = browser.contexts[0] if browser.contexts else browser.new_context()
            page = context.pages[0] if context.pages else context.new_page()

            page.goto(target)
            print("Title: %s" % page.title())
            print("Links on the page: %d" % page.locator("a").count())

            # Disconnects only; the session keeps running until it is ended below.
            browser.close()
    finally:
        bonnie.sessions.delete(session["id"])
        print("Session ended.")


if __name__ == "__main__":
    main()
