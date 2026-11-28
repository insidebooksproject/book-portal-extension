// Adds a scan box to the Book Portal's Add New Shipment form. Scan (or type
// and press Enter) an ISBN and an IBP package label (or bare TDCJ number) in
// either order: the ISBN fills title/author, the label's inmate ID fills the
// TDCJ # field, and once both are in
// it presses the portal's own "Search Inmate". The volunteer checks the
// inmate dialog and clicks "Submit Shipment for Inmate" themselves.

// Errors go to the background script, which sends them to the IBP server
// (POST /api/client-errors) and drops what it can't send. Every failure the
// volunteer is shown that isn't normal handling (a book not found, a scan
// that isn't a barcode, an unknown old label) is reported, as are uncaught
// errors: Firefox doesn't pass a content script's to the page's error
// events, so each listener is wrapped in guard(), and async calls that
// aren't awaited in detach(). Messages name no inmate; a package goes by its
// code in data.
function reportError(level, msg, { exc = null, data = null } = {}) {
  try {
    chrome.runtime.sendMessage({ type: "reportError", event: { level, logger: "content", msg, exc, data } })
      .catch(() => {});
  } catch {
    // the extension was reloaded or removed: nowhere to send it
  }
}
const guard = reportingGuard((err) => {
  const what = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  reportError("ERROR", `uncaught: ${what}`, { exc: errorStack(err) });
});
const detach = guard.detach;

guard(() => {
  const VENDOR = "Inside Book Project";
  const MAXLEN = 100; // portal's title/author maxlength
  // Titles with no ISBN that IBP sends often: each gets a button that fills
  // it in as the book.
  const PRESETS = [
    { id: "ibp-resource-guide", button: "Resource Guide", title: "Resource Guide", author: "Inside Books Project" },
    // Sylvia Rivera Law Project zine (2017):
    // https://srlp.org/wp-content/uploads/2017/05/Self-Care-on-the-Inside-Guide.pdf
    { id: "ibp-self-care", button: "Self-Care Zine", title: "Self-Care on the Inside", author: "Everett Redente" },
  ];

  const $ = (id) => document.getElementById(id);
  const titleEl = $("bookTitle");
  const authorEl = $("bookAuthor");
  const vendorEl = $("bookVendor");
  const dateEl = $("dateOrdered");
  const sidEl = $("sid");
  const tdcjEl = $("tdcj");
  const searchBtn = $("button_search_inmate");
  if (!titleEl || !authorEl || !vendorEl || !tdcjEl || !searchBtn) {
    // The scripts run on every protected page, but the shipment page (also
    // the one a refused submit answers with) must have the form.
    if (/ShipmentEntry\.action$/.test(location.pathname)) {
      const ids = { bookTitle: titleEl, bookAuthor: authorEl, bookVendor: vendorEl, tdcj: tdcjEl, button_search_inmate: searchBtn };
      reportError("ERROR", "shipment form fields missing: the portal's page may have changed",
        { data: { missing: Object.keys(ids).filter((k) => !ids[k]) } });
    }
    return;
  }

  let haveBook = false;
  let haveInmate = false;
  let lookupSeq = 0;
  // The book's ISBN (from an ISBN scan, or a UPC the server knows), and the
  // package's request code when the inmate came from a TEX package label.
  // With a code, a book the portal saves is recorded in IBP for that package
  // (POST /api/requests/{code}/portal-registrations). A typed TDCJ # or an old
  // numeric label has no code, so nothing is recorded.
  let bookIsbn = null;
  let packageCode = null;
  // A UPC (with add-on) the IBP server didn't know. If the next book scan is
  // an ISBN that looks up, the server saves it as this UPC's ISBN.
  let pendingUpc = null;
  // A warning about the book: the lookup had low confidence. status() adds it
  // to every status line up to the submit, so the volunteer sees it while
  // checking the inmate; any new book scan, Clear or hand edit drops it.
  let bookCheck = null;
  const LOW_CHECK = { text: "Low confidence: check the title and author.", re: /Low confidence/ };
  // Volunteers usually register several books for one inmate in a row, so
  // after a submit the inmate carries over: the next book scan searches the
  // same TDCJ #, and the inmate dialog says it's the same inmate. A label or
  // TDCJ # scan, Clear or a hand edit of the TDCJ # ends it. The tab's
  // sessionStorage (cleared when the tab closes) carries it across the reload
  // that follows each submit: SUBMITTING_KEY is the inmate being submitted,
  // LAST_KEY the last one submitted and their book count.
  let sameInmate = null; // { tdcj, name, count, code }
  const SUBMITTING_KEY = "ibp-submitting";
  const LAST_KEY = "ibp-last-inmate";
  const books = (n) => `${n} book${n === 1 ? "" : "s"}`;
  // Shipments the portal confirmed from this tab, newest first, kept in the
  // tab's sessionStorage like the carry-over. The panel beside the form lists
  // the last HISTORY_SHOWN; the inmate dialog warns about a book already sent
  // to the same inmate (the portal can't undo a shipment).
  const HISTORY_KEY = "ibp-history";
  const HISTORY_MAX = 200;
  const HISTORY_SHOWN = 10;
  const sessionHistory = () => readSession(HISTORY_KEY) ?? [];
  const sameTitle = (a, b) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  // How long after Submit the portal's confirmation still counts (a slow
  // portal; a page loaded much later is not that submit's answer).
  const SUBMIT_WINDOW_MS = 10 * 60 * 1000;
  const FIND_ISBN = "If the book has an ISBN barcode (look inside the front cover), scan that, or type the ISBN; " +
    "otherwise type the title and author.";

  // --- UI -----------------------------------------------------------------
  const panel = document.createElement("div");
  panel.id = "ibp-scan-panel";
  panel.innerHTML = `
    <label for="ibp-scan-input">Scan ISBN and package label (or TDCJ #)</label>
    <div class="ibp-scan-row">
      <input id="ibp-scan-input" type="text" autocomplete="off" spellcheck="false">
      <button type="button" id="ibp-scan-clear">Clear</button>
    </div>
    <div class="ibp-preset-row">
      ${PRESETS.map((p) => `<button type="button" id="${p.id}">${p.button}</button>`).join("")}
    </div>
    <div id="ibp-scan-status" role="status"></div>
    <div id="ibp-scan-warning" class="ibp-hidden" role="alert"></div>
  `;
  // The panel goes above the form, as wide as its rows: scan, then see the
  // fields fill in below, top to bottom. With the page trimmed (compactPage,
  // reorderRows) Search Inmate still fits on a laptop screen.
  const form = titleEl.closest("form");
  const layout = document.createElement("div");
  layout.id = "ibp-layout";
  form.parentNode.insertBefore(layout, form);
  layout.append(panel, form);
  compactPage(form);
  reorderRows(form);
  if (form.style.width) layout.style.width = form.style.width;
  // The session's history goes in the space to the right (below in a narrow
  // window).
  const pageRow = document.createElement("div");
  pageRow.id = "ibp-page";
  layout.before(pageRow);
  const historyEl = document.createElement("aside");
  historyEl.id = "ibp-history";
  pageRow.append(layout, historyEl);

  const input = panel.querySelector("#ibp-scan-input");
  const statusEl = panel.querySelector("#ibp-scan-status");

  // An empty status shows the idle prompt instead (on load, after Clear).
  const IDLE = "Scan a book, or the package label.";
  let statusGen = 0; // counts status() calls, so a late answer doesn't overwrite a newer line
  function status(text, kind = "info") {
    statusGen++;
    if (bookCheck && text && !bookCheck.re.test(text)) text += ` ${bookCheck.text}`;
    statusEl.textContent = text || IDLE;
    statusEl.dataset.kind = text ? kind : "idle";
  }

  // Set a value so the page's own listeners see it.
  function setValue(el, value) {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Trim the portal's page so the whole form fits on a laptop screen: hide
  // the "* Indicates Required Field / Complete all required ... fields"
  // lines, and put the button row under the heading (Logout on the real
  // portal) beside the heading.
  function compactPage(form) {
    for (const el of form.children) {
      if (/Indicates Required Field/i.test(el.textContent) && !el.contains(titleEl)) el.classList.add("ibp-hidden");
    }
    const heading = form.closest(".panel, main")?.querySelector("h1");
    const row = heading?.nextElementSibling;
    if (row?.tagName === "DIV" && row.children.length && [...row.children].every((c) => c.matches("a.btn"))) {
      const top = document.createElement("div");
      top.className = "ibp-heading-row";
      heading.before(top);
      top.append(heading, row);
    }
  }

  function readSession(key) {
    try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
  }
  function writeSession(key, value) {
    try {
      if (value == null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage blocked: no carry-over */ }
  }

  // Show the rows as Title, Author, TDCJ #, then Vendor and Date Ordered
  // (the same all session), then the Search Inmate button. Only the display
  // order changes: the portal's blocks (book rows, inmate rows) are flattened
  // into one column with the portal's own row gap and width, and the rows
  // keep their place in the page, so the portal's scripts don't notice. Tab
  // still goes through the fields in the portal's order.
  function reorderRows(form) {
    const bookRows = titleEl.closest(".form-container");
    const inmateRows = tdcjEl.closest(".form-container");
    const rows = [titleEl, authorEl, tdcjEl, vendorEl, dateEl].map((el) => el?.closest(".form-row"));
    const buttons = searchBtn.parentElement;
    if (!bookRows || !inmateRows || bookRows === inmateRows || rows.some((r) => !r) ||
        !form.contains(bookRows) || !form.contains(inmateRows) || !inmateRows.contains(buttons)) return;
    const { rowGap, width } = getComputedStyle(bookRows);
    for (const box of [bookRows, inmateRows]) {
      for (let el = box; el !== form; el = el.parentElement) el.classList.add("ibp-flatten");
    }
    form.classList.add("ibp-rows");
    form.style.rowGap = rowGap;
    form.style.width = width;
    [...rows, buttons].forEach((el, i) => { el.style.order = i + 1; });
  }

  // Vendor is always IBP and Date Ordered always today, so both are set and
  // their rows hidden (the portal still reads the fields). If the portal ever
  // drops the IBP vendor, Vendor stays visible so it can still be picked,
  // and a warning that stays in the scan panel says why.
  function setDefaults() {
    const opt = [...vendorEl.options].find((o) => o.text.trim() === VENDOR);
    if (opt) {
      if (vendorEl.value !== opt.value) setValue(vendorEl, opt.value);
      hideField(vendorEl);
    } else {
      const warning = panel.querySelector("#ibp-scan-warning");
      warning.textContent = `The portal's vendor list no longer has “${VENDOR}”, so the extension can't ` +
        "fill in Vendor. Pick the vendor by hand in the Vendor field, and tell whoever looks after " +
        "the IBP scanner extension.";
      warning.classList.remove("ibp-hidden");
      reportError("ERROR", `portal vendor list has no "${VENDOR}"`);
    }
    // The page blocks typing in the date field; setting .value works.
    if (dateEl) {
      const today = todayIso();
      if (dateEl.value !== today) dateEl.value = today;
      hideField(dateEl);
    }
  }
  function hideField(el) {
    const row = el.closest(".form-row");
    // Without the portal's label/input rows, hide the field and its label.
    const parts = row ? [row] : [el, ...(el.labels ?? [])];
    for (const part of parts) part.classList.add("ibp-hidden");
  }

  // The portal keeps Search Inmate disabled until its own validation, which
  // runs on a ~300 ms timer, passes (title and author 3-100 characters, a
  // vendor, a date, an 8-digit SID or TDCJ #). Clicking it before then does
  // nothing, so wait for it to enable.
  const ENABLE_TIMEOUT_MS = 3000;
  let searchSeq = 0;
  async function maybeSearch() {
    if (!(haveBook && haveInmate)) return;
    const seq = ++searchSeq;
    setDefaults();
    const start = performance.now();
    while (searchBtn.disabled && performance.now() - start < ENABLE_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 50));
      if (seq !== searchSeq || !(haveBook && haveInmate)) return; // superseded or cleared
    }
    if (searchBtn.disabled) {
      // Fields that should pass the portal's checks (a short title typed by
      // hand is the volunteer's to fix) mean the portal's checks changed.
      const len = (el) => el.value.trim().length;
      const valid = [titleEl, authorEl].every((el) => len(el) >= 3 && len(el) <= MAXLEN) &&
        /^\d{8}$/.test(tdcjEl.value.trim()) && vendorEl.value !== "";
      if (valid) reportError("ERROR", "portal didn't enable Search Inmate for valid fields");
      status("The portal hasn't enabled “Search Inmate”. Check the fields: title and author need " +
        "at least 3 characters, and the TDCJ # 8 digits.", "error");
      return;
    }
    status(sameInmate
      ? `Same inmate as the last book (${sameInmate.name}): check this book is for them, ` +
        "then press Enter (or click “Submit Shipment for Inmate”)."
      : "Check the inmate, then press Enter (or click “Submit Shipment for Inmate”).", "ok");
    searchBtn.click();
  }

  async function handleIsbn(isbn) {
    const seq = ++lookupSeq;
    const learnUpc = pendingUpc;
    pendingUpc = null;
    bookCheck = null;
    haveBook = false;
    bookIsbn = isbn; // still the book's ISBN if the title is typed by hand
    setValue(titleEl, "");
    setValue(authorEl, "");
    status(`Looking up ISBN ${isbn}…`);
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "lookupIsbn", isbn });
    } catch (e) {
      res = { ok: false, error: String(e.message || e) };
    }
    if (seq !== lookupSeq) return; // a newer scan superseded this one
    if (!res?.ok) {
      status(`No book found for ISBN ${isbn} (${res?.error}). Type the title and author by hand.`, "error");
      titleEl.focus();
      return;
    }
    setValue(titleEl, res.book.title.slice(0, MAXLEN));
    setValue(authorEl, res.book.author.slice(0, MAXLEN));
    haveBook = true;
    bookCheck = res.book.confidence === "low" ? LOW_CHECK : null;
    const unsure = bookCheck ? ` ${LOW_CHECK.text}` : "";
    status(`Book: ${res.book.title} (${res.book.source}).${unsure}${haveInmate ? "" : " Now scan the package label."}`, "ok");
    if (learnUpc) recordUpc(learnUpc, isbn);
    detach(maybeSearch());
  }

  // Save a UPC's ISBN on the server, in the background: whatever happens,
  // the volunteer carries on.
  function recordUpc(code, isbn) {
    chrome.runtime.sendMessage({ type: "recordUpc", code, isbn }).then(
      (r) => { if (!r?.ok) console.warn(`IBP: couldn't save UPC ${code} → ISBN ${isbn}: ${r?.error}`); },
      (e) => console.warn(`IBP: couldn't save UPC ${code} → ISBN ${isbn}: ${e.message || e}`),
    );
  }

  // A retail UPC (some mass-market paperbacks have no ISBN barcode on the
  // cover): ask the IBP server, which knows the UPCs (with their add-on)
  // that volunteers' ISBN scans have saved. An unknown one with an add-on is
  // saved under the next ISBN that looks up.
  async function handleUpc(scan) {
    const code = upcCode(scan);
    const seq = ++lookupSeq;
    pendingUpc = null;
    bookCheck = null;
    haveBook = false;
    bookIsbn = null;
    setValue(titleEl, "");
    setValue(authorEl, "");
    status(`Looking up UPC ${code}…`);
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "lookupUpc", code });
    } catch (e) {
      res = { ok: false, reason: "unavailable", error: String(e.message || e) };
    }
    if (seq !== lookupSeq) return; // a newer scan superseded this one
    if (!res?.ok) {
      if (res?.reason === "nobook") {
        bookIsbn = res.isbn;
        status(`UPC ${code} is ISBN ${res.isbn}, but the IBP server has no title for it. Type the title and author.`, "error");
        titleEl.focus();
      } else if (res?.reason === "notfound") {
        const learn = upcLearnable(code);
        if (learn) pendingUpc = code;
        status(`That's the book's UPC, not its ISBN, and the IBP server doesn't know it yet. ${FIND_ISBN}` +
          (learn ? " An ISBN scanned or typed next is saved for this UPC, for the next copy." : ""), "error");
      } else if (res?.reason === "invalid") {
        status(`That's the book's UPC, not its ISBN, and the IBP server can't look it up. ${FIND_ISBN}`, "error");
      } else {
        status(`That's the book's UPC, not its ISBN, and the IBP server couldn't look it up (${res?.error}). ${FIND_ISBN}`, "error");
      }
      return;
    }
    setValue(titleEl, res.book.title.slice(0, MAXLEN));
    setValue(authorEl, res.book.author.slice(0, MAXLEN));
    haveBook = true;
    bookIsbn = res.isbn;
    bookCheck = res.book.confidence === "low" ? LOW_CHECK : null;
    const unsure = bookCheck ? ` ${LOW_CHECK.text}` : "";
    status(`Book: ${res.book.title} (${res.book.source}), found from UPC ${code} as ISBN ${res.isbn}.` +
      `${unsure}${haveInmate ? "" : " Now scan the package label."}`, "ok");
    detach(maybeSearch());
  }

  function handleTdcj(tdcj, label = `TDCJ # ${tdcj}`, code = null) {
    legacySeq++; // a pending old-label lookup must not overwrite this
    sameInmate = null;
    packageCode = code;
    setValue(sidEl, ""); // the portal searches by SID if it's filled
    setValue(tdcjEl, tdcj);
    haveInmate = true;
    status(`${label}${haveBook ? "" : ". Now scan the ISBN."}`, "ok");
    detach(maybeSearch());
  }

  // Old package label: ask the IBP server which inmate the request was for.
  let legacySeq = 0;
  async function handleLegacy(requestId) {
    const seq = ++legacySeq;
    sameInmate = null;
    packageCode = null;
    haveInmate = false;
    setValue(tdcjEl, "");
    status(`Old package label ${requestId}: looking it up on the IBP server…`);
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "lookupLegacy", requestId });
    } catch (e) {
      res = { ok: false, error: String(e.message || e) };
    }
    if (seq !== legacySeq) return; // a newer label scan superseded this one
    const r = res?.ok ? legacyLabelResult(requestId, res.inmate) : { ok: false, reason: res?.error };
    if (!r.ok) {
      status(`Old package label ${requestId}: ${r.reason}. ` +
        "Type the inmate's 8-digit TDCJ # (with leading zeros) and press Enter.", "error");
      return;
    }
    handleTdcj(r.tdcj, `Old label ${requestId} → ${r.name}, TDCJ # ${r.tdcj}`);
  }

  // Keystroke times since the last Enter, to tell a scanner's burst (a few
  // ms per character) from typing.
  let keyTimes = [];
  const SCAN_GAP_MS = 50;
  function wasScanned() {
    if (keyTimes.length < 3) return false;
    for (let i = 1; i < keyTimes.length; i++) {
      if (keyTimes[i] - keyTimes[i - 1] > SCAN_GAP_MS) return false;
    }
    return true;
  }

  input.addEventListener("keydown", guard((e) => {
    if (e.key !== "Enter") {
      if (e.key.length === 1) keyTimes.push(performance.now());
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const raw = input.value;
    const scanned = wasScanned();
    keyTimes = [];
    input.value = "";
    const scan = classifyScan(raw, { scanned });
    if (scan.kind === "isbn") detach(handleIsbn(scan.isbn));
    else if (scan.kind === "tdcj") handleTdcj(scan.tdcj, undefined, scan.code ?? null);
    else if (scan.kind === "legacy") detach(handleLegacy(scan.requestId));
    else if (scan.kind === "upc") detach(handleUpc(scan));
    else if (scan.reason !== "empty") status(`“${raw.trim()}”: ${scan.reason}.`, "error");
  }));

  panel.querySelector("#ibp-scan-clear").addEventListener("click", guard(() => {
    lookupSeq++;
    legacySeq++;
    pendingUpc = null;
    bookCheck = null;
    sameInmate = null;
    bookIsbn = packageCode = null;
    haveBook = haveInmate = false;
    for (const el of [titleEl, authorEl, sidEl, tdcjEl]) if (el) setValue(el, "");
    status("");
    input.focus();
  }));

  // A preset button (a title with no ISBN) fills it in as the book.
  for (const preset of PRESETS) {
    panel.querySelector(`#${preset.id}`).addEventListener("click", guard(() => {
      lookupSeq++; // a pending book lookup must not overwrite it
      pendingUpc = null;
      bookCheck = null;
      bookIsbn = null;
      setValue(titleEl, preset.title);
      setValue(authorEl, preset.author);
      haveBook = true;
      status(`Book: ${preset.title} (${preset.author}).` +
        `${haveInmate ? "" : " Now scan the package label."}`, "ok");
      input.focus();
      detach(maybeSearch());
    }));
  }

  // Hand-typed title or TDCJ # also count.
  titleEl.addEventListener("input", guard((e) => {
    haveBook = titleEl.value.trim() !== "";
    if (e.isTrusted) bookCheck = null; // typed by the volunteer, not set by a lookup
  }));
  tdcjEl.addEventListener("input", guard((e) => {
    haveInmate = tdcjEl.value.trim() !== "";
    if (e.isTrusted) sameInmate = packageCode = null; // typed by the volunteer
    renderHistory();
  }));

  // The history table: rows for the TDCJ # in the form are highlighted.
  function renderHistory() {
    const rows = sessionHistory();
    const current = tdcjEl.value.trim();
    const el = (tag, text, cls) => {
      const e = document.createElement(tag);
      if (text != null) e.textContent = text;
      if (cls) e.className = cls;
      return e;
    };
    const heading = el("div", `Sent from this tab${rows.length ? ` (${rows.length})` : ""}`, "ibp-history-title");
    if (!rows.length) {
      historyEl.replaceChildren(heading, el("div", "Nothing yet. Shipments show here once the portal confirms them.", "ibp-history-empty"));
      return;
    }
    const table = el("table");
    const head = table.createTHead().insertRow();
    for (const h of ["Time", "Inmate", "Title"]) head.append(el("th", h));
    const body = table.createTBody();
    for (const r of rows.slice(0, HISTORY_SHOWN)) {
      const tr = body.insertRow();
      if (current && r.tdcj === current) tr.className = "ibp-current";
      const inmate = `${r.name} (${r.tdcj})`;
      for (const text of [clock(r.time), inmate, r.title]) {
        const td = el("td", text);
        td.title = text; // the full text when it's cut short
        tr.append(td);
      }
    }
    const parts = [heading, table];
    if (rows.length > HISTORY_SHOWN) parts.push(el("div", `Showing the last ${HISTORY_SHOWN}.`, "ibp-history-empty"));
    historyEl.replaceChildren(...parts);
  }

  // --- Keyboard -----------------------------------------------------------
  // Tab and Shift+Tab go through the fields in the order they're shown
  // (reorderRows changes only the display order), starting from the scan box
  // and wrapping around; Esc goes back to the scan box. Neither applies while
  // a portal dialog is open (there Esc is Cancel, which also returns here).
  const otherVendorEl = $("otherVendorInput");
  const tabOrder = () => [input, titleEl, authorEl, tdcjEl, vendorEl, otherVendorEl, dateEl, searchBtn]
    .filter((el) => el && !el.disabled && el.checkVisibility());
  // The panel's buttons are for the mouse; Tab skips them.
  for (const b of panel.querySelectorAll("button")) b.tabIndex = -1;
  const dialogOpen = () => [...document.querySelectorAll("dialog")].some((d) => d.open);
  document.addEventListener("keydown", guard((e) => {
    if (dialogOpen() || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Tab") {
      const order = tabOrder();
      const i = order.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      order[(i + (e.shiftKey ? -1 : 1) + order.length) % order.length].focus();
    } else if (e.key === "Escape" && document.activeElement !== input) {
      e.preventDefault();
      input.focus();
    }
  }), true);

  // Enter in Title, Author or TDCJ # (after fixing one by hand) carries on:
  // with the book and inmate in it searches, otherwise it goes back to the
  // scan box for what's missing. A short TDCJ # gets its leading zeros.
  for (const el of [titleEl, authorEl, tdcjEl]) {
    el.addEventListener("keydown", guard((e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      const typed = tdcjEl.value.trim();
      if (el === tdcjEl && /^\d{1,7}$/.test(typed)) setValue(tdcjEl, typed.padStart(8, "0"));
      if (haveBook && haveInmate) {
        detach(maybeSearch());
        return;
      }
      input.focus();
      status(haveBook ? "Now scan the package label." : haveInmate ? "Now scan the ISBN." :
        "Scan the ISBN and the package label.");
    }));
  }

  // After a dialog closes (submit reloads the page; cancel doesn't), go back
  // to the scan box.
  for (const id of ["dialog_inmate_detail", "dialog_no_inmate_found"]) {
    $(id)?.addEventListener("close", guard(() => input.focus()));
  }

  // The portal leaves focus on Cancel when the inmate dialog opens. Move it to
  // Submit so the volunteer can check the name and press Enter.
  const detail = $("dialog_inmate_detail");
  const submitBtn = $("button_submit_shipment_to_inmate");
  if (detail && submitBtn) {
    // A carried-over inmate gets a warning in the dialog, so a book from the
    // next package isn't submitted for the last package's inmate.
    const note = document.createElement("p");
    note.id = "ibp-same-inmate";
    note.className = "ibp-hidden";
    // A book already sent to this inmate from this tab gets a warning too.
    const dupNote = document.createElement("p");
    dupNote.id = "ibp-duplicate";
    dupNote.className = "ibp-hidden";
    const heading = detail.querySelector("h3");
    if (heading) heading.after(dupNote, note);
    else detail.prepend(dupNote, note);

    // The dialog covers the form, so it repeats the book (and any warning
    // about it) under the inmate's details, in the dialog's own row style.
    const bookBox = document.createElement("div");
    bookBox.id = "ibp-dialog-book";
    const bookRow = (label) => {
      const row = document.createElement("div");
      row.className = "form-row";
      const b = document.createElement("b");
      b.textContent = label;
      const value = document.createElement("span");
      value.className = "form-input";
      row.append(b, value);
      bookBox.append(row);
      return value;
    };
    const titleOut = bookRow("Title:");
    const authorOut = bookRow("Author:");
    const bookNote = document.createElement("p");
    bookNote.id = "ibp-dialog-book-check";
    bookNote.className = "ibp-hidden";
    bookBox.append(bookNote);
    const buttonRow = submitBtn.parentElement;
    if (buttonRow !== detail) buttonRow.before(bookBox);
    else submitBtn.before(bookBox);

    new MutationObserver(guard(() => {
      if (!detail.open) return;
      const tdcj = tdcjEl.value.trim();
      const dup = sessionHistory().find((h) => h.tdcj === tdcj && sameTitle(h.title, titleEl.value));
      dupNote.classList.toggle("ibp-hidden", !dup);
      if (dup) {
        dupNote.textContent = `Already sent from this tab: “${dup.title}” to ${dup.name} at ${clock(dup.time)}. ` +
          "The portal can't undo a shipment: press Cancel unless a second copy is meant.";
      }
      titleOut.textContent = titleEl.value;
      authorOut.textContent = authorEl.value;
      bookNote.classList.toggle("ibp-hidden", !bookCheck);
      if (bookCheck) bookNote.textContent = bookCheck.text;
      note.classList.toggle("ibp-hidden", !sameInmate);
      if (sameInmate) {
        note.textContent = `Same inmate as the last book (${books(sameInmate.count)} so far). ` +
          "If this book is from another package, press Cancel and scan its label.";
      }
      setTimeout(() => submitBtn.focus(), 0); // after the page's own focus()
    })).observe(detail, { attributes: true, attributeFilter: ["open"] });

    // Remember what's being submitted, for the carry-over after the reload
    // and to record the book in IBP once the portal confirms it. `shown` is
    // the confirmation number already on the page (from the last submit), so
    // only a new one counts.
    submitBtn.addEventListener("click", guard(() => {
      const tdcj = tdcjEl.value.trim();
      if (tdcj) {
        writeSession(SUBMITTING_KEY, {
          tdcj, name: $("inmateName")?.textContent.trim() || "", title: titleEl.value.trim(),
          author: authorEl.value.trim(), isbn: bookIsbn, code: packageCode,
          shown: shownConfirmation(), time: Date.now(),
        });
      }
    }), true);

    // A barcode scanned while the dialog is open ends in Enter, which would
    // submit without anyone checking the inmate. Scanners type a burst of keys
    // a few ms apart; ignore an Enter that arrives right after other keys.
    let lastKey = 0;
    detail.addEventListener("keydown", guard((e) => {
      const now = performance.now();
      if (e.key === "Enter" && now - lastKey < 100) {
        e.preventDefault();
        e.stopPropagation();
        status("Ignored a scan while the inmate dialog was open: check the inmate, then press Enter or click Submit.", "error");
      }
      if (e.key.length === 1) lastKey = now;
    }), true);
  }

  // After a submit the portal reloads with the last book's title and author
  // kept (to send it to more recipients) and the vendor reset. Each package
  // gets its own book here, so clear them: a stale title must not ride along
  // with the next inmate.
  if ($("div_shipment_confirmation_message")) {
    setValue(titleEl, "");
    setValue(authorEl, "");
  }
  // The SID # row is hidden (content.css). Hide the rest of the inmate
  // section's text too (the "Search Inmate" heading, the "SID # or TDCJ #
  // must be entered before searching" hint and the "-OR-" row): the TDCJ #
  // field and the Search Inmate button are all volunteers need.
  const inmateBox = sidEl?.closest("#div_inmate_search");
  if (inmateBox) {
    inmateBox.querySelector("h2")?.classList.add("ibp-hidden");
    for (const row of inmateBox.querySelectorAll(".form-row")) {
      if (row.textContent.trim() === "-OR-") row.classList.add("ibp-hidden");
    }
    for (const i of inmateBox.querySelectorAll("i")) {
      if (!/must be entered before searching/i.test(i.textContent)) continue;
      const wrap = i.parentElement;
      const onlyHint = wrap !== inmateBox && wrap.tagName === "SPAN" && wrap.children.length === 1;
      (onlyHint ? wrap : i).classList.add("ibp-hidden");
    }
  }
  if (sidEl) setValue(sidEl, "");
  setDefaults();
  status("");

  // Right after a successful submit (not on a later reload), carry the inmate
  // over to the next book, and record the book in IBP if it came with a
  // package label (submitOutcome in scan.js decides). The book is recorded
  // in IBP only with a confirmation number: if the portal's wording ever
  // hides it, the shipment still counts here, as it always has. If the page
  // that answers a submit has no confirmation message at all, whether the
  // portal saved it is unknown: nothing is recorded or carried over, and the
  // volunteer is told to check.
  const submitted = readSession(SUBMITTING_KEY);
  writeSession(SUBMITTING_KEY, null);
  const message = $("div_shipment_confirmation_message")?.textContent ?? null;
  const confirmation = confirmationNumber(message);
  const navigation = performance.getEntriesByType?.("navigation")?.[0]?.type;
  const outcome = submitOutcome({ submitted, message, navigation, windowMs: SUBMIT_WINDOW_MS });
  if (outcome === "saved") {
    const last = readSession(LAST_KEY);
    const count = last?.tdcj === submitted.tdcj ? last.count + 1 : 1;
    writeSession(HISTORY_KEY, [submitted, ...sessionHistory()].slice(0, HISTORY_MAX));
    sameInmate = { tdcj: submitted.tdcj, name: submitted.name, count, code: submitted.code ?? null };
    writeSession(LAST_KEY, sameInmate);
    setValue(tdcjEl, sameInmate.tdcj);
    haveInmate = true;
    packageCode = sameInmate.code;
    const carried = `Same inmate: ${sameInmate.name} (TDCJ # ${sameInmate.tdcj}), ${books(count)} so far. ` +
      "Scan the next book, or the next package's label.";
    status(carried, "ok");
    if (submitted.code && confirmation) {
      detach(recordInIbp(submitted, confirmation, carried));
    } else if (submitted.code) {
      reportError("ERROR", "not recorded in IBP: the portal's message shows no confirmation number",
        { data: { package: submitted.code } });
      status(`${carried} Not recorded in IBP for package ${submitted.code}: the portal's message shows no ` +
        "confirmation number. Tell whoever looks after the IBP scanner extension.", "error");
    }
  } else {
    writeSession(LAST_KEY, null);
    if (outcome === "refused") {
      // Most likely the portal refused it (its own checks), but its wording
      // may have changed: a warning, with no text from the message.
      reportError("WARNING", "portal didn't confirm the shipment",
        { data: { refused: shipmentRefused(message), package: submitted.code ?? null } });
      status("The portal didn't confirm that shipment (see its message), so nothing was recorded in IBP.", "error");
    } else if (outcome === "unconfirmed") {
      // No inmate data: whether a package label came with it, and whether
      // the page is the portal's redirect after a save (?shipment.id=).
      reportError("ERROR", "portal confirmation not found after submit", {
        data: { withPackage: Boolean(submitted.code), redirected: /[?&]shipment\.id=/.test(location.search) },
      });
      status("Couldn't tell whether the portal saved that shipment" +
        (submitted.code ? ", so it wasn't recorded in IBP" : "") +
        ". Check the portal's shipment list, and tell whoever looks after the IBP scanner extension.", "error");
    }
  }
  renderHistory();
  input.focus();

  // The confirmation number in the portal's message on this page, if it is
  // a success message.
  function shownConfirmation() {
    return confirmationNumber($("div_shipment_confirmation_message")?.textContent);
  }

  // Record a book the portal saved in IBP, for its package. The background
  // worker sends it, and keeps it to retry if the IBP server can't be
  // reached. The result is added to the status line unless something newer
  // has replaced it.
  async function recordInIbp(book, confirmation, line) {
    status(`${line} Recording it in IBP…`, "ok");
    const gen = statusGen;
    let res;
    try {
      res = await chrome.runtime.sendMessage({
        type: "recordRegistration",
        code: book.code,
        report: {
          isbn: book.isbn ?? null, title: book.title, author: book.author,
          tdcj_number: book.tdcj, confirmation_number: confirmation,
        },
      });
    } catch (e) {
      res = { ok: false, error: String(e.message || e) };
    }
    const result = res?.ok ? `Recorded in IBP for package ${book.code}.` :
      `Not recorded in IBP for package ${book.code} (${res?.error})` +
      (res?.queued ? "; it's retried with the next book." : "; tell whoever looks after IBP.");
    if (gen === statusGen) status(`${line} ${result}`, res?.ok ? "ok" : "error");
    else if (!res?.ok) console.warn(`IBP: ${result}`);
  }
})();
