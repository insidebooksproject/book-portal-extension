const test = require("node:test");
const assert = require("node:assert/strict");
const {
  batchKey, nextBatchEntry, normalizeTdcj, checkBeforeSubmit, registrationOutcome, portalSaved, batchSummary,
} = require("../batch-core.js");

const entry = { code: "TEX-1234567-2", item_id: 7, revision: 1, title: "Dune", author: "Frank Herbert", tdcj_number: "01234567" };
const good = {
  entry,
  fields: { title: "Dune", author: "Frank Herbert", tdcj: "01234567" },
  dialog: { tdcj: "01234567", sid: "09876543" },
  searchedSid: "09876543",
};

test("next entry skips books this batch has dealt with", () => {
  const other = { ...entry, item_id: 8 };
  assert.equal(nextBatchEntry([entry, other], {}), entry);
  assert.equal(nextBatchEntry([entry, other], { [batchKey(entry)]: {} }), other);
  assert.equal(nextBatchEntry([entry], { "TEX-1234567-2#7": {} }), null);
  assert.equal(nextBatchEntry([], {}), null);
});

test("TDCJ numbers normalize to 8 digits", () => {
  assert.equal(normalizeTdcj("1234567"), "01234567");
  assert.equal(normalizeTdcj(" 01234567 "), "01234567");
  assert.equal(normalizeTdcj(""), null);
  assert.equal(normalizeTdcj("123456789"), null);
  assert.equal(normalizeTdcj(undefined), null);
});

test("submit is allowed when form and dialog describe the book", () => {
  assert.deepEqual(checkBeforeSubmit(good), { ok: true });
  // The dialog may show the TDCJ # without leading zeros.
  assert.deepEqual(checkBeforeSubmit({ ...good, dialog: { ...good.dialog, tdcj: "1234567" } }), { ok: true });
  // Surrounding whitespace in the fields doesn't matter.
  assert.deepEqual(checkBeforeSubmit({ ...good, fields: { ...good.fields, title: " Dune " } }), { ok: true });
});

test("submit is blocked when the form no longer holds the book", () => {
  assert.match(checkBeforeSubmit({ ...good, fields: { ...good.fields, title: "Dune Messiah" } }).reason, /title or author/);
  assert.match(checkBeforeSubmit({ ...good, fields: { ...good.fields, author: "" } }).reason, /title or author/);
  assert.match(checkBeforeSubmit({ ...good, fields: { ...good.fields, tdcj: "02345678" } }).reason, /TDCJ # in the form/);
});

test("submit is blocked when the dialog shows another inmate", () => {
  assert.match(checkBeforeSubmit({ ...good, dialog: { ...good.dialog, tdcj: "02345678" } }).reason, /dialog shows TDCJ # 02345678/);
  assert.match(checkBeforeSubmit({ ...good, dialog: { ...good.dialog, sid: "11111111" } }).reason, /isn't the one/);
  assert.match(checkBeforeSubmit({ ...good, searchedSid: null }).reason, /isn't the one/);
});

test("registration answers", () => {
  assert.equal(registrationOutcome({ status: 201 }), "registered");
  assert.equal(registrationOutcome({ status: 409, detail: "The book is already registered." }), "registered");
  assert.equal(registrationOutcome({ status: 409, detail: "The book was changed since the form was filled." }), "changed");
  assert.equal(registrationOutcome({ status: 404, detail: "Package item not found." }), "changed");
  assert.equal(registrationOutcome({ status: 0, detail: "can't reach the IBP server" }), "retry");
  assert.equal(registrationOutcome({ status: 500 }), "retry");
  assert.equal(registrationOutcome({ status: 422 }), "retry");
  assert.equal(registrationOutcome(undefined), "retry");
});

test("portal success page", () => {
  assert.ok(portalSaved("Submission successful.  Confirmation #: 12"));
  assert.ok(!portalSaved("Shipment NOT saved: missing title or inmate."));
  assert.ok(!portalSaved(""));
  assert.ok(!portalSaved(undefined));
});

test("summary groups books by outcome", () => {
  const s = batchSummary({
    a: { status: "registered" }, b: { status: "skipped" }, c: { status: "changed" }, d: { status: "unrecorded" },
    e: { status: "registered" },
  });
  assert.deepEqual([s.registered.length, s.skipped.length, s.changed.length, s.unrecorded.length], [2, 1, 1, 1]);
});
