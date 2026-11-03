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

function isbn10To13(s) {
  const core = "978" + s.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}

// Classify one scan or typed entry.
// Returns {kind: "isbn", isbn} (ISBN-13), {kind: "tdcj", tdcj}, or
// {kind: "invalid", reason}.
function classifyScan(raw) {
  // IBP package label barcode: JURISDICTION-INMATEID-INDEX, e.g. TEX-1234567-2
  // (ibp-backend/ibp/labels.py).
  const pkg = String(raw).trim().toUpperCase().match(/^([A-Z]{3})-(\d{1,8})-(\d+)$/);
  if (pkg) {
    if (pkg[1] !== "TEX") {
      return { kind: "invalid", reason: `${pkg[1]} package: the Book Portal is for TDCJ (TEX) only` };
    }
    return { kind: "tdcj", tdcj: pkg[2].padStart(8, "0") };
  }

  const s = String(raw).toUpperCase().replace(/[\s-]/g, "");
  if (s === "") return { kind: "invalid", reason: "empty" };

  // TDCJ numbers are up to 8 digits (the portal's field maxlength).
  if (/^\d{1,8}$/.test(s)) {
    return { kind: "tdcj", tdcj: s.padStart(8, "0") };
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

// Local date as YYYY-MM-DD for <input type="date">.
function todayIso(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

if (typeof module !== "undefined") {
  module.exports = { classifyScan, isbn10Valid, isbn13Valid, isbn10To13, todayIso };
}
