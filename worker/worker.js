// snap-watch front door: a Cloudflare Worker.
//
// - Serves the one-page app where people add, edit and delete Snap watches.
// - Stores watches in watches.json in the snap-watch repo (WATCHER_REPO).
// - Every 15 minutes (Cron Trigger) starts the checker workflow in that repo.
//
// The repo can be public. watches.json holds first names, routes and dates only.
// Each person's ntfy alert channel is never stored: it is derived from their watch
// id and TOPIC_SECRET, which only this Worker and the checker know.
//
// Settings (Cloudflare dashboard, Worker > Settings > Variables and Secrets):
//   GITHUB_TOKEN  (secret)  fine-grained token for WATCHER_REPO only:
//                           Contents read/write, Actions read/write.
//   TOPIC_SECRET  (secret)  a long random phrase. Must match the GitHub secret.
//   WATCHER_REPO  e.g. horatiolyons/snap-watch
//   DATA_REPO     optional: store watches in a different repo instead.
//   MAX_WATCHES   optional, default 50. Keeps the load on Eurostar small.

const STATIONS = {
  london: "London",
  paris: "Paris",
  brussels: "Brussels",
  lille: "Lille",
  amsterdam: "Amsterdam",
  rotterdam: "Rotterdam",
  cologne: "Cologne",
};
const MAX_LEGS = 4;
const MAX_DATES_PER_LEG = 21;
const MAX_DAYS_AHEAD = 90;
const FILE = "watches.json";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/api/stations") return json({ stations: STATIONS });
      if (url.pathname === "/api/watches" && request.method === "POST") return await createWatch(request, env);
      const m = url.pathname.match(/^\/api\/watches\/([a-f0-9]{8})$/);
      if (m) {
        const key = url.searchParams.get("k") || "";
        if (request.method === "GET") return await getWatch(env, m[1], key);
        if (request.method === "PUT") return await updateWatch(request, env, m[1], key);
        if (request.method === "DELETE") return await deleteWatch(env, m[1], key);
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      if (e instanceof UserError) return json({ error: e.message }, 400);
      console.log("error", e && e.stack);
      return json({ error: "Something went wrong. Try again in a minute." }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};

class UserError extends Error {}

// ---------- API ----------

async function createWatch(request, env) {
  const input = await request.json().catch(() => ({}));
  const clean = validate(input);
  const id = hex(4);
  const key = hex(16);
  const watch = {
    id,
    keyHash: await sha256(key),
    name: clean.name,
    legs: clean.legs,
    created: new Date().toISOString(),
  };
  await mutate(env, (data) => {
    const max = parseInt(env.MAX_WATCHES || "50", 10);
    if (data.watches.length >= max) throw new UserError("The watcher is full right now. Ask the owner to raise the limit.");
    data.watches.push(watch);
  }, "Add a watch");
  const view = await publicView(env, watch);
  await push(view.ntfy, "snap-watch is set up", `Hi ${watch.name}. You'll get an alert here as soon as Snap tickets open for your dates.`);
  return json({ id, key, ntfy: view.ntfy, watch: view }, 201);
}

async function getWatch(env, id, key) {
  const { data } = await load(env);
  const w = await authorised(data, id, key);
  return json({ watch: await publicView(env, w) });
}

async function updateWatch(request, env, id, key) {
  const clean = validate(await request.json().catch(() => ({})));
  let updated;
  await mutate(env, async (data) => {
    const w = await authorised(data, id, key);
    w.name = clean.name;
    w.legs = clean.legs;
    w.updated = new Date().toISOString();
    updated = w;
  }, "Edit a watch");
  return json({ watch: await publicView(env, updated) });
}

async function deleteWatch(env, id, key) {
  await mutate(env, async (data) => {
    await authorised(data, id, key);
    data.watches = data.watches.filter((w) => w.id !== id);
  }, "Delete a watch");
  return json({ deleted: true });
}

async function authorised(data, id, key) {
  const w = data.watches.find((x) => x.id === id);
  if (!w || !key || (await sha256(key)) !== w.keyHash) throw new UserError("That watch link isn't valid.");
  return w;
}

async function publicView(env, w) {
  return { id: w.id, name: w.name, ntfy: await topicFor(env, w.id), legs: w.legs };
}

// Must match topic_for() in watch.py.
async function topicFor(env, id) {
  if (!env.TOPIC_SECRET) throw new Error("TOPIC_SECRET is not set");
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.TOPIC_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(id)));
  return "snap-" + [...sig.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function dataRepo(env) {
  return env.DATA_REPO || env.WATCHER_REPO;
}

// ---------- validation ----------

function validate(input) {
  const name = String(input.name || "").trim().slice(0, 40);
  if (!name) throw new UserError("Add your first name.");
  const legs = Array.isArray(input.legs) ? input.legs : [];
  if (!legs.length) throw new UserError("Add at least one journey.");
  if (legs.length > MAX_LEGS) throw new UserError(`Up to ${MAX_LEGS} journeys per watch.`);
  const today = isoDay(new Date());
  const last = isoDay(new Date(Date.now() + MAX_DAYS_AHEAD * 864e5));
  const slot = (v) => (["am", "pm"].includes(v) ? v : "any");
  const price = (v, n) => {
    if (v === "" || v === null || v === undefined) return null;
    const x = Number(v);
    if (!(x > 0 && x < 5000)) throw new UserError(`Journey ${n}: the price limit should be a number of pounds.`);
    return Math.round(x);
  };
  return {
    name,
    legs: legs.map((leg, i) => {
      const n = i + 1;
      const from = String(leg.from || "").toLowerCase();
      const to = String(leg.to || "").toLowerCase();
      if (!STATIONS[from] || !STATIONS[to]) throw new UserError(`Journey ${n}: pick both stations.`);
      if (from === to) throw new UserError(`Journey ${n}: the two stations are the same.`);
      const adults = parseInt(leg.adults, 10);
      if (!(adults >= 1 && adults <= 4)) throw new UserError(`Journey ${n}: 1 to 4 adults.`);
      const urgent = leg.urgent !== false && leg.urgent !== "false";
      const maxPrice = price(leg.maxPrice, n);

      if (leg.type === "trip") {
        const start = String(leg.start || ""), end = String(leg.end || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new UserError(`Journey ${n}: add the window's first and last day.`);
        if (end <= start) throw new UserError(`Journey ${n}: the window has to end after it starts.`);
        if (end < today) throw new UserError(`Journey ${n}: the window is in the past.`);
        if (end > last) throw new UserError(`Journey ${n}: the window must end within ${MAX_DAYS_AHEAD} days.`);
        const minNights = parseInt(leg.minNights, 10), maxNights = parseInt(leg.maxNights, 10);
        if (!(minNights >= 1 && maxNights >= minNights && maxNights <= 14)) throw new UserError(`Journey ${n}: nights should be between 1 and 14, shortest first.`);
        return { type: "trip", from, to, adults, start, end, minNights, maxNights, outSlot: slot(leg.outSlot), backSlot: slot(leg.backSlot), maxPrice, urgent };
      }

      const dates = [...new Set((leg.dates || []).map(String))].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      if (!dates.length) throw new UserError(`Journey ${n}: add at least one date.`);
      if (dates.length > MAX_DATES_PER_LEG) throw new UserError(`Journey ${n}: up to ${MAX_DATES_PER_LEG} dates. For a wider spread, use a flexible trip.`);
      if (dates[0] < today) throw new UserError(`Journey ${n}: dates can't be in the past.`);
      if (dates[dates.length - 1] > last) throw new UserError(`Journey ${n}: dates must be within ${MAX_DAYS_AHEAD} days.`);
      const priceAlerts = ["both", "drops", "off"].includes(leg.priceAlerts) ? leg.priceAlerts : "both";
      const both = leg.both === true || leg.both === "true";
      return { type: "dates", from, to, adults, dates, both, slot: slot(leg.slot), maxPrice, priceAlerts, urgent };
    }),
  };
}

// ---------- GitHub storage ----------

async function gh(env, path, init = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": "snap-watch-worker",
      "x-github-api-version": "2022-11-28",
      ...(init.headers || {}),
    },
  });
}

async function load(env) {
  const r = await gh(env, `/repos/${dataRepo(env)}/contents/${FILE}`);
  if (r.status === 404) return { data: { watches: [] }, sha: null };
  if (!r.ok) throw new Error(`GitHub read failed: ${r.status} ${await r.text()}`);
  const body = await r.json();
  const text = new TextDecoder().decode(Uint8Array.from(atob(body.content.replace(/\n/g, "")), (c) => c.charCodeAt(0)));
  return { data: JSON.parse(text), sha: body.sha };
}

// Read, change, write back. Retries if someone else wrote in between.
async function mutate(env, change, message = "Update watches") {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data, sha } = await load(env);
    await change(data);
    const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n");
    let bin = "";
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    const r = await gh(env, `/repos/${dataRepo(env)}/contents/${FILE}`, {
      method: "PUT",
      body: JSON.stringify({ message, content: btoa(bin), ...(sha ? { sha } : {}) }),
    });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 422) throw new Error(`GitHub write failed: ${r.status} ${await r.text()}`);
    await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
  }
  throw new Error("GitHub write kept conflicting");
}

// ---------- every 15 minutes ----------

async function runScheduled(env) {
  const r = await gh(env, `/repos/${env.WATCHER_REPO}/actions/workflows/watch.yml/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main" }),
  });
  if (!r.ok) console.log("dispatch failed", r.status, await r.text());

  // Once a day, drop watches whose dates have all passed.
  const now = new Date();
  if (now.getUTCHours() === 3 && now.getUTCMinutes() < 15) {
    const today = isoDay(now);
    const { data } = await load(env);
    const expired = (w) => w.legs.every((l) => (l.type === "trip" ? l.end < today : l.dates.every((d) => d < today)));
    if (data.watches.some(expired)) {
      await mutate(env, (d) => {
        d.watches = d.watches.filter((w) => !expired(w));
      }, "Remove expired watches");
    }
  }
}

// ---------- helpers ----------

async function push(topic, title, body) {
  try {
    await fetch(`https://ntfy.sh/${topic}`, { method: "POST", body, headers: { title, tags: "train" } });
  } catch (e) {
    console.log("ntfy failed", e);
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

function hex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isoDay(d) {
  return d.toISOString().slice(0, 10);
}

// ---------- the page ----------

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>snap-watch</title>
<style>
  :root { --ink:#1d1d1f; --muted:#6b6b70; --line:#e3e3e6; --bg:#fafaf8; --accent:#7a1f5c; --ok:#1f7a4d; --bad:#b3261e; }
  * { box-sizing:border-box; }
  body { margin:0; font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; color:var(--ink); background:var(--bg); }
  main { max-width:560px; margin:0 auto; padding:32px 20px 64px; }
  h1 { font-size:28px; margin:0 0 4px; letter-spacing:-0.01em; }
  .lede { color:var(--muted); margin:0 0 28px; }
  label { display:block; font-size:14px; font-weight:600; margin:0 0 6px; }
  input, select { width:100%; font:inherit; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:#fff; }
  .field { margin-bottom:18px; }
  .leg { border:1px solid var(--line); border-radius:14px; padding:16px; margin-bottom:14px; background:#fff; }
  .leg-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; font-weight:600; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  .row3 { display:grid; grid-template-columns:1fr 1fr 90px; gap:12px; }
  button { font:inherit; border:0; border-radius:10px; padding:11px 16px; cursor:pointer; }
  .primary { background:var(--accent); color:#fff; width:100%; font-weight:600; }
  .ghost { background:transparent; color:var(--accent); padding:6px 0; }
  .danger { background:transparent; color:var(--bad); padding:6px 0; }
  .note { font-size:13px; color:var(--muted); margin-top:6px; }
  .msg { padding:12px 14px; border-radius:10px; margin:16px 0; font-size:15px; }
  .msg.err { background:#fbeaea; color:var(--bad); }
  .msg.ok { background:#e8f4ee; color:var(--ok); }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; padding:18px; margin:18px 0; }
  .card h2 { font-size:18px; margin:0 0 8px; }
  code { background:#f0f0f2; padding:2px 6px; border-radius:6px; font-size:14px; word-break:break-all; }
  ol { padding-left:20px; margin:8px 0 0; }
  .seg { display:flex; gap:0; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  .seg button { flex:1; background:#fff; color:var(--muted); border-radius:0; padding:9px 10px; }
  .seg button.on { background:var(--accent); color:#fff; }
  .check { display:flex; gap:8px; align-items:center; font-weight:400; font-size:14px; margin:4px 0 0; }
  .check input { width:auto; }
  .hidden { display:none !important; }
</style>
</head>
<body>
<main>
  <h1>snap-watch</h1>
  <p class="lede">Get a phone alert the moment Eurostar Snap tickets open for your dates. Snap releases seats in small batches that can sell out in minutes. This checks every 15 minutes so you don't have to.</p>

  <div id="error" class="msg err hidden"></div>

  <form id="form">
    <div class="field">
      <label for="name">First name</label>
      <input id="name" maxlength="40" autocomplete="given-name" required>
    </div>
    <div id="legs"></div>
    <button type="button" class="ghost" id="addLeg">+ Add another journey</button>
    <p class="note">Use specific dates when you know roughly when. Use a flexible trip to catch any good outbound and return within a window.</p>
    <button type="submit" class="primary" id="submit">Start watching</button>
    <button type="button" class="danger hidden" id="delete">Delete this watch</button>
  </form>

  <div id="done" class="hidden"></div>
</main>

<script>
const STATIONS = ${JSON.stringify(STATIONS)};
const params = new URLSearchParams(location.search);
let editing = params.get("id") && params.get("k") ? { id: params.get("id"), k: params.get("k") } : null;
const $ = (id) => document.getElementById(id);

function stationOptions(sel) {
  return Object.entries(STATIONS).map(([k, v]) => '<option value="' + k + '"' + (k === sel ? " selected" : "") + ">" + v + "</option>").join("");
}
function today(offset) { const d = new Date(Date.now() + (offset || 0) * 864e5); return d.toISOString().slice(0, 10); }

const SLOT_OPTS = [["any", "Any time"], ["am", "Morning"], ["pm", "Afternoon"]];
function opts(list, sel) { return list.map(([v, t]) => '<option value="' + v + '"' + (v == sel ? " selected" : "") + ">" + t + "</option>").join(""); }
function dateInput(cls, val) { return '<input type="date" class="' + cls + '" value="' + (val || "") + '" min="' + today() + '" max="' + today(90) + '">'; }

function addLeg(leg) {
  leg = leg || { type: "dates", from: "london", to: "paris", adults: 1, dates: [], urgent: true };
  const isTrip = leg.type === "trip";
  const first = (leg.dates || [])[0] || "", last = (leg.dates || []).slice(-1)[0] || "";
  const el = document.createElement("div");
  el.className = "leg";
  el.innerHTML =
    '<div class="leg-head"><span>Journey</span><button type="button" class="danger rm">Remove</button></div>' +
    '<div class="seg field"><button type="button" data-k="dates">Specific dates</button><button type="button" data-k="trip">Flexible trip</button></div>' +
    '<div class="row3 field"><div><label>From</label><select class="from">' + stationOptions(leg.from) + '</select></div>' +
    '<div><label>To</label><select class="to">' + stationOptions(leg.to) + '</select></div>' +
    '<div><label>Adults</label><select class="adults">' + [1,2,3,4].map(n => '<option' + (n == leg.adults ? " selected" : "") + ">" + n + "</option>").join("") + '</select></div></div>' +

    '<div class="k-dates">' +
      '<div class="row field"><div><label>Earliest date</label>' + dateInput("first", first) + '</div>' +
      '<div><label>Latest date</label>' + dateInput("last", last) + '</div></div>' +
      '<div class="row field"><div><label>Time of day</label><select class="slot">' + opts(SLOT_OPTS, leg.slot || "any") + '</select></div>' +
      '<div><label>Max total price (£)</label><input type="number" min="1" inputmode="numeric" class="maxPrice" placeholder="Any" value="' + (leg.maxPrice || "") + '"></div></div>' +
      '<div class="field"><label>Price alerts</label><select class="priceAlerts">' + opts([["both", "Rises and drops"], ["drops", "Drops only"], ["off", "Off"]], leg.priceAlerts || "both") + '</select></div>' +
      '<label class="check field"><input type="checkbox" class="both"' + (leg.both ? " checked" : "") + '> Watch the way back too (<span class="back-route2"></span>, same dates and filters)</label>' +
      '<p class="note">Every date in the range is watched separately, so you can buy each direction on its own. Snap times: London trains split at 13:00, others at 14:00.</p>' +
    '</div>' +

    '<div class="k-trip">' +
      '<p class="note">Alerts when an outbound and a matching return are both on sale. The return is ' + '<span class="back-route"></span>.</p>' +
      '<div class="row field"><div><label>Window opens</label>' + dateInput("start", leg.start) + '</div>' +
      '<div><label>Window closes</label>' + dateInput("end", leg.end) + '</div></div>' +
      '<div class="row field"><div><label>Fewest nights</label><input type="number" min="1" max="14" class="minNights" value="' + (leg.minNights || 2) + '"></div>' +
      '<div><label>Most nights</label><input type="number" min="1" max="14" class="maxNights" value="' + (leg.maxNights || 5) + '"></div></div>' +
      '<div class="row field"><div><label>Outbound time</label><select class="outSlot">' + opts(SLOT_OPTS, leg.outSlot || "any") + '</select></div>' +
      '<div><label>Return time</label><select class="backSlot">' + opts(SLOT_OPTS, leg.backSlot || "any") + '</select></div></div>' +
      '<div class="field"><label>Max total for the whole trip (£)</label><input type="number" min="1" inputmode="numeric" class="maxPriceTrip" placeholder="Any" value="' + (leg.maxPrice || "") + '"></div>' +
    '</div>' +

    '<label class="check"><input type="checkbox" class="urgent"' + (leg.urgent === false ? "" : " checked") + '> Urgent alerts (break through silent mode)</label>';

  const setKind = (k) => {
    el.dataset.kind = k;
    el.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.k === k));
    el.querySelector(".k-dates").classList.toggle("hidden", k !== "dates");
    el.querySelector(".k-trip").classList.toggle("hidden", k !== "trip");
  };
  const setBack = () => {
    const back = STATIONS[el.querySelector(".to").value] + " to " + STATIONS[el.querySelector(".from").value];
    el.querySelector(".back-route").textContent = back;
    el.querySelector(".back-route2").textContent = back;
  };
  el.querySelectorAll(".seg button").forEach((b) => (b.onclick = () => setKind(b.dataset.k)));
  el.querySelector(".from").onchange = setBack;
  el.querySelector(".to").onchange = setBack;
  el.querySelector(".rm").onclick = () => { el.remove(); numberLegs(); };
  setKind(isTrip ? "trip" : "dates");
  setBack();
  $("legs").appendChild(el);
  numberLegs();
}
function numberLegs() {
  [...document.querySelectorAll(".leg")].forEach((el, i, all) => {
    el.querySelector(".leg-head span").textContent = "Journey " + (i + 1);
    el.querySelector(".rm").style.visibility = all.length > 1 ? "visible" : "hidden";
  });
}
function readForm() {
  return {
    name: $("name").value,
    legs: [...document.querySelectorAll(".leg")].map((el) => {
      const q = (c) => el.querySelector("." + c).value;
      const base = { from: q("from"), to: q("to"), adults: q("adults"), urgent: el.querySelector(".urgent").checked };
      if (el.dataset.kind === "trip") {
        return { ...base, type: "trip", start: q("start"), end: q("end"), minNights: q("minNights"), maxNights: q("maxNights"),
                 outSlot: q("outSlot"), backSlot: q("backSlot"), maxPrice: q("maxPriceTrip") };
      }
      const a = q("first"), b = q("last") || a;
      const dates = [];
      if (a) for (let d = new Date(a + "T12:00:00Z"); d <= new Date(b + "T12:00:00Z") && dates.length < 22; d = new Date(d.getTime() + 864e5)) dates.push(d.toISOString().slice(0, 10));
      return { ...base, type: "dates", dates, slot: q("slot"), maxPrice: q("maxPrice"), priceAlerts: q("priceAlerts"), both: el.querySelector(".both").checked };
    }),
  };
}
function showError(t) { $("error").textContent = t; $("error").classList.toggle("hidden", !t); if (t) window.scrollTo(0, 0); }

async function call(method, path, body) {
  const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

function showDone(res, isNew) {
  const manage = location.origin + "/?id=" + res.watch.id + "&k=" + (res.key || editing.k);
  const topic = res.watch.ntfy;
  $("form").classList.add("hidden");
  $("done").classList.remove("hidden");
  $("done").innerHTML =
    '<div class="msg ok">' + (isNew ? "You're watching. " : "Saved. ") + "Checks run every 15 minutes.</div>" +
    (isNew ? '<div class="card"><h2>1. Turn on alerts</h2><ol><li>Install the free <b>ntfy</b> app (App Store or Google Play).</li>' +
      '<li>Tap <b>+</b> and subscribe to <code>' + topic + '</code></li>' +
      '<li>You should already have a welcome message there.</li></ol>' +
      '<p class="note">Keep this name private. Anyone who has it can read your alerts.</p></div>' : "") +
    '<div class="card"><h2>' + (isNew ? "2. Save your edit link" : "Your edit link") + '</h2>' +
      '<p>Use it to change dates or stop watching. There is no other way back in, so bookmark it.</p>' +
      '<p><code>' + manage + '</code></p><button class="primary" id="copy">Copy link</button></div>' +
    '<div class="card"><h2>When an alert comes</h2><p>Tap it. It opens the Snap booking page for that date. Book quickly. snap-watch never books for you.</p></div>';
  $("copy").onclick = async () => { try { await navigator.clipboard.writeText(manage); $("copy").textContent = "Copied"; } catch { $("copy").textContent = "Copy failed: select the link above"; } };
  if (isNew) history.replaceState(null, "", "/?id=" + res.watch.id + "&k=" + res.key);
  window.scrollTo(0, 0);
}

$("addLeg").onclick = () => addLeg();
$("form").onsubmit = async (e) => {
  e.preventDefault();
  showError("");
  $("submit").disabled = true;
  try {
    if (editing) showDone(await call("PUT", "/api/watches/" + editing.id + "?k=" + encodeURIComponent(editing.k), readForm()), false);
    else { const res = await call("POST", "/api/watches", readForm()); editing = { id: res.id, k: res.key }; showDone(res, true); }
  } catch (err) { showError(err.message); }
  $("submit").disabled = false;
};
$("delete").onclick = async () => {
  showError("");
  try {
    await call("DELETE", "/api/watches/" + editing.id + "?k=" + encodeURIComponent(editing.k));
    $("form").classList.add("hidden");
    $("done").classList.remove("hidden");
    $("done").innerHTML = '<div class="msg ok">Deleted. You won\\'t get any more alerts.</div><p><a href="/">Start a new watch</a></p>';
  } catch (err) { showError(err.message); }
};

(async () => {
  if (!editing) { addLeg(); return; }
  try {
    const { watch } = await call("GET", "/api/watches/" + editing.id + "?k=" + encodeURIComponent(editing.k));
    $("name").value = watch.name;
    watch.legs.forEach(addLeg);
    $("submit").textContent = "Save changes";
    $("delete").classList.remove("hidden");
  } catch (err) { showError(err.message); addLeg(); editing = null; }
})();
</script>
</body>
</html>`;
