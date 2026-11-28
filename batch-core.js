// Pure helpers for batch registration. Loaded as a classic content script
// (globals) and by Node's test runner (module.exports).

// scan.js's confirmationNumber (a global in the content scripts, loaded
// before this file; not loaded in the background script, which doesn't
// read confirmation numbers).
const readConfirmation = typeof confirmationNumber === "function" ? confirmationNumber // eslint-disable-line no-undef
  : typeof require === "function" ? require("./scan.js").confirmationNumber : () => null;

// A queue entry from ibp-backend's GET /registration-queue:
// {code, item_id, revision, title, author, tdcj_number}.
function batchKey(entry) {
  return `${entry.code}#${entry.item_id}`;
}

// The first book in a freshly loaded queue that this batch hasn't dealt with
// (registered, skipped, or submitted but not yet recorded in IBP).
function nextBatchEntry(queue, done) {
  return queue.find((e) => !(batchKey(e) in done)) || null;
}

// A TDCJ # as the portal shows it: digits, zero-padded to 8. Null if it isn't one.
function normalizeTdcj(s) {
  const digits = String(s ?? "").trim();
  return /^\d{1,8}$/.test(digits) ? digits.padStart(8, "0") : null;
}

const sameText = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();

// Called when the volunteer clicks Submit. The portal posts whatever is in
// the form and the dialog's SID, so let the click through only if both still
// describe the batch book: the title and author fields are the book's, the
// TDCJ # field is the book's inmate, the dialog shows that inmate's TDCJ #,
// and the dialog's SID is the one the batch's own search showed (the portal
// posts the SID, a different number from the TDCJ #).
// Returns {ok: true} or {ok: false, reason}.
function checkBeforeSubmit({ entry, fields, dialog, searchedSid }) {
  if (!sameText(fields.title, entry.title) || !sameText(fields.author, entry.author)) {
    return { ok: false, reason: "the title or author in the form isn't this book's" };
  }
  const tdcj = normalizeTdcj(entry.tdcj_number);
  if (normalizeTdcj(fields.tdcj) !== tdcj) {
    return { ok: false, reason: "the TDCJ # in the form isn't this book's inmate" };
  }
  if (normalizeTdcj(dialog.tdcj) !== tdcj) {
    return { ok: false, reason: `the dialog shows TDCJ # ${dialog.tdcj || "(none)"}, not ${tdcj}` };
  }
  if (!searchedSid || !sameText(dialog.sid, searchedSid)) {
    return { ok: false, reason: "the dialog's inmate isn't the one this book's search found" };
  }
  return { ok: true };
}

// What ibp-backend's answer to POST .../registrations means for the batch.
// `res` is {ok, status, detail} from the background worker (status 0: the
// server couldn't be reached).
// Returns "registered" (recorded now or already), "changed" (edited or
// deleted in IBP since the form was filled; it comes back next batch if
// still there), or "retry" (not recorded; try again).
function registrationOutcome(res) {
  if (res?.status === 201) return "registered";
  if (res?.status === 409 && /already registered/i.test(res.detail || "")) return "registered";
  if (res?.status === 409 || res?.status === 404) return "changed";
  return "retry";
}

// The portal reloads the entry page after a submit; a saved shipment shows
// "Submission successful. Confirmation #: N".
function portalSaved(confirmationText) {
  return /submission successful/i.test(confirmationText || "");
}

// The portal's id for a saved shipment: the success redirect's
// ?shipment.id=N, else the "Confirmation #: N" in its message. Null if none.
function confirmationId(url, text) {
  try {
    const id = new URL(url).searchParams.get("shipment.id");
    if (id) return id;
  } catch (_) {
    // not a URL
  }
  // The real portal's numbers can hold letters (e.g. 8 hex characters).
  return readConfirmation(text);
}

// Did this page load come from the Submit the batch let through? Only the
// portal's post-submit redirect (a navigation that was redirected, not a
// reload, Back, or a link or typed URL to some confirmation page), showing
// success with a confirmation id other than the one on the page the Submit
// was clicked on, and with the submitted book's title and author still in
// the form (the portal keeps them after a save). Anything else is
// unconfirmed: an older success page must not register a book whose save
// never happened.
function submissionConfirmed({ armed, text, id, navType, redirectCount, kept, now }) {
  return Boolean(
    armed && now - armed.at < ARM_TTL_MS && navType === "navigate" && redirectCount > 0 &&
    portalSaved(text) && id && id !== armed.prevId &&
    sameText(kept?.title, armed.entry?.title) && sameText(kept?.author, armed.entry?.author),
  );
}
// A Submit let through more than this long ago doesn't count for a success page.
const ARM_TTL_MS = 10 * 60 * 1000;

// Counts and lists for the end-of-batch summary.
function batchSummary(done) {
  const rows = Object.values(done);
  return {
    registered: rows.filter((r) => r.status === "registered"),
    skipped: rows.filter((r) => r.status === "skipped"),
    // Saved on the portal, but IBP refused to mark them: edited or deleted
    // in IBP after the form was filled.
    changed: rows.filter((r) => r.status === "changed"),
    // Saved on the portal, but IBP couldn't be told (yet).
    unrecorded: rows.filter((r) => r.status === "unrecorded"),
  };
}

if (typeof module !== "undefined") {
  module.exports = {
    batchKey, nextBatchEntry, normalizeTdcj, checkBeforeSubmit, registrationOutcome, portalSaved, batchSummary,
    confirmationId, submissionConfirmed, ARM_TTL_MS,
  };
}
