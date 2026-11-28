// Looks up title/author for an ISBN (or a UPC), and the inmate for an old
// package label, records books the portal saved in IBP, and sends errors to
// the IBP server.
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

// Errors go to the same IBP server (or the mock's /api) as an event of IBP's
// shared format (POST /api/client-errors; report.js builds it). Each message
// goes at most once a minute. A report that fails (no server, an older
// server without the endpoint, over its limit) is dropped without a word:
// it must never throw or report itself. Network failures aren't reported
// (the server can't be reached to take them), nor what the extension
// handles as normal (a book not found, an unknown UPC or old label).
const VERSION = chrome.runtime.getManifest().version;
const limiter = reportLimiter();

// api: the IBP server's API to send it to, if not the one for pageUrl.
async function sendReport(fields, pageUrl, api = null) {
  try {
    if (!limiter.allow(`${fields.level}|${fields.logger}|${fields.msg}`)) return;
    const body = JSON.stringify(buildReport(fields, { version: VERSION, pageUrl }));
    await fetch(`${api ?? await ibpApi(pageUrl)}/client-errors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch (_) {
    // dropped: see above
  }
}

function reportError(fields, pageUrl, api = null) {
  sendReport(fields, pageUrl, api);
}

// An IBP server answer the extension doesn't expect (a 5xx, an odd status,
// or a body it can't read), for the report's data: its status, and which
// call it was (a stable operation name the digest can tell calls apart by).
const OPS = {
  legacy: "api.inmates.by-request.get",
  isbn: "api.books.get",
  upc: "api.books.upc.get",
  recordUpc: "api.books.upc.put",
  registration: "api.requests.portal-registrations.post",
};
const httpData = (res, operation, extra = {}) => ({ ...extra, status: res.status, operation });

// Uncaught errors in the background script itself.
self.addEventListener("error", (e) => {
  reportError({ level: "ERROR", logger: "background", msg: `uncaught: ${e.message}`, exc: errorStack(e.error) });
});
self.addEventListener("unhandledrejection", (e) => {
  const err = e.reason;
  reportError({
    level: "ERROR", logger: "background",
    msg: `unhandled rejection: ${err?.message ?? String(err)}`, exc: errorStack(err),
  });
});

// Old package labels carry only the legacy request ID; ibp-backend maps it to
// the inmate. Returns {ok: true, inmate} (inmate null if there is no such request; only
// the fields legacyLabelResult needs) or {ok: false, error}.
async function lookupLegacy(requestId, senderUrl) {
  const url = `${await ibpApi(senderUrl)}/inmates/by-request/${encodeURIComponent(requestId)}`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return { ok: true, inmate: null };
    if (!res.ok) {
      reportError({ level: "ERROR", logger: "background.legacy", msg: `old label lookup failed: IBP server HTTP ${res.status}`,
        data: httpData(res, OPS.legacy) }, senderUrl);
      return { ok: false, error: `IBP server HTTP ${res.status}` };
    }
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
    if (res?.ok) {
      reportError({ level: "ERROR", logger: "background.legacy", msg: "old label lookup failed: unreadable answer",
        exc: errorStack(e), data: httpData(res, OPS.legacy) }, senderUrl);
    }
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
  // An IBP server failure worth reporting, once we know whether Open Library
  // covered for it (a WARNING) or the volunteer was told (an ERROR).
  let failure = null;
  let res;
  try {
    res = await fetch(`${await ibpApi(senderUrl)}/books/${encodeURIComponent(isbn)}`, {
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
    failure = { msg: `book lookup failed: IBP server HTTP ${res.status}`, data: httpData(res, OPS.isbn) };
  } catch (e) {
    serverError = `can't reach the IBP server (${e.name === "TimeoutError" ? "timed out" : e.message || e})`;
    if (res?.ok) failure = { msg: "book lookup failed: unreadable answer", exc: errorStack(e), data: httpData(res, OPS.isbn) };
  }
  const fallback = await (async () => {
    try {
      const book = await openLibrary(isbn);
      if (book?.title) {
        return { ok: true, book: { ...book, source: `${book.source}; ${serverError}`, confidence: null } };
      }
      return { ok: false, error: `${serverError}; not found on Open Library` };
    } catch (e) {
      return { ok: false, error: `${serverError}; ${e.message || e}` };
    }
  })();
  if (failure) {
    reportError({ level: fallback.ok ? "WARNING" : "ERROR", logger: "background.isbn", ...failure,
      msg: fallback.ok ? `${failure.msg}; used Open Library` : failure.msg }, senderUrl);
  }
  return fallback;
}

// Some mass-market paperbacks carry only a retail UPC (+ add-on) on the
// cover. The IBP server maps it to an ISBN (GET /api/books/upc/{code}, code =
// UPC + add-on) from the UPCs volunteers have saved. Returns {ok: true, isbn,
// book} or {ok: false, reason, error}, reason "notfound" (no ISBN known),
// "nobook" (with isbn: its ISBN is known, but not the book), "invalid" or
// "unavailable" (server unreachable or failing). No Open Library fallback: it
// doesn't know UPCs.
async function lookupUpc(code, senderUrl) {
  let res;
  try {
    res = await fetch(`${await ibpApi(senderUrl)}/books/upc/${encodeURIComponent(code)}`, {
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
    if (!res.ok) {
      reportError({ level: "ERROR", logger: "background.upc", msg: `UPC lookup failed: IBP server HTTP ${res.status}`,
        data: httpData(res, OPS.upc) }, senderUrl);
      return { ok: false, reason: "unavailable", error: `IBP server HTTP ${res.status}` };
    }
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
    if (res?.ok) {
      reportError({ level: "ERROR", logger: "background.upc", msg: "UPC lookup failed: unreadable answer",
        exc: errorStack(e), data: httpData(res, OPS.upc) }, senderUrl);
    }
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
    if (res.status !== 409) {
      reportError({ level: "WARNING", logger: "background.upc", msg: `UPC save failed: IBP server HTTP ${res.status}`,
        data: httpData(res, OPS.recordUpc, { upc: code }) }, senderUrl);
    }
    return { ok: false, error: `IBP server HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: `can't reach the IBP server (${e.message || e})` };
  }
}

// A book the portal saved, for a package scanned by its TEX label: record it
// in IBP (POST /api/requests/{code}/portal-registrations), which marks the
// package's matching book registered or adds it. Never follows a redirect.
// Returns {ok: true}, or {ok: false, error, detail, retry, status} (retry:
// the server couldn't be reached or failed, so trying again later may work;
// a 4xx refusal won't change; detail: the server's own reason, from a JSON
// answer only, never an HTML error page).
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
    const detail = typeof d?.detail === "string" ? d.detail.replace(/\.$/, "") : null;
    return { ok: false, error: detail ?? `IBP server HTTP ${res.status}`, detail, retry: res.status >= 500, status: res.status };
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

// A failed registration's report data: the server's detail only if it gave
// one (report.js cuts it short).
const registrationData = (code, r, extra = {}) => ({
  package: code, status: r.status, operation: OPS.registration, ...(r.detail ? { detail: r.detail } : {}), ...extra,
});

async function retryPending(api) {
  await withPending(async (pending) => {
    const keep = [];
    for (const p of pending) {
      if (p.api !== api) { keep.push(p); continue; }
      const r = await postRegistration(p.api, p.code, p.report);
      if (!r.ok && r.retry) keep.push(p);
      else if (!r.ok) {
        console.warn(`IBP: dropped a queued registration for ${p.code}: ${r.error}`);
        reportError({ level: "ERROR", logger: "background.registration", msg: `dropped a queued book registration: HTTP ${r.status}`,
          data: registrationData(p.code, r) }, null, p.api);
      }
    }
    return keep;
  });
}

async function recordRegistration(code, report, senderUrl) {
  const api = await ibpApi(senderUrl);
  const r = await postRegistration(api, code, report);
  // The volunteer is told it wasn't recorded: an error, unless the server
  // couldn't be reached (then it can't take the report either).
  if (!r.ok && r.status) {
    reportError({
      level: "ERROR", logger: "background.registration",
      msg: r.retry ? `book registration failed: HTTP ${r.status}` : `book registration refused: HTTP ${r.status}`,
      data: registrationData(code, r, { queued: r.retry }),
    }, senderUrl);
  }
  if (!r.ok && r.retry) {
    await withPending(async (pending) => [...pending, { api, code, report, time: Date.now() }]);
    return { ok: false, error: r.error, queued: true };
  }
  // The server answered, so try any queued reports for it (in the background).
  retryPending(api).catch((e) => console.warn(`IBP: retrying queued registrations: ${e.message || e}`));
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

const HANDLERS = {
  lookupIsbn: (msg, senderUrl) => lookupIsbn(msg.isbn, senderUrl),
  lookupUpc: (msg, senderUrl) => lookupUpc(msg.code, senderUrl),
  recordUpc: (msg, senderUrl) => recordUpc(msg.code, msg.isbn, senderUrl),
  recordRegistration: (msg, senderUrl) => recordRegistration(msg.code, msg.report, senderUrl),
  lookupLegacy: (msg, senderUrl) => lookupLegacy(msg.requestId, senderUrl),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const senderUrl = sender.url || sender.tab?.url;
  // A content script's error ({level, logger, msg, exc, data}), sent on to
  // the IBP server. No answer.
  if (msg?.type === "reportError") {
    if (msg.event && typeof msg.event.msg === "string") {
      const { level, logger, msg: text, exc, data } = msg.event;
      reportError({ level: level === "WARNING" ? "WARNING" : "ERROR", logger, msg: text, exc, data }, senderUrl);
    }
    return false;
  }
  const handler = Object.hasOwn(HANDLERS, msg?.type) ? HANDLERS[msg.type] : null;
  if (!handler) return false;
  // A handler that throws is reported, and the caller gets {ok: false}
  // rather than no answer.
  Promise.resolve()
    .then(() => handler(msg, senderUrl))
    .catch((e) => {
      reportError({ level: "ERROR", logger: "background", msg: `${msg.type} failed: ${e?.message ?? e}`,
        exc: errorStack(e) }, senderUrl);
      return { ok: false, error: String(e?.message || e) };
    })
    .then(sendResponse);
  return true; // async response
});

// Versions before 0.5 kept lookup API keys in local storage (from the options
// page); they are no longer used, so don't leave them lying around.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(["googleBooksKey", "isbndbKey"]).catch(() => {});
});
