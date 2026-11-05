// Looks up title/author for an ISBN, and the inmate for an old package label.
// Runs in the service worker because content scripts can't make cross-origin
// requests.
//
// ISBNs are looked up on the IBP server (GET /api/books/{isbn}), which asks
// ISBNdb, Open Library, Google Books and the Library of Congress and has
// Claude merge their answers. The API keys stay on the server. If the server
// can't be reached, Open Library (no key needed) is asked directly.

async function openLibrary(isbn) {
  const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Open Library HTTP ${res.status}`);
  const book = (await res.json())[`ISBN:${isbn}`];
  if (!book) return null;
  const title = [book.title, book.subtitle].filter(Boolean).join(": ");
  const author = (book.authors || []).map((a) => a.name).join(", ");
  return { title, author, source: "Open Library" };
}

// The IBP server is reached on the LAN as ibp-server.local, unless the options
// page set another address (serverUrl, e.g. the Pi's tailnet address for
// testing off the LAN). On the mock portal (demo and tests) the mock's own
// /api stands in for it.
const DEFAULT_SERVER = "http://ibp-server.local";
const MOCK_ORIGINS = [/^http:\/\/localhost(:\d+)?$/, /^https:\/\/bookportal\.jstarr\.me$/];

async function ibpApi(senderUrl) {
  try {
    const origin = new URL(senderUrl).origin;
    if (MOCK_ORIGINS.some((re) => re.test(origin))) return `${origin}/api`;
  } catch (_) {
    // no sender URL (e.g. the options page)
  }
  const { serverUrl } = await chrome.storage.local.get("serverUrl");
  return `${serverUrl || DEFAULT_SERVER}/api`;
}

// Old package labels carry only the legacy request ID; ibp-backend maps it to
// the inmate. Returns {ok: true, inmate} (inmate null if there is no such request; only
// the fields legacyLabelResult needs) or {ok: false, error}.
async function lookupLegacy(requestId, senderUrl) {
  const url = `${await ibpApi(senderUrl)}/inmates/by-request/${encodeURIComponent(requestId)}`;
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

// How the server decided on a title, for the status line.
const SOURCE_NAMES = {
  claude: "merged from the lookup sites",
  isbndb: "ISBNdb",
  openlibrary: "Open Library",
  google: "Google Books",
  loc: "Library of Congress",
  manual: "saved by hand",
};

// Returns {ok: true, book: {title, author, source, confidence}} or
// {ok: false, error}. A first lookup waits on several sites and Claude, so it
// gets a longer timeout than the legacy label lookup.
async function lookupIsbn(isbn, senderUrl) {
  let serverError;
  try {
    const res = await fetch(`${await ibpApi(senderUrl)}/books/${encodeURIComponent(isbn)}`, {
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 404) return { ok: false, error: "not found" };
    if (res.status === 422) return { ok: false, error: "not a valid ISBN" };
    if (res.ok) {
      const b = await res.json();
      return {
        ok: true,
        book: {
          title: b.title,
          author: b.author || "",
          source: SOURCE_NAMES[b.source] || b.source,
          confidence: b.confidence || null,
        },
      };
    }
    serverError = `IBP server HTTP ${res.status}`;
  } catch (e) {
    serverError = `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})`;
  }
  try {
    const book = await openLibrary(isbn);
    if (book?.title) {
      return { ok: true, book: { ...book, source: `${book.source}; ${serverError}`, confidence: null } };
    }
    return { ok: false, error: `${serverError}; not found on Open Library` };
  } catch (e) {
    return { ok: false, error: `${serverError}; ${e.message || e}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const senderUrl = sender.url || sender.tab?.url;
  if (msg?.type === "lookupIsbn") {
    lookupIsbn(msg.isbn, senderUrl).then(sendResponse);
    return true; // async response
  }
  if (msg?.type === "lookupLegacy") {
    lookupLegacy(msg.requestId, senderUrl).then(sendResponse);
    return true;
  }
});

// Versions before 0.5 kept lookup API keys in local storage (from the options
// page); they are no longer used, so don't leave them lying around.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(["googleBooksKey", "isbndbKey"]).catch(() => {});
});
