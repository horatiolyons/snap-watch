// snap-watch extension: checks Eurostar Snap from the user's own Chrome.
//
// Every few minutes it loads the user's watch (from their snap-watch page, using
// the edit link they pasted in), reads each route's Snap calendar, and alerts
// their phone (ntfy) and this computer when something they watch opens, moves in
// price or sells out. It never books anything.
//
// It reads Snap as an ordinary visit from this browser: first a normal request
// with this browser's own session; if Snap answers with its check page, it loads
// the page in a minimised window, reads the result and closes the window.

const SITE = "https://snap.eurostar.com/uk-en/search";
const STATIONS = {
  london: "7015400", paris: "8727100", brussels: "8814001", lille: "8722326",
  amsterdam: "8400058", rotterdam: "8400530", cologne: "8015458",
};
const DEFAULT_INTERVAL = 10; // minutes
const DETAIL_MAX_AGE = 60 * 60 * 1000; // reuse a date's details for an hour if its price is unchanged
const MAX_DETAIL_LOADS = 15; // per check, to stay gentle
const PAUSE_MS = 2000; // between page loads
const TAB_TIMEOUT_MS = 40000;
const FAIL_ALERT_AFTER = 3;

class Blocked extends Error {}

// ---------- scheduling ----------

async function schedule() {
  const { interval = DEFAULT_INTERVAL } = await chrome.storage.sync.get("interval");
  await chrome.alarms.clear("check");
  chrome.alarms.create("check", { periodInMinutes: Number(interval), delayInMinutes: 1 });
}
chrome.runtime.onInstalled.addListener(async (d) => {
  await schedule();
  if (d.reason === "install") chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(schedule);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "check") run(); });
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg === "checkNow") { run(true).then(() => reply(true)); return true; }
  if (msg === "reschedule") { schedule().then(() => reply(true)); return true; }
});
chrome.notifications.onClicked.addListener(async (id) => {
  const { clickUrls = {} } = await chrome.storage.session.get("clickUrls");
  if (clickUrls[id]) chrome.tabs.create({ url: clickUrls[id] });
  chrome.notifications.clear(id);
});

// ---------- one check ----------

let running = false;

async function run(manual = false) {
  if (running) return;
  running = true;
  const loader = new Loader();
  const st = await chrome.storage.local.get(["seen", "details", "fails"]);
  const status = { at: Date.now(), ok: false, message: "", legs: [], pageLoads: 0 };
  try {
    const { editLink } = await chrome.storage.sync.get("editLink");
    if (!editLink) throw new Error("Paste your edit link in the extension settings first.");
    const watch = await loadWatch(editLink);
    status.name = watch.name;
    status.editLink = editLink;
    const reader = new Reader(loader, st.details || {});
    const prev = st.seen || {}, next = {};
    const alerts = [];
    const today = isoDay(new Date()), tomorrow = isoDay(new Date(Date.now() + 864e5));
    for (const [n, leg] of watch.legs.entries()) {
      if (leg.type === "trip") {
        status.legs.push(await checkTrip(watch, leg, n, reader, prev, next, alerts, today, tomorrow));
      } else {
        status.legs.push(await checkDates(watch, leg, n, leg.from, leg.to, reader, prev, next, alerts, today, tomorrow));
        if (leg.both) status.legs.push(await checkDates(watch, leg, `${n}r`, leg.to, leg.from, reader, prev, next, alerts, today, tomorrow));
      }
    }
    for (const a of alerts) await alert(watch.ntfy, a);
    if ((st.fails || 0) >= FAIL_ALERT_AFTER) await alert(watch.ntfy, { title: "snap-watch is working again", body: "Snap pages are loading normally.", priority: "low" });
    status.ok = true;
    status.pageLoads = reader.loads;
    status.message = alerts.length ? `${alerts.length} alert${alerts.length > 1 ? "s" : ""} sent` : "Nothing new";
    await chrome.storage.local.set({ seen: next, details: reader.keepCache(), fails: 0, status });
  } catch (e) {
    const fails = (st.fails || 0) + (e instanceof Blocked ? 1 : 0);
    status.message = e.message || String(e);
    status.blocked = e instanceof Blocked;
    await chrome.storage.local.set({ fails, status });
    if (e instanceof Blocked && fails === FAIL_ALERT_AFTER) {
      const { editLink } = await chrome.storage.sync.get("editLink");
      const w = await loadWatch(editLink).catch(() => null);
      await alert(w && w.ntfy, { title: "snap-watch can't read Snap", body: `${FAIL_ALERT_AFTER} checks in a row failed: ${status.message}`, priority: "high" });
    }
  } finally {
    await loader.close();
    running = false;
  }
}

async function loadWatch(editLink) {
  const u = new URL(editLink);
  const id = u.searchParams.get("id"), k = u.searchParams.get("k");
  if (!id || !k) throw new Error("That doesn't look like an edit link. It should contain ?id=…&k=…");
  const r = await fetch(`${u.origin}/api/watches/${id}?k=${encodeURIComponent(k)}`);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Couldn't load your watch (${r.status})`);
  return body.watch;
}

// ---------- reading Snap ----------

class Loader {
  constructor() { this.windowId = null; this.tabId = null; }

  async props(url) {
    // 1. An ordinary request with this browser's own session.
    try {
      const r = await fetch(url, { credentials: "include" });
      if (r.ok) {
        const p = parseNext(await r.text());
        if (p) return p;
      }
    } catch (_) { /* fall through to a real page load */ }
    // 2. Load the page itself, in a minimised window, as a normal visit.
    return this.viaTab(url);
  }

  async viaTab(url) {
    if (this.tabId === null) {
      let w;
      try { w = await chrome.windows.create({ url, focused: false, state: "minimized" }); }
      catch (_) { w = await chrome.windows.create({ url, focused: false }); }
      this.windowId = w.id; this.tabId = w.tabs[0].id;
    } else {
      await chrome.tabs.update(this.tabId, { url });
    }
    const start = Date.now();
    while (Date.now() - start < TAB_TIMEOUT_MS) {
      await sleep(1500);
      try {
        const [res] = await chrome.scripting.executeScript({
          target: { tabId: this.tabId },
          func: () => {
            const el = document.getElementById("__NEXT_DATA__");
            return { data: el ? el.textContent : null, title: document.title, href: location.href };
          },
        });
        const v = res && res.result;
        if (v && v.data && v.href.startsWith("https://snap.eurostar.com/")) {
          const p = JSON.parse(v.data).props.pageProps;
          if (p && "cheapestFares" in p) return p;
        }
        this.lastTitle = v && v.title;
      } catch (_) { /* page still loading */ }
    }
    throw new Blocked(`Snap didn't load in this browser (page: "${this.lastTitle || "unknown"}")`);
  }

  async close() {
    if (this.windowId !== null) await chrome.windows.remove(this.windowId).catch(() => {});
    this.windowId = this.tabId = null;
  }
}

function parseNext(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]).props.pageProps; } catch (_) { return null; }
}

function snapUrl(o, d, adults, date) {
  return `${SITE}?adult=${adults}&origin=${o}&destination=${d}&outbound=${date}`;
}

class Reader {
  constructor(loader, cache) {
    this.loader = loader; this.cache = cache; this.calendars = {}; this.details = {}; this.loads = 0;
  }
  async calendar(o, d, a, tomorrow) {
    const key = `${o}|${d}|${a}`;
    if (!(key in this.calendars)) {
      const p = await this.loader.props(snapUrl(o, d, a, tomorrow));
      this.loads++;
      this.calendars[key] = Object.fromEntries(((p.cheapestFares || {}).outboundCheapestFares || []).map((f) => [f.date, f.price]));
      await sleep(PAUSE_MS);
    }
    return this.calendars[key];
  }
  async slots(o, d, a, date) {
    const key = `${o}|${d}|${a}|${date}`;
    if (key in this.details) return this.details[key];
    const calPrice = (this.calendars[`${o}|${d}|${a}`] || {})[date];
    const hit = this.cache[key];
    if (hit && hit.price === calPrice && Date.now() - hit.at < DETAIL_MAX_AGE) return (this.details[key] = hit.slots);
    if (this.loads >= MAX_DETAIL_LOADS) return hit ? hit.slots : null;
    const p = await this.loader.props(snapUrl(o, d, a, date));
    this.loads++;
    const slots = slotsFor(p);
    this.details[key] = slots;
    this.cache[key] = { price: calPrice, at: Date.now(), slots };
    await sleep(PAUSE_MS);
    return slots;
  }
  keepCache() {
    const live = new Set();
    for (const [k, cal] of Object.entries(this.calendars)) for (const date of Object.keys(cal)) live.add(`${k}|${date}`);
    return Object.fromEntries(Object.entries(this.cache).filter(([k]) => live.has(k)));
  }
}

function slotsFor(p) {
  return (p.outboundTimeSlots || []).filter((s) => s.fare).map((s) => {
    const w = s.departureWindow || {}, legs = s.fare.legs || [], pr = s.fare.prices || {};
    return {
      window: `${(w.earliest || "").slice(-5)}-${(w.latest || "").slice(-5)}`,
      train: legs[0] ? legs[0].serviceName : null,
      departs: legs[0] && legs[0].timing ? legs[0].timing.departureTime : null,
      arrives: legs.length && legs[legs.length - 1].timing ? legs[legs.length - 1].timing.arrivalTime : null,
      total: pr.total, seats: s.fare.seats,
    };
  });
}

// ---------- matching and alerts ----------

const num = (x) => typeof x === "number" && isFinite(x);
const money = (x) => (num(x) ? `£${x}` : "?");
const part = (s) => (s.window.slice(-5) <= "14:00" ? "am" : "pm");
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function matching(slots, want, cap) {
  let out = slots.filter((s) => !want || want === "any" || s.window === "any" || part(s) === want);
  if (cap) out = out.filter((s) => num(s.total) && s.total <= cap);
  return out.sort((a, b) => (num(a.total) ? a.total : 1e9) - (num(b.total) ? b.total : 1e9));
}
function fallback(calPrice, adults) {
  return { window: "any", train: null, departs: null, arrives: null, total: num(calPrice) ? calPrice * adults : null, seats: null };
}
function describe(s) {
  const bits = [s.window === "any" ? "slot unknown" : `${s.window} slot`];
  if (s.departs) bits.push(`train ${s.train} dep ${s.departs}, arr ${s.arrives}`);
  bits.push(`${money(s.total)} total`);
  if (s.seats != null) bits.push(`${s.seats} seats left`);
  return bits.join(", ");
}

async function checkDates(watch, leg, n, frm, to, reader, prev, next, alerts, today, tomorrow) {
  const o = STATIONS[frm], d = STATIONS[to], a = Number(leg.adults || 1);
  const route = `${title(frm)} to ${title(to)}`;
  const party = `${a} adult${a > 1 ? "s" : ""}`;
  const cal = await reader.calendar(o, d, a, tomorrow);
  const mode = leg.priceAlerts || "both";
  const summary = { label: `${route}, ${party}`, open: [] };
  for (const date of leg.dates) {
    if (date < today) continue;
    const sid = `${watch.id}|${n}|${o}|${d}|${a}|${date}`;
    const was = prev[sid] || {};
    let good = [];
    if (date in cal) {
      let slots = await reader.slots(o, d, a, date);
      if (slots === null) slots = [fallback(cal[date], a)];
      good = matching(slots, leg.slot, leg.maxPrice);
    }
    const url = snapUrl(o, d, a, date);
    if (!good.length) {
      if (Object.keys(was).length) alerts.push({ title: `Gone: ${route} ${date}`, body: "Nothing matching your filters is on sale for this date any more.", priority: "low" });
      continue;
    }
    summary.open.push({ date, from: good[0].total });
    next[sid] = Object.fromEntries(good.map((s) => [s.window, s.total]));
    const opened = good.filter((s) => !(s.window in was));
    let moved = good.filter((s) => s.window in was && num(s.total) && num(was[s.window]) && Math.abs(s.total - was[s.window]) > 0.5);
    if (mode === "drops") moved = moved.filter((s) => s.total < was[s.window]);
    if (mode === "off") moved = [];
    if (opened.length) {
      alerts.push({ title: `OPEN: ${route} ${date} (${party})`, body: opened.map(describe).join("\n") + "\nTap to book on Snap.",
                    url, priority: leg.urgent === false ? "default" : "urgent", desktop: true });
    } else if (moved.length) {
      const down = moved.every((s) => s.total < was[s.window]), up = moved.every((s) => s.total > was[s.window]);
      alerts.push({ title: `${down ? "Cheaper" : up ? "Pricier" : "Price change"}: ${route} ${date}`,
                    body: moved.map((s) => `${describe(s)} (was ${money(was[s.window])})`).join("\n"), url, priority: "low" });
    }
  }
  return summary;
}

async function checkTrip(watch, leg, n, reader, prev, next, alerts, today, tomorrow) {
  const o = STATIONS[leg.from], d = STATIONS[leg.to], a = Number(leg.adults || 1);
  const name = `${title(leg.from)} to ${title(leg.to)} and back`;
  const party = `${a} adult${a > 1 ? "s" : ""}`;
  const outCal = await reader.calendar(o, d, a, tomorrow);
  const backCal = await reader.calendar(d, o, a, tomorrow);
  const start = leg.start > today ? leg.start : today, end = leg.end;
  const pairs = [];
  for (const [od, op] of Object.entries(outCal)) {
    if (od < start || od > end) continue;
    for (let nights = leg.minNights; nights <= leg.maxNights; nights++) {
      const bd = isoDay(new Date(new Date(od + "T12:00:00Z").getTime() + nights * 864e5));
      if (bd > end || !(bd in backCal)) continue;
      const est = (op || 0) * a + (backCal[bd] || 0) * a;
      if (!leg.maxPrice || est <= leg.maxPrice) pairs.push({ est, od, bd, nights });
    }
  }
  pairs.sort((x, y) => x.est - y.est);
  const found = [];
  for (const p of pairs.slice(0, 6)) {
    let os = await reader.slots(o, d, a, p.od); if (os === null) os = [fallback(outCal[p.od], a)];
    let bs = await reader.slots(d, o, a, p.bd); if (bs === null) bs = [fallback(backCal[p.bd], a)];
    os = matching(os, leg.outSlot); bs = matching(bs, leg.backSlot);
    if (!os.length || !bs.length) continue;
    const total = (os[0].total || 0) + (bs[0].total || 0);
    if (leg.maxPrice && total > leg.maxPrice) continue;
    found.push({ ...p, total, so: os[0], sb: bs[0] });
  }
  found.sort((x, y) => x.total - y.total);
  const sid = `${watch.id}|${n}|trip`;
  const was = new Set(prev[sid] || []);
  const keys = found.map((f) => `${f.od}>${f.bd}`);
  if (keys.length) next[sid] = keys;
  const fresh = found.filter((f) => !was.has(`${f.od}>${f.bd}`));
  if (fresh.length) {
    const lines = fresh.slice(0, 3).flatMap((f) => [
      `${f.od} to ${f.bd} (${f.nights} night${f.nights > 1 ? "s" : ""}): ${money(f.total)} total`,
      `  Out: ${describe(f.so)}`, `  Back: ${describe(f.sb)}`]);
    if (fresh.length > 3) lines.push(`+${fresh.length - 3} more combinations`);
    alerts.push({ title: `TRIP OPEN: ${name} (${party})`, body: lines.join("\n") + "\nBook both legs on Snap. Tap for the outbound.",
                  url: snapUrl(o, d, a, fresh[0].od), priority: leg.urgent === false ? "default" : "urgent", desktop: true });
  } else if (was.size && !keys.length) {
    alerts.push({ title: `Trip gone: ${name}`, body: "No matching outbound and return pair is on sale any more.", priority: "low" });
  }
  return { label: `${name}, ${party}`, open: found.map((f) => ({ date: `${f.od} to ${f.bd}`, from: f.total })) };
}

async function alert(topic, a) {
  if (topic) {
    const headers = { Title: a.title, Priority: a.priority || "default", Tags: "train" };
    if (a.url) headers.Click = a.url;
    await fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: a.body, headers }).catch(() => {});
  }
  if (a.desktop || a.priority === "high") {
    const id = `sw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (a.url) {
      const { clickUrls = {} } = await chrome.storage.session.get("clickUrls");
      clickUrls[id] = a.url;
      await chrome.storage.session.set({ clickUrls });
    }
    chrome.notifications.create(id, { type: "basic", iconUrl: "icons/icon128.png", title: a.title, message: a.body.split("\n")[0], priority: 2 });
  }
}

// ---------- helpers ----------

function isoDay(d) { return d.toISOString().slice(0, 10); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
