const keyEl = document.getElementById("key");
const statusEl = document.getElementById("status");

function status(text, kind = "info") {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

async function save() {
  const googleBooksKey = keyEl.value.trim();
  if (googleBooksKey) await chrome.storage.local.set({ googleBooksKey });
  else await chrome.storage.local.remove("googleBooksKey");
  status(googleBooksKey ? "Saved." : "Key removed.", "ok");
  return googleBooksKey;
}

document.getElementById("save").addEventListener("click", save);

document.getElementById("test").addEventListener("click", async () => {
  if (!keyEl.disabled && !(await save())) return;
  status("Testing…");
  const res = await chrome.runtime.sendMessage({ type: "testGoogleBooks", isbn: "9780140449136" });
  if (res?.ok) status(`Key works: found “${res.book.title}”.`, "ok");
  else status(`Key test failed: ${res?.error}`, "error");
});

chrome.storage.local.get("googleBooksKey").then(({ googleBooksKey }) => {
  keyEl.value = googleBooksKey || "";
});

// A key set by browser policy wins; show that instead of the editable field.
chrome.storage.managed?.get("googleBooksKey").then(({ googleBooksKey }) => {
  if (!googleBooksKey) return;
  keyEl.value = "";
  keyEl.placeholder = "Set by administrator policy";
  keyEl.disabled = true;
  document.getElementById("save").disabled = true;
  status("The Google Books key is set by policy on this computer. “Save and test” tests it.", "ok");
}).catch(() => {});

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
