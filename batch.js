// Batch registration: load every Texas book IBP hasn't registered on the
// portal yet (GET /registration-queue) and fill the Add New Shipment form for
// each in turn. The extension fills the form and presses Search Inmate; the
// volunteer checks the inmate dialog and clicks Submit. When the portal's
// success page appears, the book is reported registered to IBP. Skip moves
// on without changing anything; the book comes back in the next batch.
//
// Submit reloads the page, so the batch lives in chrome.storage.local
// ("ibpBatch"):
//   {active, done: {key: row}, current: entry|null, searchedSid, message,
//    armed: {key, entry, at}|null, station}
// done rows are the queue entry plus {status, message}; status is
// "registered", "skipped", "changed" (saved on the portal but IBP refused to
// mark it) or "unrecorded" (saved on the portal, IBP not told yet).

(() => {
  if (!IBPPortal) return;
  const { el, setValue, pressSearch, DISABLED_HELP } = IBPPortal;
  const KEY = "ibpBatch";
  // A Submit let through more than this long ago doesn't count for a success page.
  const ARM_TTL_MS = 10 * 60 * 1000;

  let state = null;
  let loaded = false;
  let busy = false;
  let letThrough = false;
  let fillSeq = 0;

  const save = () => chrome.storage.local.set({ [KEY]: state });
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
    </div>
    <div id="ibp-batch-summary"></div>
  `;
  const form = el.title.closest("form");
  form.parentNode.insertBefore(panel, form);
  const q = (id) => panel.querySelector(`#ibp-batch-${id}`);
  const headEl = q("head");
  const statusEl = q("status");
  const summaryEl = q("summary");
  const buttons = Object.fromEntries(
    ["start", "refill", "skip", "retry", "stop", "close"].map((n) => [n, q(n)]),
  );
  let retryAction = null;

  function status(text, kind = "info") {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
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
    const key = batchKey(entry);
    closeDialogs();
    state.searchedSid = null;
    await save();
    setValue(el.title, entry.title);
    setValue(el.author, entry.author || "");
    setValue(el.sid, ""); // the portal searches by SID if it's filled
    setValue(el.tdcj, normalizeTdcj(entry.tdcj_number) || "");
    headEl.textContent = `${position()}: ${describe(entry)}`;
    show("refill", "skip", "stop");
    status(note || "Searching for the inmate…", note ? "error" : "info");
    const result = await pressSearch(
      () => seq === fillSeq && state?.active && state.current && batchKey(state.current) === key,
    );
    if (result === "disabled") status(DISABLED_HELP + " Fix it in the IBP station, then Skip.", "error");
  }

  // `note`: something to tell the volunteer about the book before this one.
  async function advance(note = "") {
    setBusy(true);
    try {
      await retryUnrecorded();
      status("Loading the next book from IBP…");
      const res = await send({ type: "batchQueue" });
      if (!res?.ok) {
        status(`Couldn't load the books from IBP: ${res?.error}.`, "error");
        retryAction = () => advance(note);
        show("retry", "stop");
        return;
      }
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
      await save();
      fill(state.current, note);
    } finally {
      setBusy(false);
    }
  }

  // --- Reporting ----------------------------------------------------------
  async function report(key) {
    const row = state.done[key];
    const res = await send({ type: "batchRegister", code: row.code, itemId: row.item_id, revision: row.revision });
    const outcome = registrationOutcome(res);
    if (outcome === "registered") {
      row.status = "registered";
      row.message = "";
    } else if (outcome === "changed") {
      row.status = "changed";
      row.message = res.detail || `HTTP ${res.status}`;
    } else {
      row.status = "unrecorded";
      row.message = res.detail || res.error || "IBP server error";
    }
    await save();
    return row.status;
  }

  async function retryUnrecorded() {
    for (const [key, row] of Object.entries(state.done)) {
      if (row.status === "unrecorded") await report(key);
    }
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
      try {
        await retryUnrecorded();
      } finally {
        setBusy(false);
      }
      renderSummary();
    };
    show(...(s.unrecorded.length ? ["retry", "close"] : ["close"]));
  }

  async function finish() {
    closeDialogs();
    fillSeq++;
    state.active = false;
    state.current = null;
    state.armed = null;
    await save();
    status("");
    renderSummary();
  }

  async function close() {
    if (state && batchSummary(state.done).unrecorded.length) {
      status("Some saved books aren't recorded in IBP yet; they'll be offered again in the next batch.", "error");
    }
    state = null;
    await chrome.storage.local.remove(KEY);
    summaryEl.replaceChildren();
    globalThis.IBPScan?.setHidden(false);
    probe();
  }

  // --- Idle: offer a batch when the IBP server answers ---------------------
  async function probe() {
    const res = await send({ type: "batchQueue" });
    if (!res?.ok || state?.active) return; // other users of the extension see scan mode only
    panel.hidden = false;
    headEl.textContent = res.entries.length
      ? `IBP: ${res.entries.length} book${res.entries.length === 1 ? "" : "s"} not registered yet.`
      : "IBP: every recorded book is registered.";
    show(...(res.entries.length ? ["start"] : []));
  }

  async function start() {
    state = { active: true, done: {}, current: null, searchedSid: null, message: "", armed: null, station: "" };
    await save();
    panel.hidden = false;
    summaryEl.replaceChildren();
    globalThis.IBPScan?.setHidden(true);
    advance();
  }

  // --- Buttons ------------------------------------------------------------
  buttons.start.addEventListener("click", () => !busy && start());
  buttons.refill.addEventListener("click", () => !busy && state?.current && fill(state.current));
  buttons.skip.addEventListener("click", async () => {
    if (busy || !state?.current) return;
    const key = batchKey(state.current);
    state.done[key] = { ...state.current, status: "skipped", message: state.message || "" };
    state.current = null;
    closeDialogs();
    await save();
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
      status(`Check the inmate${name ? ` (${name})` : ""}, then press Enter or click “Submit Shipment for Inmate”.`, "ok");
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
    if (loaded && !state?.active) return; // scan mode
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!loaded || !state.current || busy) return;
    const entry = state.current;
    const check = checkBeforeSubmit({
      entry,
      fields: { title: el.title.value, author: el.author.value, tdcj: el.tdcj.value },
      dialog: { tdcj: el.dialogTdcj?.textContent.trim(), sid: el.dialogSid?.textContent.trim() },
      searchedSid: state.searchedSid,
    });
    if (!check.ok) {
      fill(entry, `Submit blocked: ${check.reason}. The form was refilled; check the inmate again.`);
      return;
    }
    setBusy(true);
    state.armed = { key: batchKey(entry), entry, at: Date.now() };
    await save();
    letThrough = true;
    el.submit.click();
    // The page reloads; if it doesn't (the portal refused on the spot), the
    // next load or Refill sorts it out.
    setTimeout(() => setBusy(false), 5000);
  }, true);

  // --- Start up -----------------------------------------------------------
  (async () => {
    state = (await chrome.storage.local.get(KEY))[KEY] || null;
    loaded = true;
    if (!state) return probe();
    panel.hidden = false;
    if (!state.active) {
      globalThis.IBPScan?.setHidden(true);
      return renderSummary();
    }
    globalThis.IBPScan?.setHidden(true);
    const armed = state.armed;
    state.armed = null;
    if (armed && Date.now() - armed.at < ARM_TTL_MS) {
      const text = el.confirmation?.textContent.trim() || "";
      if (portalSaved(text)) {
        state.done[armed.key] = { ...armed.entry, status: "unrecorded", message: "" };
        state.current = null;
        await save();
        setBusy(true);
        status("Saved on the portal. Recording it in IBP…");
        const outcome = await report(armed.key);
        setBusy(false);
        const row = state.done[armed.key];
        let note = "";
        if (outcome === "changed") {
          note = `Saved on the portal, but IBP didn't mark “${row.title}” registered: ${row.message}.`;
        } else if (outcome !== "registered") {
          note = `Saved on the portal, but IBP wasn't told about “${row.title}” (${row.message}); it'll be tried again.`;
        }
        await advance(note);
        return;
      }
      // The page reloaded without saving: show the portal's message, if any.
      state.message = text;
    }
    await save();
    if (state.current) fill(state.current, state.message ? `The portal said: ${state.message}` : "");
    else advance();
  })();
})();
