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
  if (!(await save())) return;
  status("Testing…");
  const res = await chrome.runtime.sendMessage({ type: "testGoogleBooks", isbn: "9780140449136" });
  if (res?.ok) status(`Key works: found “${res.book.title}”.`, "ok");
  else status(`Key test failed: ${res?.error}`, "error");
});

chrome.storage.local.get("googleBooksKey").then(({ googleBooksKey }) => {
  keyEl.value = googleBooksKey || "";
});
