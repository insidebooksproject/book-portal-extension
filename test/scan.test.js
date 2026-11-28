const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyScan, confirmationNumber, shipmentRefused, submitOutcome, upcValid, upcCode, upcLearnable, legacyLabelResult, LEGACY_MAX_REQUEST_ID, LEGACY_RECENT_MIN, isbn10To13, todayIso } = require("../scan.js");

test("ISBN-13 passes through", () => {
  assert.deepEqual(classifyScan("9780306406157"), { kind: "isbn", isbn: "9780306406157" });
  assert.deepEqual(classifyScan("978-0-306-40615-7"), { kind: "isbn", isbn: "9780306406157" });
});

test("ISBN-10 converts to ISBN-13", () => {
  assert.equal(isbn10To13("0306406152"), "9780306406157");
  assert.deepEqual(classifyScan("0-8044-2957-X"), { kind: "isbn", isbn: "9780804429573" });
  assert.deepEqual(classifyScan("080442957x"), { kind: "isbn", isbn: "9780804429573" });
});

test("bad check digits are rejected", () => {
  assert.equal(classifyScan("9780306406158").kind, "invalid");
  assert.equal(classifyScan("0306406153").kind, "invalid");
});

test("EAN with price add-on keeps the ISBN", () => {
  assert.deepEqual(classifyScan("978030640615751299"), { kind: "isbn", isbn: "9780306406157" });
});

test("TDCJ numbers are zero-padded to 8 digits", () => {
  assert.deepEqual(classifyScan("1234567"), { kind: "tdcj", tdcj: "01234567" });
  assert.deepEqual(classifyScan(" 02345678 "), { kind: "tdcj", tdcj: "02345678" });
});

test("IBP package label gives the TDCJ number", () => {
  assert.deepEqual(classifyScan("TEX-1234567-2"), { kind: "tdcj", tdcj: "01234567", code: "TEX-01234567-2" });
  assert.deepEqual(classifyScan("tex-01234567-012\n"), { kind: "tdcj", tdcj: "01234567", code: "TEX-01234567-12" });
});

test("federal package labels are rejected", () => {
  const r = classifyScan("FED-12345678-1");
  assert.equal(r.kind, "invalid");
  assert.match(r.reason, /TDCJ/);
});

test("junk is rejected", () => {
  assert.equal(classifyScan("").kind, "invalid");
  assert.equal(classifyScan("123456789").kind, "invalid");
  assert.equal(classifyScan("hello").kind, "invalid");
});

test("todayIso formats local date", () => {
  assert.equal(todayIso(new Date(2026, 0, 5)), "2026-01-05");
});

test("scanned bare request IDs are old package labels", () => {
  assert.deepEqual(classifyScan("268213", { scanned: true }), { kind: "legacy", requestId: 268213 });
  assert.deepEqual(classifyScan("48", { scanned: true }), { kind: "legacy", requestId: 48 });
  assert.deepEqual(classifyScan(String(LEGACY_MAX_REQUEST_ID), { scanned: true }).kind, "legacy");
});

test("typed numbers in the recent legacy range are old labels too", () => {
  assert.deepEqual(classifyScan("268213"), { kind: "legacy", requestId: 268213 });
  assert.equal(classifyScan(String(LEGACY_RECENT_MIN)).kind, "legacy");
  assert.equal(classifyScan(String(LEGACY_MAX_REQUEST_ID)).kind, "legacy");
});

test("leading zeros, older or out-of-range numbers stay TDCJ numbers", () => {
  assert.deepEqual(classifyScan("00268213"), { kind: "tdcj", tdcj: "00268213" });
  assert.deepEqual(classifyScan("0268213", { scanned: true }), { kind: "tdcj", tdcj: "00268213" });
  assert.deepEqual(classifyScan(String(LEGACY_RECENT_MIN - 1)), { kind: "tdcj", tdcj: "00264806" });
  assert.deepEqual(classifyScan(String(LEGACY_MAX_REQUEST_ID + 1), { scanned: true }),
    { kind: "tdcj", tdcj: "00270050" });
  assert.deepEqual(classifyScan("1234567", { scanned: true }), { kind: "tdcj", tdcj: "01234567" });
  assert.equal(classifyScan("TEX-123456-1", { scanned: true }).kind, "tdcj");
});

test("old label lookups: Texas filled request gives the TDCJ number", () => {
  const tx = { jurisdiction: "Texas", id: 1234567, first_name: "Jane", last_name: "Doe", action: "Filled" };
  assert.deepEqual(legacyLabelResult(268213, tx), { ok: true, tdcj: "01234567", name: "Jane Doe" });
  assert.match(legacyLabelResult(268213, null).reason, /no request 268213/);
  assert.match(legacyLabelResult(268213, { ...tx, jurisdiction: "Federal" }).reason, /TDCJ only/);
  assert.match(legacyLabelResult(268213, { ...tx, action: "Tossed" }).reason, /tossed/);
});

test("UPCs are recognized, with or without leading 0 and add-on", () => {
  assert.ok(upcValid("036000291452"));
  assert.ok(!upcValid("036000291453"));
  assert.deepEqual(classifyScan("036000291452"), { kind: "upc", upc: "036000291452", addon: "" });
  assert.deepEqual(classifyScan("0036000291452"), { kind: "upc", upc: "036000291452", addon: "" });
  assert.deepEqual(classifyScan("03600029145212"), { kind: "upc", upc: "036000291452", addon: "12" });
  assert.deepEqual(classifyScan("03600029145200799", { scanned: true }),
    { kind: "upc", upc: "036000291452", addon: "00799" });
  assert.deepEqual(classifyScan("003600029145200799"), { kind: "upc", upc: "036000291452", addon: "00799" });
});

test("ISBNs still win over UPC parsing", () => {
  assert.deepEqual(classifyScan("978030640615751299"), { kind: "isbn", isbn: "9780306406157" });
  assert.equal(classifyScan("036000291453").kind, "invalid");
});

test("a typed ISBN-13 missing a digit is not taken as a UPC", () => {
  const r = classifyScan("978030640615");
  assert.equal(r.kind, "invalid");
  assert.match(r.reason, /13/);
});

test("UPC lookup codes are the UPC plus its add-on", () => {
  assert.equal(upcCode(classifyScan("036000291452")), "036000291452");
  assert.equal(upcCode(classifyScan("03600029145212")), "03600029145212");
  assert.equal(upcCode(classifyScan("003600029145200799")), "03600029145200799");
});

test("only UPCs with an add-on can be learned", () => {
  assert.ok(!upcLearnable("036000291452"));
  assert.ok(upcLearnable("03600029145212"));
  assert.ok(upcLearnable("03600029145200799"));
  assert.ok(!upcLearnable("0360002914521"));
  assert.ok(!upcLearnable("036000291452123"));
  assert.ok(!upcLearnable(""));
});

test("the confirmation number is read only from a success message", () => {
  assert.equal(confirmationNumber("Submission successful.  Confirmation #: 123"), "123");
  assert.equal(confirmationNumber("\n  Submission successful. Confirmation #:A-77\n"), "A-77");
  assert.equal(confirmationNumber("Submission successful. Confirmation Number: 9001"), "9001");
  assert.equal(confirmationNumber("Shipment NOT saved: missing title or inmate."), null);
  assert.equal(confirmationNumber("Submission successful."), null);
  assert.equal(confirmationNumber("Shipment saved. Confirmation #: 77"), "77");
  assert.equal(confirmationNumber("Unable to save. Confirmation #: 77"), null);
  assert.ok(shipmentRefused("Shipment NOT saved: missing title or inmate."));
  assert.ok(!shipmentRefused("Submission successful.  Confirmation #: 123"));
  assert.ok(!shipmentRefused("Your shipment was saved."));
  assert.ok(!shipmentRefused(null));
  assert.equal(confirmationNumber(""), null);
  assert.equal(confirmationNumber(null), null);
});

test("submitOutcome tells a saved, refused or unconfirmed submit apart", () => {
  const now = 1_000_000;
  const windowMs = 600_000;
  const submitted = { tdcj: "01234567", shown: "41", time: now - 5000, code: "TEX-01234567-1" };
  const outcome = (over) => submitOutcome({ submitted, navigation: "navigate", now, windowMs, ...over });
  assert.equal(outcome({ message: "Submission successful.  Confirmation #: 42" }), "saved");
  assert.equal(outcome({ message: "Your shipment was saved." }), "saved");
  assert.equal(outcome({ message: "Shipment NOT saved: missing title or inmate." }), "refused");
  // The number already showing at Submit is the last shipment's, not this one's.
  assert.equal(outcome({ message: "Submission successful.  Confirmation #: 41" }), "refused");
  assert.equal(outcome({ message: "Submission successful.  Confirmation #: 42", navigation: "reload" }), "refused");
  // No confirmation message at all on the submit's answer: unknown.
  assert.equal(outcome({ message: null }), "unconfirmed");
  assert.equal(outcome({ message: undefined }), "unconfirmed");
  // ... but not on a reload, a Back, or a page long after the submit.
  assert.equal(outcome({ message: null, navigation: "reload" }), null);
  assert.equal(outcome({ message: null, navigation: "back_forward" }), null);
  assert.equal(outcome({ message: null, now: now + windowMs }), null);
  assert.equal(outcome({ message: "Submission successful.  Confirmation #: 42", now: now + windowMs }), "refused");
  // No submit, or one with no TDCJ #: nothing to account for.
  assert.equal(submitOutcome({ submitted: null, message: null, navigation: "navigate", now, windowMs }), null);
  assert.equal(submitOutcome({ submitted: { time: now }, message: "x", navigation: "navigate", now, windowMs }), null);
});
