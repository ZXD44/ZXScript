# Studio launch-ownership tests (run: python bridge/tests/test_studio_ownership.py).
#
# Guards the "stop closes Studio" rule. The dangerous case is not a missing
# marker - it is a marker that went STALE: ZXScript launches Studio, the user
# closes it and reopens it from the desktop, then presses stop. Closing that
# Studio would throw away the place the user had open, so the decision compares
# the running process's start time with the marker instead of trusting the
# marker alone.
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from bridge.studio_watcher import (  # noqa: E402
    STUDIO_LAUNCH_EARLY_S,
    STUDIO_LAUNCH_LATE_S,
    STUDIO_MARKER_MAX_AGE_S,
    should_close_studio,
)

BASE = 1_700_000_000
failures = 0


def chk(name, got, want):
    global failures
    ok = got == want
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else f"  -> got {got}, want {want}"))
    if not ok:
        failures += 1


# ── Our launch: Studio appears shortly after the marker ─────────────────────
chk("our launch (Studio 5s after marker)", should_close_studio(BASE, BASE + 5, now=BASE + 60), True)
chk("our launch, Studio clock a bit behind", should_close_studio(BASE, BASE - 10, now=BASE + 60), True)
chk("slow Bloxstrap hand-off (170s)", should_close_studio(BASE, BASE + 170, now=BASE + 200), True)
chk("edge of the window (exactly +180s)", should_close_studio(BASE, BASE + STUDIO_LAUNCH_LATE_S, now=BASE + 300), True)

# ── Not ours: the user reopened Studio themselves ───────────────────────────
chk("reopened by hand 10 min later", should_close_studio(BASE, BASE + 600, now=BASE + 700), False)
chk("1s past the launch window", should_close_studio(BASE, BASE + STUDIO_LAUNCH_LATE_S + 1, now=BASE + 400), False)
chk("started too early to be ours", should_close_studio(BASE, BASE - STUDIO_LAUNCH_EARLY_S - 1, now=BASE + 60), False)

# ── Nothing to act on ───────────────────────────────────────────────────────
chk("no marker at all", should_close_studio(0, BASE, now=BASE), False)
chk("marker without a timestamp", should_close_studio(None, BASE, now=BASE), False)
chk("Studio already closed", should_close_studio(BASE, None, now=BASE + 30), False)
chk("stale marker from 13h ago", should_close_studio(BASE, BASE + 5, now=BASE + STUDIO_MARKER_MAX_AGE_S + 60), False)

print("\n" + ("All studio ownership checks passed" if not failures else f"{failures} check(s) FAILED"))
sys.exit(1 if failures else 0)
