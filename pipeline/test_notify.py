"""Checks that pipeline/notify.py never puts a follower's address or a working link in the run
log or summary, which are public on this repository.  Needs no network or secrets:

    python -m pipeline.test_notify

Runs notify with fake follows and events, captures stdout and the summary file, and fails if a
follower's email address or row token shows up in either.
"""
import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
from pathlib import Path

from . import events, notify

EMAIL = "follower@example.com"
TOKEN = "f00dfacecafe" * 4


def _run(env, dry_run=False):
    """(return code, stdout + summary text) of one notify run on fake data."""
    today = dt.date.today().isoformat()
    events = {"baseline": "2000-01-01", "events": [
        {"id": "CPSES_UNIT1|x|group", "unit": "CPSES_UNIT1", "kind": "group", "title": "moved group",
         "date": today, "seen": today}]}
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        sent = tmp / "notify_sent.json"
        sent.write_text(json.dumps({"started": "2000-01-01", "event_ids": [], "sends": []}))
        follow = tmp / "follow.json"
        follow.write_text(json.dumps({"url": "https://follows.example.workers.dev"}))
        summary = tmp / "summary.md"
        saved = {k: os.environ.get(k) for k in [*env, "GITHUB_STEP_SUMMARY"]}
        orig = (notify.read_json_gz, notify.read_follows, notify.SENT_PATH, notify.FOLLOW_CONFIG)
        try:
            os.environ["GITHUB_STEP_SUMMARY"] = str(summary)
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            notify.read_json_gz = lambda path, default=None: events
            notify.read_follows = lambda token: [(EMAIL, "CPSES_UNIT1", TOKEN)]
            notify.SENT_PATH, notify.FOLLOW_CONFIG = sent, follow
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = notify.run(dry_run=dry_run)
        finally:
            notify.read_json_gz, notify.read_follows, notify.SENT_PATH, notify.FOLLOW_CONFIG = orig
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        text = out.getvalue() + (summary.read_text() if summary.exists() else "")
    return rc, text


def _links():
    """Fleet and plant events, keyed by something with no Unit page, must not link to one, in the
    owner's digest or the Atom feed; a list of failures."""
    fleet = {"id": "fleet:gas_steam|2026-10-09|fuel", "unit": "fleet:gas_steam", "tech": "gas_steam", "kind": "fuel",
             "major": True, "title": "Median offer $28 to $22/MWh", "date": "2026-10-09", "seen": "2026-12-14"}
    plant = {"id": "LGW|2026-10-11|renew_episode", "unit": "LGW", "tech": "wind", "kind": "renew_episode", "major": True,
             "title": "Short episode", "date": "2026-10-11", "seen": "2026-12-14", "units": ["LGW_UNIT1", "LGW_UNIT2"]}
    cc = {"id": "X_CC1_2|2026-10-11|group", "unit": "X_CC1_2", "tech": "combined_cycle", "kind": "group",
          "major": True, "title": "moved group", "date": "2026-10-11", "seen": "2026-12-14"}
    labels = {"LGW_UNIT1": "Logans Gap Wind I U1 (LGW_UNIT1)", "LGW_UNIT2": "Logans Gap Wind I U2 (LGW_UNIT2)"}
    _, digest, _ = notify.build_owner_email("2026-12-14", [fleet, plant, cc], {}, 0, 0, labels)
    feed = events._atom("t", "https://x/", [fleet, plant, cc])
    want = {
        "digest links the fleet to What's changing": "changes.html#tech=gas_steam&amp;kind=fuel&amp;span=all&amp;show=all" in digest,
        "digest names the fleet": "Gas steam fleet" in digest,
        "digest links the plant to its first unit": "unit.html?unit=LGW_UNIT1" in digest,
        "digest names the plant": "Logans Gap Wind I (LGW_UNIT1, LGW_UNIT2)" in digest,
        "digest opens a configuration's train": "unit.html?unit=X_CC1\"" in digest,
        "no unit page for a fleet or plant key in the digest": "unit=fleet" not in digest and "unit=LGW\"" not in digest,
        "feed links the fleet to What's changing": '<link href="' + events.SITE_URL + "changes.html#tech=gas_steam" in feed,
        "feed links the plant to its first unit": '<link href="' + events.SITE_URL + "unit.html?unit=LGW_UNIT1" in feed,
        "feed entry ids unchanged": "<id>" + events.SITE_URL + "unit.html?unit=fleet:gas_steam#fleet:gas_steam/2026-10-09/fuel</id>" in feed,
    }
    return [k for k, ok in want.items() if not ok]


def main():
    cases = {
        "dry run (NOTIFY_DRY_RUN=1)": ({"RESEND_API_KEY": "re_x", "CLOUDFLARE_API_TOKEN": "cf_x", "NOTIFY_DRY_RUN": "1"}, False),
        "dry run (--dry-run)": ({"RESEND_API_KEY": "re_x", "CLOUDFLARE_API_TOKEN": "cf_x", "NOTIFY_DRY_RUN": None}, True),
        "no RESEND_API_KEY": ({"RESEND_API_KEY": None, "CLOUDFLARE_API_TOKEN": "cf_x", "NOTIFY_DRY_RUN": None}, False),
    }
    failed = 0
    for name, (env, dry) in cases.items():
        rc, text = _run(env, dry)
        leaks = [w for w in (EMAIL, TOKEN) if w in text]
        ok = rc == 0 and not leaks
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name}" + (f": log shows {leaks}" if leaks else "") + (f": exit {rc}" if rc else ""))
    for name in _links():
        failed += 1
        print(f"FAIL {name}")
    if "TOKEN" not in _run(cases["dry run (NOTIFY_DRY_RUN=1)"][0])[1]:
        failed += 1
        print("FAIL dry run: the sample email is missing")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
