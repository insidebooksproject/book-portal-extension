// One section per API key. A key set by browser policy (managed storage)
// wins over the one saved here, and its field is locked.

const TEST_ISBN = "9780140449136";

for (const section of document.querySelectorAll("section[data-key]")) {
  const name = section.dataset.key;
  const provider = section.dataset.provider;
  const keyEl = section.querySelector("input");
  const saveBtn = section.querySelector(".save");
  const statusEl = section.querySelector(".status");

  const status = (text, kind = "info") => {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  };

  async function save() {
    const value = keyEl.value.trim();
    if (value) await chrome.storage.local.set({ [name]: value });
    else await chrome.storage.local.remove(name);
    status(value ? "Saved." : "Key removed.", "ok");
    return value;
  }

  saveBtn.addEventListener("click", save);

  section.querySelector(".test").addEventListener("click", async () => {
    if (!keyEl.disabled && !(await save())) return;
    status("Testing…");
    const res = await chrome.runtime.sendMessage({ type: "testProvider", provider, isbn: TEST_ISBN });
    if (res?.ok) status(`Key works: found “${res.book.title}”.`, "ok");
    else status(`Key test failed: ${res?.error}`, "error");
  });

  chrome.storage.local.get(name).then((v) => {
    keyEl.value = v[name] || "";
  });

  chrome.runtime.sendMessage({ type: "keySource", name }).then((r) => {
    if (r?.source === "built-in") {
      keyEl.placeholder = "Built-in key in use (paste one here to override)";
    }
  }).catch(() => {});

  chrome.storage.managed?.get(name).then((v) => {
    if (!v[name]) return;
    keyEl.value = "";
    keyEl.placeholder = "Set by administrator policy";
    keyEl.disabled = true;
    saveBtn.disabled = true;
    status("Set by policy on this computer. “Save and test” tests it.", "ok");
  }).catch(() => {});
}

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
