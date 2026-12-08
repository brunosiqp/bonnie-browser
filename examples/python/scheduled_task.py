"""Runs a stored task on a fixed interval and prints the outcome of each run.

    BONNIE_API_KEY=... python scheduled_task.py <task-id> [minutes] [key=value...] [--once]

Stop it with Ctrl+C. For schedules that must survive a restart, start this
script from the scheduler of the operating system instead and pass --once.
Standard library only; run it with ``PYTHONPATH=../../sdks/python``.
"""

import os
import sys
import time
from datetime import datetime, timezone

from bonnie import Bonnie, BonnieError, NotFoundError


def run_once(bonnie: Bonnie, task_id: str, inputs: dict) -> None:
    started_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    try:
        # ``sync`` waits for the run, which can take minutes.
        run = bonnie.tasks.v2.run(task_id, inputs, sync=True)
    except NotFoundError as error:
        sys.exit("%s %s Check the task id, and that this platform provides stored tasks." % (started_at, error))
    except BonnieError as error:
        # A busy platform or a network hiccup is retried at the next tick.
        print("%s run failed: %s" % (started_at, error), file=sys.stderr)
        return
    detail = run.get("result") if run.get("status") == "success" else run.get("error")
    print("%s run %s: %s %s" % (started_at, run.get("run_id"), run.get("status"), "" if detail is None else detail))


def main() -> None:
    args = [arg for arg in sys.argv[1:] if arg != "--once"]
    once = "--once" in sys.argv[1:]
    if not args:
        sys.exit("Usage: python scheduled_task.py <task-id> [minutes] [key=value...] [--once]")
    task_id = args[0]
    try:
        minutes = float(args[1]) if len(args) > 1 else 60.0
    except ValueError:
        minutes = 0.0
    if minutes <= 0:
        sys.exit("The interval must be a positive number of minutes.")
    inputs = dict(pair.partition("=")[::2] for pair in args[2:])

    # A synchronous run can outlast the default request timeout.
    bonnie = Bonnie(base_url=os.environ.get("BONNIE_API_URL"), timeout=15 * 60)
    try:
        while True:
            run_once(bonnie, task_id, inputs)
            if once:
                return
            print("Next run in %g minute(s)." % minutes)
            time.sleep(minutes * 60)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
