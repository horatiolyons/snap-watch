"""Eurostar Snap watcher.

Reads the public Snap search page for each watched route, finds which dates have
Snap tickets, and pushes an ntfy alert when a watched date opens, changes price
or sells out. Read only: it never books anything.

Watches are added through the web page (worker/worker.js), which stores them in
watches.json in a private data repo. This script reads that file each run, so dates
and alert channels stay private even though this repo is public.

State (what was seen last run) lives in state.json, carried between runs by the
GitHub Actions cache.
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

SITE = "https://snap.eurostar.com/uk-en/search"
STATE_FILE = "state.json"
PAUSE_SECONDS = 3  # gap between page loads, to stay gentle on Eurostar
FAIL_ALERT_AFTER = 4  # consecutive failed runs before the admin is told
USER_AGENT = os.environ.get(
    "SNAP_UA", "snap-watch/1.0 (personal ticket alert; github.com/horatiolyons/snap-watch)"
)

STATIONS = {
    "london": "7015400",
    "paris": "8727100",
    "brussels": "8814001",
    "lille": "8722326",
    "amsterdam": "8400058",
    "rotterdam": "8400530",
    "cologne": "8015458",
}


class Blocked(Exception):
    """Eurostar served something other than a normal Snap page."""


def code(name):
    key = name.strip().lower()
    if key in STATIONS:
        return STATIONS[key]
    if key.isdigit():
        return key
    raise ValueError(f"Unknown station '{name}'. Use one of: {', '.join(STATIONS)}")


def fetch_props(origin, destination, adults, date):
    url = f"{SITE}?adult={adults}&origin={origin}&destination={destination}&outbound={date}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "en-GB"})
    last = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                html = resp.read().decode("utf-8", "replace")
            break
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (403, 405, 429):
                raise Blocked(f"HTTP {e.code} from Eurostar") from e
        except (urllib.error.URLError, TimeoutError) as e:
            last = e
        time.sleep(5 * (attempt + 1))
    else:
        raise RuntimeError(f"Could not load {url}: {last}")
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        raise Blocked("Page had no Snap data (likely a bot-check page or a site redesign)")
    time.sleep(PAUSE_SECONDS)
    return json.loads(m.group(1))["props"]["pageProps"], url


def open_dates(props):
    fares = (props.get("cheapestFares") or {}).get("outboundCheapestFares") or []
    return {f["date"]: f.get("price") for f in fares if f.get("date")}


def slots_for(props):
    out = []
    for s in props.get("outboundTimeSlots") or []:
        fare = s.get("fare")
        if not fare:
            continue
        win = s.get("departureWindow") or {}
        legs = fare.get("legs") or []
        prices = fare.get("prices") or {}
        out.append(
            {
                "window": f"{win.get('earliest', '')[-5:]}-{win.get('latest', '')[-5:]}",
                "train": legs[0].get("serviceName") if legs else None,
                "departs": (legs[0].get("timing") or {}).get("departureTime") if legs else None,
                "arrives": (legs[-1].get("timing") or {}).get("arrivalTime") if legs else None,
                "total": prices.get("total"),
                "per_adult": prices.get("adult"),
                "seats": fare.get("seats"),
            }
        )
    return out


def notify(topic, title, body, url=None, priority="default", tags="train"):
    if not topic:
        return
    headers = {"Title": title.encode("utf-8"), "Priority": priority, "Tags": tags}
    if url:
        headers["Click"] = url
    req = urllib.request.Request(f"https://ntfy.sh/{topic}", data=body.encode("utf-8"), headers=headers)
    try:
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as e:  # an alert failing should not stop the other watches
        print(f"::warning::ntfy push to a topic failed: {e}")


def money(x):
    return f"£{x:g}" if isinstance(x, (int, float)) else "?"


def describe(slot):
    bits = [f"{slot['window']} slot"]
    if slot["departs"]:
        bits.append(f"train {slot['train']} dep {slot['departs']}, arr {slot['arrives']}")
    bits.append(f"{money(slot['total'])} total")
    if slot["seats"] is not None:
        bits.append(f"{slot['seats']} seats left")
    return ", ".join(bits)


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def load_watches():
    """Watches come from watches.json in the private data repo, written by the Worker.
    WATCHES (a JSON list) is still accepted for local testing."""
    if os.environ.get("WATCHES"):
        return json.loads(os.environ["WATCHES"])
    repo, token = os.environ["DATA_REPO"], os.environ["DATA_TOKEN"]
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/contents/watches.json",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github.raw+json",
                 "User-Agent": "snap-watch"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.load(resp).get("watches", [])
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return []  # nobody has signed up yet
        raise


def main():
    watches = load_watches()
    if not watches:
        print("No watches yet.")
        return 0
    admin = os.environ.get("ADMIN_TOPIC")  # the owner's channel for health alerts; never a user's
    state = load_json(STATE_FILE, {"seen": {}, "fails": 0})
    tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).date().isoformat()
    today = datetime.now(timezone.utc).date().isoformat()

    if os.environ.get("TEST_ALERT") == "true":
        notify(admin, "snap-watch test", f"Alerts reach the owner's phone. {len(watches)} watch(es) on file.")
        print("Test alert sent to the admin topic.")
        return 0

    # One page load per route and party size gives every open date on that route.
    calendars, new_seen, summary = {}, {}, []
    try:
        for w in watches:
            for leg in w["legs"]:
                key = (code(leg["from"]), code(leg["to"]), int(leg.get("adults", 1)))
                if key not in calendars:
                    props, _ = fetch_props(*key, tomorrow)
                    calendars[key] = open_dates(props)
                    summary.append(f"{leg['from']}->{leg['to']} x{key[2]}: {sorted(calendars[key]) or 'nothing'}")

        for w in watches:
            for leg in w["legs"]:
                o, d, adults = code(leg["from"]), code(leg["to"]), int(leg.get("adults", 1))
                route = f"{leg['from'].title()} to {leg['to'].title()}"
                for date in leg["dates"]:
                    if date < today:
                        continue
                    sid = f"{w.get('id', w['name'])}|{o}|{d}|{adults}|{date}"
                    was = state["seen"].get(sid)
                    if date not in calendars[(o, d, adults)]:
                        if was:
                            notify(w.get("ntfy"), f"Gone: {route} {date}",
                                   f"Snap tickets for {date} are no longer on sale.", tags="x")
                        continue
                    props, url = fetch_props(o, d, adults, date)
                    slots = slots_for(props)
                    now = {s["window"]: s["total"] for s in slots}
                    new_seen[sid] = now
                    opened = [s for s in slots if s["window"] not in (was or {})]
                    repriced = [s for s in slots if was and s["window"] in was and was[s["window"]] != s["total"]]
                    if opened:
                        notify(w.get("ntfy"), f"OPEN: {route} {date} ({adults} adult{'s' * (adults > 1)})",
                               "\n".join(describe(s) for s in opened) + "\nTap to book on Snap.",
                               url=url, priority="urgent", tags="rotating_light,train")
                    elif repriced:
                        notify(w.get("ntfy"), f"Price change: {route} {date}",
                               "\n".join(describe(s) for s in repriced), url=url)
    except Blocked as e:
        state["fails"] = state.get("fails", 0) + 1
        print(f"::error::{e}")
        if state["fails"] == FAIL_ALERT_AFTER:
            notify(admin, "snap-watch is being blocked",
                   f"{e}. {FAIL_ALERT_AFTER} runs in a row have failed. The watcher has not been changed to get round this.",
                   priority="high", tags="warning")
        with open(STATE_FILE, "w") as f:
            json.dump(state, f)
        return 1

    if state.get("fails", 0) >= FAIL_ALERT_AFTER:
        notify(admin, "snap-watch is working again", "Eurostar pages are loading normally.")
    with open(STATE_FILE, "w") as f:
        json.dump({"seen": new_seen, "fails": 0}, f)
    print("\n".join(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
