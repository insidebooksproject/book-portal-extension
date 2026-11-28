// Batch registration: load every Texas book IBP hasn't registered on the
// portal yet (GET /registration-queue) and fill the Add New Shipment form for
// each in turn. The extension fills the form and presses Search Inmate; the
// volunteer checks the inmate dialog and clicks Submit. When the portal's
// success page appears, the book is reported registered to IBP. Skip moves
// on without changing anything; the book comes back in the next batch.
//
// Submit reloads the page, so the batch lives in chrome.storage.local
// ("ibpBatch"):
//   {active, origin, owner, api, done: {key: row}, current: entry|null,
//    searchedSid, message, armed: {key, entry, at, prevId}|null, station}
// origin and owner (the browser's tab id) bind it to the portal and tab
// running it, and api to the IBP server it was loaded from: another tab or
// site never resumes or reports it. Only the worker writes it (background.js,
// "The batch store"), one compare-and-swap at a time on its version; a write
// or report this tab bases on an older version is refused and the tab stops
// (as it does at once when storage.onChanged shows another owner).
// done rows are the queue entry plus {status, message}; status is
// "registered", "skipped", "changed" (saved on the portal but IBP refused to
// mark it) or "unrecorded" (saved on the portal, IBP not told yet).

(() => {
  if (!IBPPortal) return;
  const { el, setValue, pressSearch, DISABLED_HELP } = IBPPortal;
  const KEY = "ibpBatch";
  // This tab's id, from the worker (set at start-up). The stored batch's
  // owner is the tab that runs it.
  let myTab = null;

  let state = null;
  let loaded = false;
  let busy = false;
  let letThrough = false;
  let fillSeq = 0;
  // Bumped when a batch starts, stops or closes; async steps begun before
  // check it after each await and give up if it changed.
  let epoch = 0;

  // This tab's writes and reports run one after another, each based on the
  // version the previous one returned.
  let chain = Promise.resolve();
  function queued(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => null);
    return run;
  }

  // Write the batch through the worker. False (and this tab stops) if
  // another tab changed or took it over meanwhile.
  function save() {
    return queued(async () => {
      if (!state || (state.version !== undefined && !mine())) return false;
      const res = await send({ type: "batchWrite", expectVersion: state.version ?? null, state });
      if (!res?.ok) {
        revoke(res?.state ?? null);
        return false;
      }
      Object.assign(state, { version: res.state.version, owner: res.state.owner, origin: res.state.origin });
      return true;
    });
  }
  const send = async (msg) => {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      return { ok: false, status: 0, error: String(e.message || e), detail: String(e.message || e) };
    }
  };

  // --- UI -----------------------------------------------------------------
  const panel = document.createElement("div");
  panel.id = "ibp-batch-panel";
  panel.hidden = true;
  panel.innerHTML = `
    <div id="ibp-batch-head"></div>
    <div id="ibp-batch-status" role="status"></div>
    <div id="ibp-batch-buttons">
      <button type="button" id="ibp-batch-start">Register books from IBP</button>
      <button type="button" id="ibp-batch-refill">Refill and search again</button>
      <button type="button" id="ibp-batch-skip">Skip this book</button>
      <button type="button" id="ibp-batch-retry">Try again</button>
      <button type="button" id="ibp-batch-stop">Stop batch</button>
      <button type="button" id="ibp-batch-close">Close</button>
      <button type="button" id="ibp-batch-takeover">Continue it here</button>
      <button type="button" id="ibp-batch-discard">Discard it</button>
    </div>
    <div id="ibp-batch-summary"></div>
  `;
  const form = el.title.closest("form");
  form.after(panel);
  const q = (id) => panel.querySelector(`#ibp-batch-${id}`);
  const headEl = q("head");
  const statusEl = q("status");
  const summaryEl = q("summary");
  const buttons = Object.fromEntries(
    ["start", "refill", "skip", "retry", "stop", "close", "takeover", "discard"].map((n) => [n, q(n)]),
  );
  let retryAction = null;
  // The note the current book was filled with (e.g. why Submit was blocked),
  // kept in front of the dialog's prompt.
  let fillNote = "";

  function status(text, kind = "info") {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  }

  // Hide or show scan mode's panel (content.js). While it's hidden (a batch,
  // its summary, or a batch open elsewhere) the batch panel takes its place
  // above the form; otherwise (just the offer) it sits under the form, so
  // scan mode's page still fits a laptop screen.
  function hideScan(hidden) {
    globalThis.IBPScan?.setHidden(hidden);
    if (hidden) form.before(panel);
    else form.after(panel);
  }

  function show(...names) {
    for (const [n, b] of Object.entries(buttons)) b.hidden = !names.includes(n);
  }

  function setBusy(b) {
    busy = b;
    for (const btn of Object.values(buttons)) btn.disabled = b;
  }

  function closeDialogs() {
    for (const d of [el.detail, el.notFound]) if (d?.open) d.close();
  }

  const position = () => {
    const done = Object.keys(state.done).length;
    return `Book ${done + 1} of ${done + (state.remaining || 1)}`;
  };

  function describe(entry) {
    return `${entry.title} by ${entry.author || "(no author)"}, TDCJ # ${normalizeTdcj(entry.tdcj_number)} (${entry.code})`;
  }

  // --- Filling ------------------------------------------------------------
  async function fill(entry, note = "") {
    const seq = ++fillSeq;
    const my = epoch;
    const key = batchKey(entry);
    closeDialogs();
    state.searchedSid = null;
    await save();
    if (seq !== fillSeq || my !== epoch || !mine() || !state.active || !state.current ||
      batchKey(state.current) !== key) return;
    setValue(el.title, entry.title);
    setValue(el.author, entry.author || "");
    setValue(el.sid, ""); // the portal searches by SID if it's filled
    setValue(el.tdcj, normalizeTdcj(entry.tdcj_number) || "");
    headEl.textContent = `${position()}: ${describe(entry)}`;
    show("refill", "skip", "stop");
    fillNote = note;
    status(note || "Searching for the inmate…", note ? "error" : "info");
    const result = await pressSearch(
      () => seq === fillSeq && state?.active && state.current && batchKey(state.current) === key,
    );
    if (result === "disabled") status(DISABLED_HELP + " Fix it in the IBP station, then Skip.", "error");
  }

  // `note`: something to tell the volunteer about the book before this one.
  async function advance(note = "") {
    const my = epoch;
    const stale = () => my !== epoch || !state?.active || !mine();
    setBusy(true);
    try {
      if (!(await retryUnrecorded()) || stale()) return;
      status("Loading the next book from IBP…");
      const res = await send({ type: "batchQueue" });
      if (stale()) return;
      if (res?.ok && state.api && res.api !== state.api) {
        status("The IBP server setting changed during this batch. Stop it and start a new one.", "error");
        show("stop");
        return;
      }
      if (!res?.ok) {
        status(`Couldn't load the books from IBP: ${res?.error}.`, "error");
        retryAction = () => advance(note);
        show("retry", "stop");
        return;
      }
      state.api = res.api;
      state.station = res.station;
      const remaining = res.entries.filter((e) => !(batchKey(e) in state.done));
      state.remaining = remaining.length;
      state.current = nextBatchEntry(res.entries, state.done);
      state.message = "";
      state.armed = null;
      if (!state.current) {
        await finish();
        return;
      }
      if (!(await save()) || stale()) return;
      fill(state.current, note);
    } finally {
      setBusy(false);
    }
  }

  // --- Reporting ----------------------------------------------------------
  // The worker reports the stored row (as submitted) and records the
  // outcome: "registered", "changed" or "retry". Null if this tab no longer
  // owns the batch (nothing was sent).
  function report(key) {
    return queued(async () => {
      if (!mine()) return null;
      const res = await send({ type: "batchReport", expectVersion: state.version, key });
      if (!res?.ok) {
        revoke(res?.state ?? null);
        return null;
      }
      state.done[key] = res.state.done[key];
      state.version = res.state.version;
      return res.outcome;
    });
  }

  // False if the batch stopped being this tab's.
  async function retryUnrecorded() {
    for (const key of Object.keys(state?.done || {})) {
      if (!mine()) return false;
      if (state.done[key].status === "unrecorded" && (await report(key)) === null) return false;
    }
    return mine();
  }

  // --- Ending -------------------------------------------------------------
  function link(code) {
    const a = document.createElement("a");
    a.href = `${state.station || ""}/packages/${encodeURIComponent(code)}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = code;
    return a;
  }

  function renderSummary() {
    const s = batchSummary(state.done);
    summaryEl.replaceChildren();
    const section = (title, rows, note) => {
      if (!rows.length) return;
      const h = document.createElement("h4");
      h.textContent = `${title} (${rows.length})`;
      summaryEl.append(h);
      if (note) {
        const p = document.createElement("p");
        p.textContent = note;
        summaryEl.append(p);
      }
      const ul = document.createElement("ul");
      for (const r of rows) {
        const li = document.createElement("li");
        li.append(link(r.code), ` ${r.title} by ${r.author || "(no author)"}`);
        if (r.message) li.append(` (${r.message})`);
        ul.append(li);
      }
      summaryEl.append(ul);
    };
    section("Registered", s.registered);
    section("Skipped, still not registered", s.skipped,
      "These come back in the next batch. Fix or delete them in IBP first if the portal won't take them.");
    section("Saved on the portal but changed in IBP, so not marked registered", s.changed,
      "Check these packages: the portal has the book as it was when the form was filled.");
    section("Saved on the portal, but IBP wasn't told", s.unrecorded,
      "Press “Try again” to tell IBP. If it can't be told, skip these books in the next batch.");
    headEl.textContent = `Batch finished: ${s.registered.length} registered, ${s.skipped.length} skipped.`;
    retryAction = async () => {
      setBusy(true);
      let still;
      try {
        still = await retryUnrecorded();
      } finally {
        setBusy(false);
      }
      if (still) renderSummary();
    };
    show(...(s.unrecorded.length ? ["retry", "close"] : ["close"]));
  }

  async function finish() {
    epoch++;
    closeDialogs();
    fillSeq++;
    state.active = false;
    state.current = null;
    state.armed = null;
    if (!(await save())) return;
    status("");
    renderSummary();
  }

  async function close() {
    if (!mine()) return;
    epoch++;
    const unrecorded = batchSummary(state.done).unrecorded.length;
    const res = await queued(() => send({ type: "batchRemove", expectVersion: state.version }));
    if (!res?.ok) return revoke(res?.state ?? null);
    if (unrecorded) {
      status("Some saved books aren't recorded in IBP yet; they'll be offered again in the next batch.", "error");
    }
    state = null;
    summaryEl.replaceChildren();
    hideScan(false);
    probe();
  }

  // --- Idle: offer a batch when the IBP server answers ---------------------
  async function probe() {
    if (myTab === null) return; // no tab id: batch mode can't tell its tab apart
    const res = await send({ type: "batchQueue" });
    if (!res?.ok || state?.active) return; // other users of the extension see scan mode only
    panel.hidden = false;
    headEl.textContent = res.entries.length
      ? `IBP: ${res.entries.length} book${res.entries.length === 1 ? "" : "s"} not registered yet.`
      : "IBP: every recorded book is registered.";
    show(...(res.entries.length ? ["start"] : []));
  }

  async function start() {
    epoch++;
    state = {
      active: true, api: "", done: {}, current: null, searchedSid: null, message: "", armed: null, station: "",
    };
    if (!(await save())) return; // another tab started one meanwhile
    panel.hidden = false;
    summaryEl.replaceChildren();
    hideScan(true);
    advance();
  }

  // --- Buttons ------------------------------------------------------------
  buttons.start.addEventListener("click", () => !busy && start());
  buttons.refill.addEventListener("click", () => !busy && state?.current && fill(state.current));
  buttons.skip.addEventListener("click", async () => {
    if (busy || !state?.active || !state.current) return;
    setBusy(true); // until advance() takes over; Stop can't run in between
    const key = batchKey(state.current);
    state.done[key] = { ...state.current, status: "skipped", message: state.message || "" };
    state.current = null;
    closeDialogs();
    if (!(await save())) return;
    advance();
  });
  buttons.retry.addEventListener("click", () => !busy && retryAction?.());
  buttons.stop.addEventListener("click", () => !busy && finish());
  buttons.close.addEventListener("click", () => !busy && close());

  // --- The portal's dialogs -----------------------------------------------
  // Record the SID the batch's own search showed; the Submit check compares
  // against it.
  function onDetailOpen() {
    if (!state?.active || !state.current) return;
    const want = normalizeTdcj(state.current.tdcj_number);
    const shown = el.dialogTdcj?.textContent.trim() || "";
    if (normalizeTdcj(shown) === want) {
      state.searchedSid = el.dialogSid?.textContent.trim() || null;
      save();
      const name = el.dialogName?.textContent.trim();
      const prompt = `Check the inmate${name ? ` (${name})` : ""}, then press Enter or click “Submit Shipment for Inmate”.`;
      status(fillNote ? `${fillNote} ${prompt}` : prompt, fillNote ? "error" : "ok");
    } else {
      state.searchedSid = null;
      save();
      status(`The portal found TDCJ # ${shown || "(none)"}, not ${want}. Cancel, then Refill or Skip.`, "error");
    }
  }

  function onNotFoundOpen() {
    if (!state?.active || !state.current) return;
    state.message = "inmate not found on the portal";
    save();
    status(`No inmate with TDCJ # ${normalizeTdcj(state.current.tdcj_number)} on the portal. ` +
      "Close the dialog and press Skip (the book stays in IBP's queue), or Refill to search again.", "error");
  }

  for (const [dialog, onOpen] of [[el.detail, onDetailOpen], [el.notFound, onNotFoundOpen]]) {
    if (!dialog) continue;
    new MutationObserver(() => dialog.open && onOpen())
      .observe(dialog, { attributes: true, attributeFilter: ["open"] });
  }

  el.cancel?.addEventListener("click", () => {
    if (state?.active && state.current) status("Cancelled. Press Refill to search again, or Skip.");
  });

  // Submit: in batch mode, let the click through only if the form and the
  // dialog still describe the batch book, and record which book it was
  // before the page reloads. Capturing on window runs before the page's own
  // handler on the button; Enter on the button fires click too.
  window.addEventListener("click", async (e) => {
    if (!el.submit || !(e.target instanceof Element) || !e.target.closest("#button_submit_shipment_to_inmate")) return;
    if (letThrough) {
      letThrough = false;
      return;
    }
    if (loaded && !state) return; // scan mode
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!loaded) return;
    if (!(state.active && mine())) {
      // A batch is open here but not run by this tab (taken over, or from
      // another site), or its summary is showing: a save from this tab
      // would never be reported.
      closeDialogs();
      status(mine() ? "Not submitted: close the batch summary first."
        : "Not submitted: the batch is open in another tab. Continue it here or discard it first.", "error");
      return;
    }
    if (!state.current || busy) return;
    const entry = state.current;
    const check = () => el.detail?.open ? checkBeforeSubmit({
      entry,
      fields: { title: el.title.value, author: el.author.value, tdcj: el.tdcj.value },
      dialog: { tdcj: el.dialogTdcj?.textContent.trim(), sid: el.dialogSid?.textContent.trim() },
      searchedSid: state.searchedSid,
    }) : { ok: false, reason: "the inmate dialog isn't open" };
    const first = check();
    if (!first.ok) {
      fill(entry, `Submit blocked: ${first.reason}. The form was refilled; check the inmate again.`);
      return;
    }
    setBusy(true);
    const my = epoch;
    state.armed = {
      key: batchKey(entry), entry, at: Date.now(), tab: myTab,
      prevId: confirmationId(location.href, el.confirmation?.textContent),
    };
    const stored = await save();
    // The page could change while storage was written: check again, then
    // click in the same task so nothing can change in between.
    const again = stored && my === epoch && state?.current === entry && mine()
      ? check() : { ok: false, reason: "the batch changed" };
    if (!again.ok) {
      if (state && mine()) {
        state.armed = null;
        await save();
      }
      setBusy(false);
      if (state?.active && state.current) {
        fill(state.current, `Submit blocked: ${again.reason}. The form was refilled; check the inmate again.`);
      }
      return;
    }
    letThrough = true;
    el.submit.click();
    // The page reloads; if it doesn't (the portal refused on the spot), the
    // next load or Refill sorts it out.
    setTimeout(() => setBusy(false), 5000);
  }, true);

  // --- Start up -----------------------------------------------------------
  // Is the stored batch this tab's, on this site?
  function mine() {
    return Boolean(state && myTab !== null && state.origin === location.origin && state.owner === myTab);
  }

  // A batch from another tab or site: leave it alone, but let the volunteer
  // continue it here (same site) or discard it.
  function showForeign() {
    hideScan(true);
    const sameSite = state.origin === location.origin;
    headEl.textContent = sameSite
      ? "A batch is open in another tab. Finish it there, or continue it in this tab."
      : `A batch from ${state.origin} is still open. Finish it there, or discard it.`;
    status("");
    show(...(sameSite ? ["takeover", "discard"] : ["discard"]));
  }

  // Takeover and Discard are refused by the worker while the other tab has
  // a Submit pending (that tab must confirm it), or if the batch changed.
  buttons.takeover.addEventListener("click", async () => {
    if (busy || !state || mine() || state.origin !== location.origin) return;
    setBusy(true);
    const res = await queued(() => send({
      type: "batchWrite", expectVersion: state.version, state: { ...state, armed: null }, takeover: true,
    }));
    setBusy(false);
    if (!res?.ok) return refused(res);
    epoch++;
    state = res.state;
    resume();
  });
  buttons.discard.addEventListener("click", async () => {
    if (busy || !state || mine()) return;
    setBusy(true);
    const res = await queued(() => send({ type: "batchRemove", expectVersion: state.version }));
    setBusy(false);
    if (!res?.ok) return refused(res);
    state = null;
    hideScan(false);
    probe();
  });

  function refused(res) {
    state = res?.state ?? null;
    if (!state) {
      hideScan(false);
      return probe();
    }
    showForeign();
    status(res?.state?.armed ? "The other tab is submitting a book. Wait for its success page, then try again."
      : "The batch changed in the other tab; try again.", "error");
  }

  async function resume() {
    hideScan(true);
    panel.hidden = false;
    status("");
    if (!state.active) return renderSummary();
    const armed = state.armed;
    state.armed = null;
    let note = "";
    if (armed) {
      const text = el.confirmation?.textContent.trim() || "";
      const nav = performance.getEntriesByType("navigation")[0];
      const navType = nav?.type;
      if (armed.tab === myTab && submissionConfirmed({
        armed, text, id: confirmationId(location.href, text), navType, redirectCount: nav?.redirectCount ?? 0,
        kept: IBPPortal.loadedWith, now: Date.now(),
      })) {
        state.done[armed.key] = { ...armed.entry, status: "unrecorded", message: "" };
        state.current = null;
        if (!(await save())) return;
        setBusy(true);
        status("Saved on the portal. Recording it in IBP…");
        const outcome = await report(armed.key);
        setBusy(false);
        if (outcome === null) return;
        const row = state.done[armed.key];
        if (outcome === "changed") {
          note = `Saved on the portal, but IBP didn't mark “${row.title}” registered: ${row.message}.`;
        } else if (outcome !== "registered") {
          note = `Saved on the portal, but IBP wasn't told about “${row.title}” (${row.message}); it'll be tried again.`;
        }
        await advance(note);
        return;
      }
      if (navType === "navigate" && text && !portalSaved(text)) {
        state.message = text; // the portal refused it: show its message
        note = `The portal said: ${text}`;
      } else {
        note = "The page changed before the portal confirmed this book. Check the portal's " +
          "shipment history: if it's there, Skip it here; if not, Submit again.";
      }
    }
    if (!(await save())) return;
    if (state.current) fill(state.current, note);
    else advance();
  }

  // Another tab took the batch over (or it was discarded or closed there):
  // stop here at once.
  function revoke(stored) {
    if (stored && myTab !== null && stored.owner === myTab && stored.origin === location.origin &&
        state?.owner !== undefined && stored.version !== state?.version) {
      // Still this tab's, just newer than what it had (e.g. a report the page
      // before a reload finished meanwhile): carry on from the stored batch.
      epoch++;
      fillSeq++;
      setBusy(false);
      state = stored;
      resume();
      return;
    }
    epoch++;
    fillSeq++;
    setBusy(false);
    closeDialogs();
    state = stored || null;
    summaryEl.replaceChildren();
    if (state) showForeign();
    else {
      hideScan(false);
      probe();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(KEY in changes) || !loaded) return;
    const stored = changes[KEY].newValue;
    if (stored && stored.owner === myTab && stored.origin === location.origin) return; // this tab's own write
    if (mine()) {
      revoke(stored);
    } else if (!busy && (state || stored)) {
      // Watching another tab's batch: keep up with it (and let go when it closes).
      revoke(stored);
    }
  });

  (async () => {
    const got = await send({ type: "batchGet" });
    myTab = got?.tabId ?? null;
    state = got?.state ?? null;
    loaded = true;
    if (!state) return probe();
    panel.hidden = false;
    if (!mine()) return showForeign();
    resume();
  })();
})();
