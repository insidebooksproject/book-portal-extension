// Looks up title/author for an ISBN (or a UPC), and the inmate for an old
// package label, and records books the portal saved in IBP.
// Runs in the background script because content scripts can't make
// cross-origin requests.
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

// Some mass-market paperbacks carry only a retail UPC (+ add-on) on the
// cover. The IBP server maps it to an ISBN (GET /api/books/upc/{code}, code =
// UPC + add-on) from the UPCs volunteers have saved. Returns {ok: true, isbn,
// book} or {ok: false, reason, error}, reason "notfound" (no ISBN known),
// "nobook" (with isbn: its ISBN is known, but not the book), "invalid" or
// "unavailable" (server unreachable or failing). No Open Library fallback: it
// doesn't know UPCs.
async function lookupUpc(code, senderUrl) {
  try {
    const res = await fetch(`${await ibpApi(senderUrl)}/books/upc/${encodeURIComponent(code)}`, {
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 404) {
      // "no_book": the UPC's ISBN is known but there are no book details
      // for it. Anything else (including no body) is "no_isbn".
      const d = await res.json().catch(() => null);
      if (d?.reason === "no_book" && /^\d{13}$/.test(d.isbn || "")) {
        return { ok: false, reason: "nobook", isbn: d.isbn, error: "no book details for its ISBN" };
      }
      return { ok: false, reason: "notfound", error: "no ISBN known" };
    }
    if (res.status === 422) return { ok: false, reason: "invalid", error: "not a valid UPC" };
    if (!res.ok) return { ok: false, reason: "unavailable", error: `IBP server HTTP ${res.status}` };
    const b = await res.json();
    return {
      ok: true,
      isbn: b.isbn,
      book: {
        title: b.title,
        author: b.author || "",
        source: SOURCE_NAMES[b.source] || b.source,
        confidence: b.confidence || null,
      },
    };
  } catch (e) {
    return {
      ok: false, reason: "unavailable",
      error: `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})`,
    };
  }
}

// Save a UPC's ISBN on the IBP server (PUT /api/books/upc/{code}, 204), after
// a UPC it didn't know was followed by an ISBN that looked up. Returns
// {ok: true} or {ok: false, error}; 409 means it already maps to another ISBN.
async function recordUpc(code, isbn, senderUrl) {
  try {
    const res = await fetch(`${await ibpApi(senderUrl)}/books/upc/${encodeURIComponent(code)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isbn }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { ok: true };
    return { ok: false, error: `IBP server HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: `can't reach the IBP server (${e.message || e})` };
  }
}

// A book the portal saved, for a package scanned by its TEX label: record it
// in IBP (POST /api/requests/{code}/portal-registrations), which marks the
// package's matching book registered or adds it. Never follows a redirect.
// Returns {ok: true}, or {ok: false, error, retry} (retry: the server
// couldn't be reached or failed, so trying again later may work; a 4xx
// refusal won't change).
async function postRegistration(api, code, report) {
  try {
    const res = await fetch(`${api}/requests/${encodeURIComponent(code)}/portal-registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { ok: true };
    const d = await res.json().catch(() => null);
    const detail = typeof d?.detail === "string" ? d.detail.replace(/\.$/, "") : `IBP server HTTP ${res.status}`;
    return { ok: false, error: detail, retry: res.status >= 500 };
  } catch (e) {
    return {
      ok: false, retry: true,
      error: `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})`,
    };
  }
}

// Reports that couldn't reach the IBP server wait in local storage
// (PENDING_KEY, at most MAX_PENDING, oldest dropped) with the API they were
// for, and are retried with the next report to that same API, so a demo's
// reports never go to the real server or the other way round. One storage
// update at a time (pendingLock), as reports can overlap.
const PENDING_KEY = "pendingRegistrations";
const MAX_PENDING = 100;
let pendingLock = Promise.resolve();
function withPending(fn) {
  const run = pendingLock.then(async () => {
    const pending = (await chrome.storage.local.get(PENDING_KEY))[PENDING_KEY] ?? [];
    const next = await fn(pending);
    if (next) await chrome.storage.local.set({ [PENDING_KEY]: next.slice(-MAX_PENDING) });
  });
  pendingLock = run.catch(() => {});
  return run;
}

async function retryPending(api) {
  await withPending(async (pending) => {
    const keep = [];
    for (const p of pending) {
      if (p.api !== api) { keep.push(p); continue; }
      const r = await postRegistration(p.api, p.code, p.report);
      if (!r.ok && r.retry) keep.push(p);
      else if (!r.ok) console.warn(`IBP: dropped a queued registration for ${p.code}: ${r.error}`);
    }
    return keep;
  });
}

async function recordRegistration(code, report, senderUrl) {
  const api = await ibpApi(senderUrl);
  const r = await postRegistration(api, code, report);
  if (!r.ok && r.retry) {
    await withPending(async (pending) => [...pending, { api, code, report, time: Date.now() }]);
    return { ok: false, error: r.error, queued: true };
  }
  // The server answered, so try any queued reports for it (in the background).
  retryPending(api).catch((e) => console.warn(`IBP: retrying queued registrations: ${e.message || e}`));
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const senderUrl = sender.url || sender.tab?.url;
  if (msg?.type === "lookupIsbn") {
    lookupIsbn(msg.isbn, senderUrl).then(sendResponse);
    return true; // async response
  }
  if (msg?.type === "lookupUpc") {
    lookupUpc(msg.code, senderUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === "recordUpc") {
    recordUpc(msg.code, msg.isbn, senderUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === "recordRegistration") {
    recordRegistration(msg.code, msg.report, senderUrl).then(sendResponse);
    return true;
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
