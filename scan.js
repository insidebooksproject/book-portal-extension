// Pure helpers for classifying scans. Loaded as a classic content script
// (globals) and by Node's test runner (module.exports).

function isbn10Valid(s) {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const d = s[i] === "X" ? 10 : Number(s[i]);
    sum += d * (10 - i);
  }
  return sum % 11 === 0;
}

function isbn13Valid(s) {
  if (!/^97[89]\d{10}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

// UPC-A check digit (12 digits; the same check as an EAN-13 with a leading 0).
function upcValid(s) {
  if (!/^\d{12}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(s[i]) * (i % 2 ? 1 : 3);
  return sum % 10 === 0;
}

// A UPC-A, maybe sent as EAN-13 (leading 0) and maybe with a 2- or 5-digit
// add-on. Returns {upc, addon} or null. ISBN-13s start 978/979 and never
// reach here as 0-prefixed codes, so this can't match a real ISBN barcode.
function parseUpc(s) {
  for (const core of [s.startsWith("0") ? s.slice(1) : null, s]) {
    if (core === null) continue;
    const addon = core.slice(12);
    if ([0, 2, 5].includes(addon.length) && upcValid(core.slice(0, 12))) {
      return { upc: core.slice(0, 12), addon };
    }
  }
  return null;
}

function isbn10To13(s) {
  const core = "978" + s.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}

// Highest legacy request ID (the old app's request autoid, kept as
// Request.request_id by ibp-backend's migrate.py). Labels printed before the
// 2026-11-02 cutover encode just this number; requests made since get no
// legacy ID, so the range is closed.
const LEGACY_MAX_REQUEST_ID = 270049;
// Lowest legacy ID on a package processed in the six months before the
// cutover. No TDCJ inmate with a number in [LEGACY_RECENT_MIN,
// LEGACY_MAX_REQUEST_ID] had a package in that time (checked 2026-11-05), so a
// bare number there, scanned or typed, is taken as an old label.
const LEGACY_RECENT_MIN = 264807;

// Classify one scan or typed entry. `scanned` is true when the characters
// arrived as a barcode scanner's burst rather than typed by hand.
// Returns {kind: "isbn", isbn} (ISBN-13), {kind: "tdcj", tdcj} (with
// `code`, the package's request code, when it was a package label),
// {kind: "legacy", requestId} (an old numeric package label),
// {kind: "upc", upc, addon} (a retail barcode some mass-market paperbacks
// carry instead of the ISBN; addon is "" or its 2/5 digits), or
// {kind: "invalid", reason}.
function classifyScan(raw, { scanned = false } = {}) {
  // IBP package label barcode: JURISDICTION-INMATEID-INDEX, e.g. TEX-1234567-2
  // (backend/ibp/labels.py).
  const pkg = String(raw).trim().toUpperCase().match(/^([A-Z]{3})-(\d{1,8})-(\d+)$/);
  if (pkg) {
    if (pkg[1] !== "TEX") {
      return { kind: "invalid", reason: `${pkg[1]} package: the Book Portal is for TDCJ (TEX) only` };
    }
    // `code` is the request code IBP knows the package by (as
    // ibp-backend's labels.label_package_id writes it), to record the book.
    const tdcj = pkg[2].padStart(8, "0");
    return { kind: "tdcj", tdcj, code: `TEX-${tdcj}-${Number(pkg[3])}` };
  }

  const s = String(raw).toUpperCase().replace(/[\s-]/g, "");
  if (s === "") return { kind: "invalid", reason: "empty" };

  // TDCJ numbers are up to 8 digits (the portal's field maxlength).
  if (/^\d{1,8}$/.test(s)) {
    // Old package labels are a bare Code128 of the request ID, which looks
    // like a TDCJ # (6-digit TDCJ numbers exist too). A scanned bare number
    // in the legacy range is an old label (nothing else scanned here is one);
    // a typed one is too if it's in the recent range. Old labels never have
    // leading zeros, so a number typed with them is always a TDCJ #.
    const n = Number(s);
    if (!s.startsWith("0") && n <= LEGACY_MAX_REQUEST_ID && (scanned || n >= LEGACY_RECENT_MIN)) {
      return { kind: "legacy", requestId: n };
    }
    return { kind: "tdcj", tdcj: s.padStart(8, "0") };
  }
  // A 12-digit entry starting 978/979 typed by hand is an ISBN-13 missing a
  // digit, even if it happens to pass the UPC check.
  if (!scanned && /^97[89]\d{9}$/.test(s)) {
    return { kind: "invalid", reason: "12 digits; an ISBN-13 has 13" };
  }
  if (/^\d+$/.test(s) && !isbn13Valid(s.slice(0, 13))) {
    const upc = parseUpc(s);
    if (upc) return { kind: "upc", ...upc };
  }
  if (s.length === 10) {
    return isbn10Valid(s)
      ? { kind: "isbn", isbn: isbn10To13(s) }
      : { kind: "invalid", reason: "bad ISBN-10 check digit" };
  }
  if (s.length === 13) {
    return isbn13Valid(s)
      ? { kind: "isbn", isbn: s }
      : { kind: "invalid", reason: "not a valid ISBN-13 (978/979)" };
  }
  // Bookland EAN with a 5-digit price add-on (some scanners send it).
  if (s.length === 18 && isbn13Valid(s.slice(0, 13))) {
    return { kind: "isbn", isbn: s.slice(0, 13) };
  }
  return { kind: "invalid", reason: "not an ISBN or TDCJ number" };
}

// The code the IBP server looks a UPC up by: the UPC-A plus any add-on
// (12, 14 or 17 digits).
function upcCode({ upc, addon = "" }) {
  return upc + addon;
}

// Whether the IBP server will learn a UPC's ISBN from a volunteer (PUT
// /api/books/upc/{code}): only codes with an add-on, since a bare UPC is
// often shared by many titles from one publisher.
function upcLearnable(code) {
  return /^\d{12}(\d{2}|\d{5})$/.test(code);
}

// Turn ibp-backend's answer for an old label into a TDCJ # or a reason.
// `inmate` is {jurisdiction, id, first_name, last_name, action} (action: the
// legacy request's, "Filled" or "Tossed"), or null if no such request.
function legacyLabelResult(requestId, inmate) {
  if (!inmate) return { ok: false, reason: `no request ${requestId} on the IBP server` };
  if (inmate.jurisdiction !== "Texas") {
    return { ok: false, reason: `request ${requestId} is a ${inmate.jurisdiction} package; the Book Portal is TDCJ only` };
  }
  if (inmate.action === "Tossed") return { ok: false, reason: `request ${requestId} was tossed, not filled` };
  const name = [inmate.first_name, inmate.last_name].filter(Boolean).join(" ");
  return { ok: true, tdcj: String(inmate.id).padStart(8, "0"), name };
}

// Whether the portal's message after a submit says the shipment was refused
// (the mock's "Shipment NOT saved: …"; the real portal's wording is unknown).
function shipmentRefused(text) {
  return /not saved|error|fail|invalid|unable/i.test(String(text ?? ""));
}

// The confirmation number in the portal's message after a submit
// ("Submission successful.  Confirmation #: 123"), or null if the message
// is a refusal or shows no number.
function confirmationNumber(text) {
  const t = String(text ?? "");
  if (shipmentRefused(t)) return null;
  const m = t.match(/Confirmation\s*(?:#|No\.?|Number)?\s*:?\s*([A-Za-z0-9-]{1,32})\b/i);
  return m ? m[1] : null;
}

// What a shipment page load says about the last submit from this tab.
// submitted: what was remembered at Submit ({tdcj, shown, time, ...}) or
// null; message: the text of the portal's confirmation message, or null if
// the page has none; navigation: how the page was reached ("navigate",
// "reload", "back_forward"). A submit counts as this page's answer if the
// page arrived by navigation (the portal's redirect, not a reload or Back)
// within windowMs of it. Returns
//   "saved":       its answer, with a message that isn't a refusal and whose
//                  confirmation number (if any) isn't the one shown at Submit;
//   "unconfirmed": its answer, but with no message at all (the portal's
//                  markup may have changed), so whether it saved is unknown;
//   "refused":     any other page with a message after a submit (most likely
//                  the portal refused it);
//   null:          no submit to account for.
function submitOutcome({ submitted, message, navigation, now = Date.now(), windowMs }) {
  if (!submitted?.tdcj) return null;
  const answer = now - submitted.time < windowMs && !["reload", "back_forward"].includes(navigation);
  if (message === null || message === undefined) return answer ? "unconfirmed" : null;
  const confirmation = confirmationNumber(message);
  const fresh = confirmation === null || confirmation !== submitted.shown;
  return answer && !shipmentRefused(message) && fresh ? "saved" : "refused";
}

// Local date as YYYY-MM-DD for <input type="date">.
function todayIso(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

if (typeof module !== "undefined") {
  module.exports = { classifyScan, confirmationNumber, shipmentRefused, submitOutcome, upcValid, upcCode, upcLearnable, legacyLabelResult, LEGACY_MAX_REQUEST_ID, LEGACY_RECENT_MIN, isbn10Valid, isbn13Valid, isbn10To13, todayIso };
}
