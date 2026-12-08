"""Eurostar Snap watcher.

Reads the public Snap search page for each watched route, finds which dates have
Snap tickets, and pushes an ntfy alert when a watched date opens, changes price
or sells out. Read only: it never books anything.

Watches are added through the web page (worker/worker.js), which stores them in
watches.json in this repo. The file holds first names, routes and dates only. Alert
channels are derived from TOPIC_SECRET, so they stay private even in a public repo.

State (what was seen last run) lives in state.json, carried between runs by the
GitHub Actions cache.
"""

import hashlib
import hmac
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


class Browser:
    """One headless Chromium for the whole run. It is left as it is: it reports
    itself as headless and nothing hides that it is automated. If Eurostar does
    not serve the Snap page to it, the run stops and says so."""

    page = None

    @classmethod
    def start(cls):
        from playwright.sync_api import sync_playwright
        cls._pw = sync_playwright().start()
        cls._browser = cls._pw.chromium.launch(headless=True)
        cls.page = cls._browser.new_page(locale="en-GB")

    @classmethod
    def stop(cls):
        if cls.page:
            cls._browser.close()
            cls._pw.stop()
            cls.page = None


def fetch_props(origin, destination, adults, date):
    url = f"{SITE}?adult={adults}&origin={origin}&destination={destination}&outbound={date}"
    if Browser.page is None:
        Browser.start()
    page, last = Browser.page, None
    for attempt in range(2):
        try:
            resp = page.goto(url, wait_until="domcontentloaded", timeout=45000)
            if resp is not None and resp.status in (403, 405, 429):
                raise Blocked(f"HTTP {resp.status} from Eurostar")
            # Give the page time to load normally (including any check it runs itself).
            page.wait_for_selector("script#__NEXT_DATA__", state="attached", timeout=25000)
            raw = page.eval_on_selector("script#__NEXT_DATA__", "el => el.textContent")
            time.sleep(PAUSE_SECONDS)
            return json.loads(raw)["props"]["pageProps"], url
        except Blocked:
            raise
        except Exception as e:  # timeout, network error
            last = e
            time.sleep(5)
    title = ""
    try:
        title = page.title()
    except Exception:
        pass
    raise Blocked(f"Snap page did not load for the browser (page title: '{title}'; {type(last).__name__})")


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
    """Watches come from watches.json in this repo, written by the Worker.
    WATCHES (a JSON list) is still accepted for local testing."""
    if os.environ.get("WATCHES"):
        return json.loads(os.environ["WATCHES"])
    return load_json("watches.json", {"watches": []}).get("watches", [])


def topic_for(watch):
    """Each person's ntfy channel, derived from their watch id and TOPIC_SECRET.
    Never stored, so watches.json can be public. Must match topicFor() in worker.js."""
    if watch.get("ntfy"):
        return watch["ntfy"]
    secret = os.environ.get("TOPIC_SECRET")
    if not secret:
        raise RuntimeError("TOPIC_SECRET is not set")
    return "snap-" + hmac.new(secret.encode(), watch["id"].encode(), hashlib.sha256).hexdigest()[:16]


# ---------- per-run Eurostar reads, shared by every watch ----------

MAX_DETAIL_LOADS = 40  # cap on per-date page loads per run, to stay gentle
DETAIL_MAX_AGE = 60 * 60  # reuse a date's details for up to an hour if its calendar price is unchanged


class Reader:
    """Loads each route calendar once per run. Loads a date page only when that
    date's calendar price has changed or its saved details are over an hour old."""

    def __init__(self, cache=None):
        self.calendars, self.details, self.detail_loads = {}, {}, 0
        self.cache = cache if cache is not None else {}  # carried between runs in state.json
        self.now = time.time()

    def calendar(self, o, d, adults, tomorrow):
        key = (o, d, adults)
        if key not in self.calendars:
            props, _ = fetch_props(o, d, adults, tomorrow)
            self.calendars[key] = open_dates(props)
        return self.calendars[key]

    def slots(self, o, d, adults, date):
        """Slots for one date, or None if the per-run page cap is reached."""
        key = (o, d, adults, date)
        if key in self.details:
            return self.details[key]
        cal_price = self.calendars.get((o, d, adults), {}).get(date)
        ck = f"{o}|{d}|{adults}|{date}"
        hit = self.cache.get(ck)
        if hit and hit["price"] == cal_price and self.now - hit["at"] < DETAIL_MAX_AGE:
            self.details[key] = hit["slots"]
            return hit["slots"]
        if self.detail_loads >= MAX_DETAIL_LOADS:
            return hit["slots"] if hit else None
        self.detail_loads += 1
        props, _ = fetch_props(o, d, adults, date)
        slots = slots_for(props)
        self.details[key] = slots
        self.cache[ck] = {"price": cal_price, "at": self.now, "slots": slots}
        return slots

    def keep_cache(self):
        """Drop saved details for dates that are no longer on sale."""
        live = {f"{o}|{d}|{a}|{date}" for (o, d, a), cal in self.calendars.items() for date in cal}
        return {k: v for k, v in self.cache.items() if k in live}

    def url(self, o, d, adults, date):
        return f"{SITE}?adult={adults}&origin={o}&destination={d}&outbound={date}"


def slot_part(slot):
    """'am' or 'pm', from the slot's window (London splits at 13:00, elsewhere 14:00)."""
    return "am" if slot["window"][-5:] <= "14:00" else "pm"


def matching(slots, want, max_price=None):
    # A fallback slot ("any") has no time detail, so it can't be ruled out by time of day.
    out = [s for s in slots if want in (None, "any") or s["window"] == "any" or slot_part(s) == want]
    if max_price:
        out = [s for s in out if isinstance(s["total"], (int, float)) and s["total"] <= max_price]
    return sorted(out, key=lambda s: s["total"] if isinstance(s["total"], (int, float)) else 1e9)


def fallback_slot(cal_price, adults):
    """Used when the page cap is hit: calendar price only, no train detail."""
    total = cal_price * adults if isinstance(cal_price, (int, float)) else None
    return {"window": "any", "train": None, "departs": None, "arrives": None,
            "total": total, "per_adult": cal_price, "seats": None}


def leg_kind(leg):
    return leg.get("type", "dates")


def prio(leg, loud=True):
    if not loud:
        return "low"
    return "urgent" if leg.get("urgent", True) else "default"


def check_dates_leg(w, leg, n, reader, prev, new, today, tomorrow):
    check_one_direction(w, leg, n, leg["from"], leg["to"], reader, prev, new, today, tomorrow)
    if leg.get("both"):
        check_one_direction(w, leg, f"{n}r", leg["to"], leg["from"], reader, prev, new, today, tomorrow)


def check_one_direction(w, leg, n, frm, to, reader, prev, new, today, tomorrow):
    o, d, adults = code(frm), code(to), int(leg.get("adults", 1))
    route = f"{frm.title()} to {to.title()}"
    cal = reader.calendar(o, d, adults, tomorrow)
    want, cap = leg.get("slot", "any"), leg.get("maxPrice")
    price_mode = leg.get("priceAlerts", "both")  # both | drops | off
    for date in leg["dates"]:
        if date < today:
            continue
        sid = f"{w.get('id', w['name'])}|{n}|{o}|{d}|{adults}|{date}"
        was = prev.get(sid) or {}
        good = []
        if date in cal:
            slots = reader.slots(o, d, adults, date)
            if slots is None:
                slots = [fallback_slot(cal[date], adults)]
            good = matching(slots, want, cap)
        if not good:
            if was:
                notify(topic_for(w), f"Gone: {route} {date}",
                       "Nothing matching your filters is on sale for this date any more.",
                       priority=prio(leg, False), tags="x")
            continue
        new[sid] = {s["window"]: s["total"] for s in good}
        url = reader.url(o, d, adults, date)
        opened = [s for s in good if s["window"] not in was]
        num = lambda x: isinstance(x, (int, float))
        moved = [s for s in good if s["window"] in was and num(s["total"]) and num(was[s["window"]])
                 and abs(s["total"] - was[s["window"]]) > 0.5]
        if price_mode == "drops":
            moved = [s for s in moved if s["total"] < was[s["window"]]]
        elif price_mode == "off":
            moved = []
        party = f"{adults} adult{'s' * (adults > 1)}"
        if opened:
            notify(topic_for(w), f"OPEN: {route} {date} ({party})",
                   "\n".join(describe(s) for s in opened) + "\nTap to book on Snap.",
                   url=url, priority=prio(leg), tags="rotating_light,train")
        elif moved:
            down = all(s["total"] < was[s["window"]] for s in moved)
            up = all(s["total"] > was[s["window"]] for s in moved)
            verb = "Cheaper" if down else "Pricier" if up else "Price change"
            notify(topic_for(w), f"{verb}: {route} {date}",
                   "\n".join(describe(s) + f" (was {money(was[s['window']])})" for s in moved),
                   url=url, priority=prio(leg, False), tags="chart_with_downwards_trend" if down else "chart_with_upwards_trend")


def check_trip_leg(w, leg, n, reader, prev, new, today, tomorrow):
    o, d, adults = code(leg["from"]), code(leg["to"]), int(leg.get("adults", 1))
    trip_name = f"{leg['from'].title()} to {leg['to'].title()} and back"
    out_cal = reader.calendar(o, d, adults, tomorrow)
    back_cal = reader.calendar(d, o, adults, tomorrow)
    start, end = max(leg["start"], today), leg["end"]
    lo, hi = int(leg.get("minNights", 1)), int(leg.get("maxNights", 7))
    cap = leg.get("maxPrice")

    # Pair open dates by calendar price first, so only the best few need date-page loads.
    pairs = []
    for out_d, out_p in out_cal.items():
        if not (start <= out_d <= end):
            continue
        od = datetime.fromisoformat(out_d)
        for nights in range(lo, hi + 1):
            back_d = (od + timedelta(days=nights)).date().isoformat()
            if back_d > end or back_d not in back_cal:
                continue
            est = (out_p or 0) * adults + (back_cal[back_d] or 0) * adults
            if not cap or est <= cap:
                pairs.append((est, out_d, back_d, nights))
    pairs.sort()

    found = []
    for est, out_d, back_d, nights in pairs[:6]:
        out_s = reader.slots(o, d, adults, out_d)
        back_s = reader.slots(d, o, adults, back_d)
        out_s = matching(out_s if out_s is not None else [fallback_slot(out_cal[out_d], adults)], leg.get("outSlot", "any"))
        back_s = matching(back_s if back_s is not None else [fallback_slot(back_cal[back_d], adults)], leg.get("backSlot", "any"))
        if not out_s or not back_s:
            continue
        total = (out_s[0]["total"] or 0) + (back_s[0]["total"] or 0)
        if cap and total > cap:
            continue
        found.append((total, out_d, back_d, nights, out_s[0], back_s[0]))
    found.sort(key=lambda x: x[0])

    sid = f"{w.get('id', w['name'])}|{n}|trip"
    was = set(prev.get(sid) or [])
    keys = {f"{f[1]}>{f[2]}" for f in found}
    if keys:
        new[sid] = sorted(keys | was & keys)
    fresh = [f for f in found if f"{f[1]}>{f[2]}" not in was]
    party = f"{adults} adult{'s' * (adults > 1)}"
    if fresh:
        lines = []
        for total, out_d, back_d, nights, so, sb in fresh[:3]:
            lines.append(f"{out_d} to {back_d} ({nights} night{'s' * (nights > 1)}): {money(total)} total")
            lines.append(f"  Out: {describe(so)}")
            lines.append(f"  Back: {describe(sb)}")
        more = f"\n+{len(fresh) - 3} more combinations" if len(fresh) > 3 else ""
        notify(topic_for(w), f"TRIP OPEN: {trip_name} ({party})",
               "\n".join(lines) + more + "\nBook both legs on Snap. Tap for the outbound.",
               url=reader.url(o, d, adults, fresh[0][1]), priority=prio(leg), tags="rotating_light,train")
    elif was and not keys:
        notify(topic_for(w), f"Trip gone: {trip_name}",
               "No matching outbound and return pair is on sale any more.", priority=prio(leg, False), tags="x")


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

    reader, new = Reader(state.get("details", {})), {}
    try:
        for w in watches:
            for n, leg in enumerate(w["legs"]):
                if leg_kind(leg) == "trip":
                    check_trip_leg(w, leg, n, reader, state["seen"], new, today, tomorrow)
                else:
                    check_dates_leg(w, leg, n, reader, state["seen"], new, today, tomorrow)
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
        json.dump({"seen": new, "fails": 0, "details": reader.keep_cache()}, f)
    for (o, d, a), cal in reader.calendars.items():
        print(f"{o}->{d} x{a}: {len(cal)} open date(s)")
    print(f"Date pages loaded: {reader.detail_loads}")
    return 0


if __name__ == "__main__":
    try:
        code_ = main()
    finally:
        Browser.stop()
    sys.exit(code_)
