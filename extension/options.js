const $ = (id) => document.getElementById(id);

function show(text, ok) {
  $("msg").textContent = text;
  $("msg").className = "status " + (ok ? "ok" : "warn");
}

(async () => {
  const { editLink = "", interval = 10 } = await chrome.storage.sync.get(["editLink", "interval"]);
  $("link").value = editLink;
  $("interval").value = String(interval);
})();

$("save").onclick = async () => {
  const link = $("link").value.trim();
  $("save").disabled = true;
  try {
    const u = new URL(link);
    const id = u.searchParams.get("id"), k = u.searchParams.get("k");
    if (!id || !k) throw new Error("That link is missing its ?id=…&k=… part. Copy the whole edit link.");
    const r = await fetch(`${u.origin}/api/watches/${id}?k=${encodeURIComponent(k)}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `The page answered ${r.status}.`);
    const prev = await chrome.storage.sync.get("editLink");
    await chrome.storage.sync.set({ editLink: link, interval: Number($("interval").value) });
    if (prev.editLink !== link) await chrome.storage.local.remove(["seen", "status", "fails"]);
    await chrome.runtime.sendMessage("reschedule");
    const n = body.watch.legs.length;
    show(`Saved. Watching ${n} journey${n > 1 ? "s" : ""} for ${body.watch.name}, every ${$("interval").value} minutes. Alerts go to your ntfy channel ${body.watch.ntfy}.`, true);
  } catch (e) {
    show(e.message.startsWith("Failed to construct 'URL'") ? "That isn't a full link. Copy the whole edit link, starting https://" : e.message, false);
  }
  $("save").disabled = false;
};
