const $ = (id) => document.getElementById(id);

function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m === 1 ? "1 minute ago" : m < 60 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`;
}
function nice(date) {
  return date.replace(/(\d{4})-(\d{2})-(\d{2})/g, (_, y, m, d) =>
    new Date(`${y}-${m}-${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }));
}

async function render() {
  const { status } = await chrome.storage.local.get("status");
  const { editLink } = await chrome.storage.sync.get("editLink");
  $("edit").disabled = !editLink;
  if (!editLink) {
    $("status").className = "status warn";
    $("status").textContent = "Not set up yet. Open Settings and paste your edit link.";
    $("legs").innerHTML = "";
  } else if (!status) {
    $("status").className = "status";
    $("status").textContent = "First check will run within a minute.";
  } else {
    $("status").className = "status " + (status.ok ? "ok" : "warn");
    $("status").textContent = (status.ok ? `Checked ${ago(status.at)}. ${status.message}.` : `Last check failed ${ago(status.at)}: ${status.message}`);
    $("legs").innerHTML = (status.legs || []).map((l) =>
      `<div class="leg"><div class="leg-title">${l.label}</div>` +
      (l.open.length
        ? l.open.map((o) => `<div class="open">${nice(o.date)} <span>from £${o.from}</span></div>`).join("")
        : `<div class="none">Nothing matching on sale</div>`) +
      `</div>`).join("");
  }
  const a = await chrome.alarms.get("check");
  $("next").textContent = a ? `Next check ${new Date(a.scheduledTime).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}. Checks only run while Chrome is open.` : "";
}

$("check").onclick = async () => {
  $("check").disabled = true;
  $("check").textContent = "Checking…";
  await chrome.runtime.sendMessage("checkNow");
  $("check").disabled = false;
  $("check").textContent = "Check now";
  render();
};
$("edit").onclick = async () => {
  const { editLink } = await chrome.storage.sync.get("editLink");
  if (editLink) chrome.tabs.create({ url: editLink });
};
$("settings").onclick = () => chrome.runtime.openOptionsPage();
chrome.storage.onChanged.addListener(render);
render();
