// Checks that book lookups work from this computer (the IBP server, or the
// Open Library fallback, which the result names).

const TEST_ISBN = "9780140449136";
const statusEl = document.getElementById("status");

function status(text, kind = "info") {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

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
