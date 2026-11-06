// Looks up title/author for an ISBN and the inmate for an old package label,
// and serves batch registration (the queue of books to register, and
// reporting one registered). Runs in the service worker because content
// scripts can't make cross-origin requests.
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

const PORTAL_ORIGIN = "https://bookportal.tdcj.texas.gov";

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (_) {
    return null; // no sender URL (e.g. the options page)
  }
}

const isMockOrigin = (origin) => MOCK_ORIGINS.some((re) => re.test(origin || ""));

async function configuredServer() {
  const { serverUrl } = await chrome.storage.local.get("serverUrl");
  return serverUrl || DEFAULT_SERVER;
}

async function ibpApi(senderUrl) {
  const origin = originOf(senderUrl);
  if (isMockOrigin(origin)) return `${origin}/api`;
  return `${await configuredServer()}/api`;
}

// Batch registration marks real books registered, so it talks to the
// configured IBP server only for the real portal, as the message's sender
// (set by the browser, not the page) shows. The mock portal gets its own
// /api, as for lookups, so a demo can never mark real books. Anything else
// is refused. Returns {api, station} (station: where the IBP frontend's
// package pages are) or null.
async function batchServer(senderUrl) {
  const origin = originOf(senderUrl);
  if (isMockOrigin(origin)) return { api: `${origin}/api`, station: origin };
  if (origin === PORTAL_ORIGIN) {
    const server = await configuredServer();
    return { api: `${server}/api`, station: server };
  }
  return null;
}

const unreachable = (e) =>
  `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})`;

async function errorDetail(res) {
  try {
    const d = (await res.json()).detail;
    return typeof d === "string" ? d : JSON.stringify(d);
  } catch (_) {
    return `HTTP ${res.status}`;
  }
}

// Returns {ok: true, entries, station} or {ok: false, error}.
async function batchQueue(senderUrl) {
  const server = await batchServer(senderUrl);
  if (!server) return { ok: false, error: "batch registration only runs on the Book Portal" };
  try {
    // No redirects: they could carry a demo's request to another server.
    const res = await fetch(`${server.api}/registration-queue`, {
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, error: `IBP server: ${await errorDetail(res)}` };
    const entries = await res.json();
    if (!Array.isArray(entries)) return { ok: false, error: "IBP server: unexpected answer" };
    return { ok: true, entries, station: server.station, api: server.api };
  } catch (e) {
    return { ok: false, error: unreachable(e) };
  }
}

// Report one book registered. `api` is the server the batch was loaded
// from; a report for any other server (a demo's batch on the real portal, or
// the server setting changed mid-batch) is refused. Returns {ok, status,
// detail}; status 0 if the server couldn't be reached or the report was
// refused.
async function batchRegister({ code, itemId, revision, api }, senderUrl) {
  const server = await batchServer(senderUrl);
  if (!server) return { ok: false, status: 0, detail: "batch registration only runs on the Book Portal" };
  if (api !== server.api) return { ok: false, status: 0, detail: "this batch was loaded from another IBP server" };
  const url = `${server.api}/requests/${encodeURIComponent(code)}/items/${encodeURIComponent(itemId)}/registrations`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    return { ok: res.ok, status: res.status, detail: res.ok ? "" : await errorDetail(res) };
  } catch (e) {
    return { ok: false, status: 0, detail: unreachable(e) };
  }
}

// Old package labels carry only the legacy request ID; ibp-backend maps it to
// the inmate. Returns {ok: true, inmate} (inmate null if there is no such request; only
// the fields legacyLabelResult needs) or {ok: false, error}.
async function lookupLegacy(requestId, senderUrl) {
  const url = `${await ibpApi(senderUrl)}/requests/legacy/${encodeURIComponent(requestId)}/inmate`;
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
    return { ok: false, error: unreachable(e) };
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
  if (msg?.type === "whoAmI") {
    // The browser's id for the sender's tab: batch mode's owner (a page
    // can't forge it, and a tab opened from another doesn't share it).
    sendResponse({ tabId: sender.tab?.id ?? null });
    return;
  }
  if (msg?.type === "batchQueue") {
    batchQueue(senderUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === "batchRegister") {
    batchRegister(msg, senderUrl).then(sendResponse);
    return true;
  }
});

// Versions before 0.5 kept lookup API keys in local storage (from the options
// page); they are no longer used, so don't leave them lying around.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(["googleBooksKey", "isbndbKey"]).catch(() => {});
});
