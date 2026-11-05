// Looks up title/author for an ISBN, and the inmate for an old package label.
// Runs in the service worker because content scripts can't make cross-origin
// requests.
//
// Order: ISBNdb (only if a key is set), Open Library, Google Books. API keys
// come from, in order: browser policy (managed storage), the options page, or
// keys.json, which the release builds generate from Bitwarden (never in git;
// deploy/write-keys.sh writes one for an unpacked dev install).

const KEYS = ["googleBooksKey", "isbndbKey"];

let bakedKeys;
async function baked() {
  if (bakedKeys === undefined) {
    try {
      const res = await fetch(chrome.runtime.getURL("keys.json"));
      bakedKeys = res.ok ? await res.json() : {};
    } catch (_) {
      bakedKeys = {};
    }
  }
  return bakedKeys;
}

async function getKey(name) {
  try {
    const managed = await chrome.storage.managed.get(name);
    if (managed[name]) return { key: managed[name], source: "policy" };
  } catch (_) {
    // no policy, or managed storage unsupported
  }
  const local = await chrome.storage.local.get(name);
  if (local[name]) return { key: local[name], source: "options" };
  const built = (await baked())[name];
  return built ? { key: built, source: "built-in" } : { key: "", source: "" };
}

// "Haig, Matt" -> "Matt Haig"; leaves anything else alone.
function personName(s) {
  const parts = String(s).split(",").map((p) => p.trim());
  return parts.length === 2 && parts[0] && parts[1] ? `${parts[1]} ${parts[0]}` : String(s).trim();
}

async function isbndb(isbn) {
  const { key } = await getKey("isbndbKey");
  if (!key) return null; // optional provider
  const res = await fetch(`https://api2.isbndb.com/book/${isbn}`, {
    headers: { Authorization: key },
  });
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`ISBNdb HTTP ${res.status}: ${data.message || data.errorMessage || res.statusText}`);
  }
  const book = data.book;
  if (!book?.title) return null;
  const author = (book.authors || []).map(personName).join(", ");
  return { title: book.title, author, source: "ISBNdb" };
}

async function openLibrary(isbn) {
  const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open Library HTTP ${res.status}`);
  const book = (await res.json())[`ISBN:${isbn}`];
  if (!book) return null;
  const title = [book.title, book.subtitle].filter(Boolean).join(": ");
  const author = (book.authors || []).map((a) => a.name).join(", ");
  return { title, author, source: "Open Library" };
}

async function googleBooks(isbn) {
  const { key } = await getKey("googleBooksKey");
  let url = `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`;
  if (key) url += `&key=${encodeURIComponent(key)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Google Books HTTP ${res.status}: ${data.error?.message || res.statusText}`);
  }
  const info = data.items?.[0]?.volumeInfo;
  if (!info) return null;
  const title = [info.title, info.subtitle].filter(Boolean).join(": ");
  const author = (info.authors || []).join(", ");
  return { title, author, source: "Google Books" };
}

const PROVIDERS = { isbndb, openLibrary, googleBooks };

// Old package labels carry only the legacy request ID; ibp-backend maps it to
// the inmate. The IBP server is reached on the LAN as ibp-server.local; on the
// mock portal (demo and tests) the mock's own /api stands in for it.
const IBP_API = "http://ibp-server.local/api";
const MOCK_ORIGINS = [/^http:\/\/localhost(:\d+)?$/, /^https:\/\/bookportal\.jstarr\.me$/];

function ibpApi(senderUrl) {
  try {
    const origin = new URL(senderUrl).origin;
    if (MOCK_ORIGINS.some((re) => re.test(origin))) return `${origin}/api`;
  } catch (_) {
    // no sender URL
  }
  return IBP_API;
}

// Returns {ok: true, inmate} (inmate null if there is no such request; only
// the fields legacyLabelResult needs) or {ok: false, error}.
async function lookupLegacy(requestId, senderUrl) {
  const url = `${ibpApi(senderUrl)}/inmates/by-request/${encodeURIComponent(requestId)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return { ok: true, inmate: null };
    if (!res.ok) return { ok: false, error: `IBP server HTTP ${res.status}` };
    const d = await res.json();
    const req = (d.requests || []).find((r) => r.request_id === requestId);
    return {
      ok: true,
      inmate: {
        jurisdiction: d.jurisdiction, id: d.id, first_name: d.first_name, last_name: d.last_name,
        action: req?.action,
      },
    };
  } catch (e) {
    return { ok: false, error: `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})` };
  }
}

async function lookupIsbn(isbn) {
  const errors = [];
  for (const provider of [isbndb, openLibrary, googleBooks]) {
    try {
      const book = await provider(isbn);
      if (book && book.title) return { ok: true, book };
    } catch (e) {
      errors.push(String(e.message || e));
    }
  }
  return { ok: false, error: errors.length ? errors.join("; ") : "not found" };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "lookupIsbn") {
    lookupIsbn(msg.isbn).then(sendResponse);
    return true; // async response
  }
  if (msg?.type === "lookupLegacy") {
    lookupLegacy(msg.requestId, _sender.url || _sender.tab?.url).then(sendResponse);
    return true;
  }
  if (msg?.type === "keyStatus") {
    // The Google Books key is the required setup step; ISBNdb is optional.
    Promise.all(KEYS.map(getKey)).then(([google, isbndbKey]) =>
      sendResponse({ configured: !!google.key, google: google.source, isbndb: isbndbKey.source }),
    );
    return true;
  }
  if (msg?.type === "keySource") {
    getKey(msg.name).then(({ source }) => sendResponse({ source }));
    return true;
  }
  if (msg?.type === "testProvider") {
    const provider = PROVIDERS[msg.provider];
    if (!provider) return false;
    provider(msg.isbn)
      .then((book) => sendResponse(book ? { ok: true, book } : { ok: false, error: "no match (or no key set)" }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
});
