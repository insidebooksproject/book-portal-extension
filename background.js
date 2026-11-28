// Looks up title/author for an ISBN (or a UPC), and the inmate for an old
// package label, records books the portal saved in IBP, and serves batch
// registration (the queue of books to register, and reporting one
// registered). Runs in the background script because content scripts can't
// make cross-origin requests.
//
// ISBNs are looked up on the IBP server (GET /api/books/{isbn}), which asks
// ISBNdb, Open Library, Google Books and the Library of Congress and has
// Claude merge their answers. The API keys stay on the server. If the server
// can't be reached, Open Library (no key needed) is asked directly.

// batch-core.js (registrationOutcome, ARM_TTL_MS), shared with the content
// scripts, is loaded before this file by the manifest's background "scripts".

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

// --- The batch store ------------------------------------------------------
// The batch in progress lives in chrome.storage.local ("ibpBatch") and only
// this worker writes it, one operation at a time, so a tab's read-check-write
// can't interleave with another tab's. Every write names the version it was
// based on (compare-and-swap) and is checked against the sender's tab and
// site, which the browser sets and a page can't forge.
const BATCH_KEY = "ibpBatch";
let batchChain = Promise.resolve();
function serial(fn) {
  const run = batchChain.then(fn, fn);
  batchChain = run.catch(() => {});
  return run;
}

const storedBatch = async () => (await chrome.storage.local.get(BATCH_KEY))[BATCH_KEY] || null;
const freshArmElsewhere = (b, tabId) => b?.armed && Date.now() - b.armed.at < ARM_TTL_MS && b.armed.tab !== tabId;

// Returns {ok: true, state} or {ok: false, state, error} (state: the stored batch).
async function batchWrite({ expectVersion, state, takeover }, sender) {
  const tabId = sender.tab?.id;
  const origin = originOf(sender.url || sender.tab?.url);
  if (tabId === undefined || !(origin === PORTAL_ORIGIN || isMockOrigin(origin))) {
    return { ok: false, state: null, error: "batch registration only runs on the Book Portal" };
  }
  return serial(async () => {
    const stored = await storedBatch();
    if (expectVersion === null) {
      if (stored) return { ok: false, state: stored, error: "a batch is already open" };
    } else {
      if (!stored || stored.version !== expectVersion || stored.origin !== origin) {
        return { ok: false, state: stored, error: "the batch changed in another tab" };
      }
      if (stored.owner !== tabId) {
        if (!takeover) return { ok: false, state: stored, error: "the batch is open in another tab" };
        // A Submit the other tab let through is that tab's to confirm.
        if (freshArmElsewhere(stored, tabId)) {
          return { ok: false, state: stored, error: "the other tab is submitting a book" };
        }
      }
    }
    const next = { ...state, origin, owner: tabId, version: (stored?.version || 0) + 1 };
    await chrome.storage.local.set({ [BATCH_KEY]: next });
    return { ok: true, state: next };
  });
}

// Remove the batch (Close by its tab, or Discard from another tab or site;
// not while another tab's Submit is pending). Returns {ok, state}.
async function batchRemove({ expectVersion }, sender) {
  const tabId = sender.tab?.id;
  return serial(async () => {
    const stored = await storedBatch();
    if (!stored) return { ok: true, state: null };
    if (stored.version !== expectVersion || tabId === undefined || freshArmElsewhere(stored, tabId)) {
      return { ok: false, state: stored };
    }
    await chrome.storage.local.remove(BATCH_KEY);
    return { ok: true, state: null };
  });
}

// Report one saved book registered to IBP, from the stored batch row (so the
// title and revision are the ones that were submitted), by the tab that owns
// the batch, to the server the batch was loaded from. Updates the row's
// status: "registered", "changed" (IBP refused: edited or deleted meanwhile)
// or "unrecorded" (not told; try again). Returns {ok, state, outcome}; ok
// false (nothing sent) if the batch changed or isn't this tab's.
async function batchReport({ expectVersion, key }, sender) {
  const tabId = sender.tab?.id;
  const server = await batchServer(sender.url || sender.tab?.url);
  return serial(async () => {
    const stored = await storedBatch();
    const row = stored?.done?.[key];
    if (!server || !stored || stored.version !== expectVersion || stored.owner !== tabId || !row ||
        stored.origin !== originOf(sender.url || sender.tab?.url)) {
      return { ok: false, state: stored };
    }
    let res;
    if (stored.api !== server.api) {
      res = { status: 0, detail: "this batch was loaded from another IBP server" };
    } else {
      const url = `${server.api}/requests/${encodeURIComponent(row.code)}/items/` +
        `${encodeURIComponent(row.item_id)}/registrations`;
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision: row.revision }),
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
        res = { status: r.status, detail: r.ok ? "" : await errorDetail(r) };
      } catch (e) {
        res = { status: 0, detail: unreachable(e) };
      }
    }
    const outcome = registrationOutcome(res);
    const status = { registered: "registered", changed: "changed", retry: "unrecorded" }[outcome];
    const message = outcome === "registered" ? "" : res.detail || `HTTP ${res.status}`;
    const next = {
      ...stored, version: stored.version + 1,
      done: { ...stored.done, [key]: { ...row, status, message } },
    };
    await chrome.storage.local.set({ [BATCH_KEY]: next });
    return { ok: true, state: next, outcome };
  });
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
  if (msg?.type === "batchGet") {
    // The stored batch and the browser's id for the sender's tab (the
    // batch's owner; a tab opened from another doesn't share it).
    // Behind any write or report in progress, so it's never older than them.
    serial(storedBatch).then((state) => sendResponse({ state, tabId: sender.tab?.id ?? null }));
    return true;
  }
  if (msg?.type === "batchWrite") {
    batchWrite(msg, sender).then(sendResponse);
    return true;
  }
  if (msg?.type === "batchRemove") {
    batchRemove(msg, sender).then(sendResponse);
    return true;
  }
  if (msg?.type === "batchReport") {
    batchReport(msg, sender).then(sendResponse);
    return true;
  }
  if (msg?.type === "batchQueue") {
    batchQueue(senderUrl).then(sendResponse);
    return true;
  }
});

// Versions before 0.5 kept lookup API keys in local storage (from the options
// page); they are no longer used, so don't leave them lying around.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(["googleBooksKey", "isbndbKey"]).catch(() => {});
});
