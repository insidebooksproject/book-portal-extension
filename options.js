// The IBP server address (stored as serverUrl; empty = ibp-server.local) and a
// check that book lookups work from this computer (the IBP server, or the
// Open Library fallback, which the result names).

const TEST_ISBN = "9780140449136";
const statusEl = document.getElementById("status");

function status(text, kind = "info") {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

const serverEl = document.getElementById("server");
chrome.storage.local.get("serverUrl").then(({ serverUrl }) => {
  serverEl.value = serverUrl || "";
});

// "100.119.68.125/" -> "http://100.119.68.125"; null if it isn't a URL.
function parseServer(text) {
  const t = text.trim();
  if (!t) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(t) ? t : `http://${t}`);
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch (_) {
    return null;
  }
}

document.getElementById("save").addEventListener("click", async () => {
  const server = parseServer(serverEl.value);
  if (server === null) {
    status("Enter a server address like http://100.119.68.125 (no path).", "error");
    return;
  }
  // Ask for access to a non-default server first: Firefox only shows the
  // prompt while still handling the click, i.e. before any await.
  const granted = server
    ? chrome.permissions.request({ origins: [`${server}/*`] })
    : Promise.resolve(true);
  if (!(await granted)) {
    status(`Not saved: access to ${server} was not allowed.`, "error");
    return;
  }
  if (server) await chrome.storage.local.set({ serverUrl: server });
  else await chrome.storage.local.remove("serverUrl");
  serverEl.value = server;
  status(`Saved: lookups go to ${server || "http://ibp-server.local"}.`, "ok");
});

document.getElementById("test").addEventListener("click", async () => {
  status("Testing…");
  const res = await chrome.runtime.sendMessage({ type: "lookupIsbn", isbn: TEST_ISBN });
  if (res?.ok) status(`Lookup works: found “${res.book.title}” (${res.book.source}).`, "ok");
  else status(`Lookup failed: ${res?.error}`, "error");
});

// Firefox lets users switch off an MV3 extension's host access; offer to
// grant it back. Chrome grants it at install, so this stays hidden there.
const origins = [
  ...chrome.runtime.getManifest().host_permissions,
  ...chrome.runtime.getManifest().content_scripts.flatMap((c) => c.matches),
];
const permsEl = document.getElementById("perms");

async function checkPerms() {
  permsEl.hidden = await chrome.permissions.contains({ origins });
}

document.getElementById("grant").addEventListener("click", async () => {
  await chrome.permissions.request({ origins });
  checkPerms();
});

checkPerms();
