"""Runs the example programs in ``examples/python``.

The webhook example tests itself and needs nothing. The others need a running
platform (``BONNIE_E2E=1``, see ``test_platform.py``); the Playwright example
also needs the ``playwright`` package.
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import List

from bonnie import Bonnie

ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = ROOT / "examples" / "python"
E2E = os.environ.get("BONNIE_E2E") == "1"
TARGET = os.environ.get("BONNIE_TEST_TARGET", "")


def run_example(name: str, *args: str, timeout: float = 180.0) -> "subprocess.CompletedProcess[str]":
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([str(ROOT / "sdks" / "python"), env.get("PYTHONPATH", "")]).rstrip(os.pathsep)
    command: List[str] = [sys.executable, str(EXAMPLES / name), *args]
    return subprocess.run(command, env=env, capture_output=True, text=True, timeout=timeout)


class ExamplesTest(unittest.TestCase):
    def test_every_example_compiles(self) -> None:
        for path in sorted(EXAMPLES.glob("*.py")):
            compile(path.read_text(encoding="utf-8"), str(path), "exec")

    def test_webhook_receiver_self_test(self) -> None:
        result = run_example("webhook_receiver.py", "--self-test")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("HTTP 204", result.stdout)
        self.assertIn("HTTP 401", result.stdout)

    @unittest.skipUnless(E2E, "needs a running platform (BONNIE_E2E=1)")
    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs the playwright package")
    def test_session_playwright(self) -> None:
        result = run_example("session_playwright.py", TARGET)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Title:", result.stdout)
        self.assertIn("Session ended.", result.stdout)

    @unittest.skipUnless(E2E, "needs a running platform (BONNIE_E2E=1)")
    def test_scheduled_task_once(self) -> None:
        bonnie = Bonnie()
        definition = {"steps": [{"action": "navigate", "url": TARGET}]}
        task = bonnie.tasks.create("python-example-task", definition=definition)
        task_id = task.get("id") or task.get("task_id")
        try:
            bonnie.tasks.deploy(str(task_id))
            result = run_example("scheduled_task.py", str(task_id), "1", "greeting=hello", "--once")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("run ", result.stdout + result.stderr)
        finally:
            bonnie.tasks.delete(str(task_id))


if __name__ == "__main__":
    unittest.main()
