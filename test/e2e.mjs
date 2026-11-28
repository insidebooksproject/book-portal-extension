// End-to-end test: runs the mock portal and drives the real extension in
// headless Firefox (over WebDriver BiDi). Needs a Firefox binary; the test
// ISBNs are canned in the mock's /api/books, so no network is needed.
//   npm install && npm run e2e      (FIREFOX=/path/to/firefox to override)
// Firefox ESR 140 (the minimum, as on the old Chromebook kiosk) can be downloaded with
//   npx @puppeteer/browsers install firefox@esr_140.17.0esr
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import puppeteer from "puppeteer-core";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.E2E_PORT) || 18137;
const server = spawn("python3", [root + "mock-portal/server.py", "--port", String(port)], { stdio: "inherit" });
process.on("exit", () => server.kill()); // also when an assertion fails
await new Promise((r) => setTimeout(r, 800));
const manifest = JSON.parse(readFileSync(root + "manifest.json", "utf8"));
const addonId = manifest.browser_specific_settings.gecko.id;
// Firefox gives each install a random moz-extension:// UUID; pinning it in
// the profile lets the test open the options page. Saving a server in the
// options asks for its origin, and there's no one to click Allow in the
// prompt, so the profile grants optional permissions without one. Newer
// Firefox (160) refuses WebDriver navigation to moz-extension:// pages unless
// MOZ_REMOTE_ALLOW_SYSTEM_ACCESS is set.
const extUuid = "5d6f5a3e-0b1c-4e2a-9f3d-1b2c3d4e5f60";
const browser = await puppeteer.launch({
  browser: "firefox", executablePath: process.env.FIREFOX || "/usr/bin/firefox", headless: true,
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  extraPrefsFirefox: {
    "extensions.webextensions.uuids": JSON.stringify({ [addonId]: extUuid }),
    "extensions.webextOptionalPermissionPrompts": false,
  },
});
// Install the extension as a temporary add-on (like about:debugging's Load
// Temporary Add-on), and open the portal only once it is in: a page loaded
// earlier can miss its content script and CSS.
assert.equal(await browser.installExtension(root), addonId);
const page = await browser.newPage();
// A 1366x768 laptop's browser window shows about this much of the page.
// Firefox ESR 140 lacks the screen-orientation override puppeteer also sends;
// the viewport itself is set, as checked below.
await page.setViewport({ width: 1366, height: 640 }).catch((e) => {
  if (!/setScreenOrientationOverride/.test(e.message)) throw e;
});
await page.waitForFunction(() => innerWidth === 1366 && innerHeight === 640, { timeout: 5000 });
await page.goto(`http://localhost:${port}/BookPortal/protected/startShipmentEntry.action`);
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
// The inmate section shows only the TDCJ # field and the buttons: the SID #
// row, "-OR-", the heading and the hint are hidden, and so is the dialog's
// SID line.
await page.waitForFunction(() => getComputedStyle(document.getElementById("sid")).display === "none", { timeout: 5000 });
assert.deepEqual(await page.evaluate(() => {
  const shown = (el) => el.checkVisibility();
  const box = document.getElementById("div_inmate_search");
  const rows = [...box.querySelectorAll(".form-row")];
  return {
    sidRow: shown(document.getElementById("sid").closest(".form-row")),
    or: shown(rows.find((r) => r.textContent.trim() === "-OR-")),
    heading: shown(box.querySelector("h2")),
    hint: shown(box.querySelector("i")),
    tdcj: shown(document.getElementById("tdcj")),
    search: shown(document.getElementById("button_search_inmate")),
    dialogSid: getComputedStyle(document.getElementById("inmateSID").closest(".form-row")).display,
  };
}), { sidRow: false, or: false, heading: false, hint: false, tdcj: true, search: true, dialogSid: "none" });
// The scan panel sits above the form, as wide as it, the instructions are
// hidden, and Search Inmate is on screen without scrolling.
assert.deepEqual(await page.evaluate(() => {
  const form = document.getElementById("saveShipmentEntry").getBoundingClientRect();
  const panel = document.getElementById("ibp-scan-panel").getBoundingClientRect();
  const search = document.getElementById("button_search_inmate").getBoundingClientRect();
  return {
    above: panel.bottom <= form.top && Math.round(panel.left) === Math.round(form.left) &&
      Math.round(panel.width) === Math.round(form.width),
    instructions: document.querySelector(".instructions").checkVisibility(),
    searchOnScreen: search.bottom <= innerHeight,
    headingRow: !!document.querySelector(".ibp-heading-row > h1 + div > a.btn"),
    // The session's history sits to the right of the scan panel and form.
    history: (() => {
      const h = document.getElementById("ibp-history").getBoundingClientRect();
      return h.left >= panel.right && h.top === panel.top &&
        /Nothing yet/.test(document.getElementById("ibp-history").textContent);
    })(),
    // Title, Author, TDCJ #, then the buttons, spaced like the portal's own
    // rows; Vendor and Date Ordered are hidden.
    vendorDate: [bookVendor, dateOrdered].map((e) => e.closest(".form-row").checkVisibility()),
    order: (() => {
      const row = (id) => document.getElementById(id).closest(".form-row, div").getBoundingClientRect();
      const ids = ["bookTitle", "bookAuthor", "tdcj", "button_search_inmate"];
      const tops = ids.map((id) => row(id).top);
      const sorted = tops.every((t, i) => i === 0 || t > tops[i - 1]);
      const gap = (a, b) => Math.round(row(b).top - row(a).bottom);
      const even = gap("bookTitle", "bookAuthor");
      return sorted && gap("bookAuthor", "tdcj") === even;
    })(),
  };
}), { above: true, history: true, instructions: false, searchOnScreen: true, headingRow: true, vendorDate: [false, false], order: true });
// Before anything is scanned, and after Clear, the status line prompts.
assert.equal(await page.$eval("#ibp-scan-status", (e) => e.textContent), "Scan a book, or the package label.");
const scan = async (t) => { await page.type("#ibp-scan-input", t); await page.keyboard.press("Enter"); };
await scan("FED-12345678-1");
assert.match(await page.$eval("#ibp-scan-status", e => e.textContent), /TDCJ \(TEX\) only/);
const st = () => page.$eval("#ibp-scan-status", e => e.textContent);
const statusMatches = (re) => page.waitForFunction((src) => new RegExp(src).test(
  document.getElementById("ibp-scan-status").textContent), { timeout: 5000 }, re.source);
const clear = () => page.click("#ibp-scan-clear");
// A UPC the (mock) IBP server knows fills the book.
await scan("07014203450851499");
await statusMatches(/found from UPC/);
assert.equal(await page.$eval("#bookTitle", e => e.value), "Educated: A Memoir");
assert.match(await st(), /Educated: A Memoir .*UPC 07014203450851499 as ISBN 9780399590504\. Now scan the package label\.$/);
await clear();
assert.equal(await st(), "Scan a book, or the package label.");
// A UPC whose ISBN is known but not the book asks for the title by hand.
await scan("07014203450812");
await statusMatches(/UPC 07014203450812 is ISBN 9780306406157, but the IBP server has no title for it\. Type the title and author\./);
assert.equal(await page.evaluate(() => document.activeElement?.id), "bookTitle");
await clear();
// The IBP server failing says so.
await scan("000000000000");
await statusMatches(/IBP server couldn't look it up \(IBP server HTTP 500\)/);
assert.match(await st(), /inside the front cover/);
// An unknown bare UPC asks for the ISBN, but nothing will be saved for it.
await scan("036000291452");
await statusMatches(/doesn't know it yet/);
assert.doesNotMatch(await st(), /saved for this UPC/);
// An unknown UPC + add-on asks for the ISBN; the ISBN scanned next is saved
// for it on the server, so the same UPC then looks up.
await scan("03600029145200799");
await statusMatches(/doesn't know it yet/);
assert.match(await st(), /UPC, not its ISBN.*inside the front cover.*saved for this UPC/);
assert.equal(await page.$eval("#bookTitle", e => e.value), "");
await scan("9780140449136");
await statusMatches(/^Book: Crime and Punishment/);
// The PUT goes in the background; wait until the mock has it.
for (let i = 0; ; i++) {
  const r = await fetch(`http://localhost:${port}/api/books/upc/03600029145200799`);
  if (r.ok) { assert.equal((await r.json()).upc_source, "volunteer"); break; }
  assert.ok(i < 50, "the ISBN scan after an unknown UPC must teach the server");
  await new Promise((r) => setTimeout(r, 100));
}
await clear();
await scan("03600029145200799");
await statusMatches(/found from UPC/);
assert.equal(await page.$eval("#bookTitle", e => e.value), "Crime and Punishment");
await clear();
// A scanned old numeric label is looked up on the (mock) IBP server; one it
// doesn't know is refused; an older number typed is a TDCJ #.
await scan("123456");
await page.waitForFunction(() => document.getElementById("tdcj").value === "05567872", { timeout: 5000 });
assert.match(await st(), /Old label 123456 → \w+ \w+, TDCJ # 05567872/);
await scan("268000");
await page.waitForFunction(() => /no request 268000/.test(document.getElementById("ibp-scan-status").textContent), { timeout: 5000 });
assert.equal(await page.$eval("#tdcj", e => e.value), "");
await scan("268999");
await page.waitForFunction(() => /Federal package/.test(document.getElementById("ibp-scan-status").textContent), { timeout: 5000 });
await page.type("#ibp-scan-input", "123456", { delay: 120 });
await page.keyboard.press("Enter");
assert.equal(await page.$eval("#tdcj", e => e.value), "00123456");
await scan("TEX-1234567-2");
await scan("9780140449136");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
const f = await page.evaluate(() => ({
  title: bookTitle.value, author: bookAuthor.value, vendor: bookVendor.value,
  date: dateOrdered.value, tdcj: tdcj.value, inmate: inmateName.textContent,
  status: document.getElementById("ibp-scan-status").textContent }));
console.log(f);
assert.equal(f.title, "Crime and Punishment");
assert.equal(f.vendor, "Inside Book Project");
assert.equal(f.tdcj, "01234567");
assert.equal(f.inmate, "DOE, JOHN");
// The dialog repeats the book under the inmate, since it covers the form.
assert.deepEqual(await page.$$eval("#ibp-dialog-book .form-row", (rows) => rows.map((r) => r.textContent)),
  ["Title:Crime and Punishment", "Author:Fyodor Dostoyevsky"]);
assert.equal(await page.$eval("#ibp-dialog-book", (e) => e.checkVisibility()), true);
assert.equal(await page.$eval("#ibp-dialog-book-check", (e) => e.checkVisibility()), false);
assert.match(f.date, /^\d{4}-\d\d-\d\d$/);
// Submit has focus, a scanner burst + Enter is ignored, a lone Enter submits.
await page.waitForFunction(() => document.activeElement?.id === "button_submit_shipment_to_inmate");
await page.keyboard.type("TEX-7654321-1");
await page.keyboard.press("Enter");
await new Promise((r) => setTimeout(r, 300));
assert.ok(await page.$eval("#dialog_inmate_detail", (d) => d.open), "scan burst must not submit");
await new Promise((r) => setTimeout(r, 200));
// Listen before pressing: Firefox can finish the navigation before a later
// waitForNavigation starts.
await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
assert.match(await page.$eval("#div_shipment_confirmation_message", e => e.textContent), /Submission successful/);
assert.equal(await page.evaluate(() => document.activeElement?.id), "ibp-scan-input");
// The reloaded page keeps the last title/author and resets the vendor; the
// extension clears the book and refills the vendor.
const after = await page.evaluate(() => ({ title: bookTitle.value, vendor: bookVendor.value,
  more: [...document.querySelectorAll("a")].some((a) => a.textContent.includes("No More Recipients")) }));
assert.deepEqual(after, { title: "", vendor: "Inside Book Project", more: true });
// Next book, same inmate: the TDCJ # carries over and the status says so.
assert.equal(await page.$eval("#tdcj", (e) => e.value), "01234567");
assert.match(await st(), /^Same inmate: DOE, JOHN \(TDCJ # 01234567\), 1 book so far\. /);
// The book came with a package label, so it's recorded in (mock) IBP for
// that package, with the portal's confirmation number.
await statusMatches(/ Recorded in IBP for package TEX-01234567-2\.$/);
const portalRegistrations = async () =>
  (await fetch(`http://localhost:${port}/api/_mock/portal-registrations`)).json();
assert.deepEqual(await portalRegistrations(), [{
  code: "TEX-01234567-2", isbn: "9780140449136", title: "Crime and Punishment",
  author: "Fyodor Dostoyevsky", tdcj_number: "01234567", confirmation_number: "1",
}]);
// Search Inmate starts disabled (no book yet) and must still be pressed.
assert.ok(await page.$eval("#button_search_inmate", (b) => b.disabled));
// The book is looked up on the (mock) IBP server and searches the same
// inmate; the dialog says it's the same inmate, and a low-confidence merge's
// warning stays in the status line.
await scan("9780451524935");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.equal(await page.$eval("#inmateName", (e) => e.textContent), "DOE, JOHN");
assert.match(await page.$eval("#ibp-same-inmate", (e) => e.checkVisibility() && e.textContent),
  /^Same inmate as the last book \(1 book so far\)/);
assert.match(await st(), /^Same inmate as the last book \(DOE, JOHN\): .*Low confidence: check the title and author\.$/);
await page.waitForFunction(() => document.activeElement?.id === "button_submit_shipment_to_inmate");
await new Promise((r) => setTimeout(r, 200));
await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
assert.match(await st(), /^Same inmate: DOE, JOHN \(TDCJ # 01234567\), 2 books so far\. /);
// The carried-over inmate keeps the package: this book is recorded for it too.
await statusMatches(/ Recorded in IBP for package TEX-01234567-2\.$/);
assert.deepEqual((await portalRegistrations()).map((r) => [r.code, r.title, r.confirmation_number]),
  [["TEX-01234567-2", "Crime and Punishment", "1"], ["TEX-01234567-2", "1984", "2"]]);
// The history lists both, newest first, highlighted as the inmate in the form.
const historyRows = () => page.$$eval("#ibp-history tbody tr", (trs) => trs.map((tr) =>
  [tr.className, ...[...tr.cells].slice(1).map((td) => td.textContent)]));
assert.deepEqual(await historyRows(), [
  ["ibp-current", "DOE, JOHN (01234567)", "1984"],
  ["ibp-current", "DOE, JOHN (01234567)", "Crime and Punishment"],
]);
assert.match(await page.$eval("#ibp-history .ibp-history-title", (e) => e.textContent), /\(2\)$/);
// The next package's label ends it: a new inmate, and no same-inmate note.
await scan("TEX-2345678-1");
assert.equal(await st(), "TDCJ # 02345678. Now scan the ISBN.");
await scan("9780140449136");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.equal(await page.$eval("#inmateName", (e) => e.textContent), "ROE, RICHARD");
assert.equal(await page.$eval("#ibp-same-inmate", (e) => e.checkVisibility()), false);
assert.equal(await page.$eval("#ibp-duplicate", (e) => e.checkVisibility()), false);
assert.deepEqual((await historyRows()).map((r) => r[0]), ["", ""]); // no longer the inmate in the form
// The same book again for the first inmate: the dialog warns it's a duplicate.
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.activeElement?.id === "ibp-scan-input", { timeout: 5000 });
await scan("TEX-1234567-3");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.equal(await page.$eval("#inmateName", (e) => e.textContent), "DOE, JOHN");
assert.match(await page.$eval("#ibp-duplicate", (e) => e.checkVisibility() && e.textContent),
  /^Already sent from this tab: “Crime and Punishment” to DOE, JOHN at .*press Cancel unless a second copy is meant\.$/);
// A reload of the confirmation page doesn't carry the inmate over again.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
assert.equal(await page.$eval("#tdcj", (e) => e.value), "");
// Label first, then a known UPC: the inmate dialog opens with the book and
// no warning about it.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
await scan("TEX-3456789-1");
await scan("07014203450851499");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.match(await st(), /^Check the inmate, then press Enter \(or click “Submit Shipment for Inmate”\)\.$/);
assert.equal(await page.$eval("#ibp-dialog-book-check", (e) => e.checkVisibility()), false);
assert.equal(await page.$eval("#ibp-dialog-book", (e) => e.textContent), "Title:Educated: A MemoirAuthor:Tara Westover");
// A low-confidence book, then an old label the server doesn't know: the
// error keeps the warning, and it's still there when the volunteer types the
// TDCJ # and presses Search Inmate themselves.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
await scan("9780451524935");
await statusMatches(/^Book: 1984/);
await scan("268000");
await statusMatches(/no request 268000/);
assert.match(await st(), /Low confidence: check the title and author\.$/);
await page.type("#tdcj", "03456789");
await page.waitForFunction(() => !document.getElementById("button_search_inmate").disabled, { timeout: 5000 });
await page.click("#button_search_inmate");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.match(await st(), /no request 268000.*Low confidence: check the title and author\.$/);
assert.ok(await page.$eval("#ibp-scan-status", (e) => e.checkVisibility()));
// Keyboard: Tab goes through the fields in the order they're shown, Esc goes
// back to the scan box, and Enter in a field typed by hand carries on.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
const focused = () => page.evaluate(() => document.activeElement?.id);
const tab = async (shift = false) => {
  if (shift) await page.keyboard.down("Shift");
  await page.keyboard.press("Tab");
  if (shift) await page.keyboard.up("Shift");
  return focused();
};
assert.equal(await focused(), "ibp-scan-input");
// The hidden Vendor and Date Ordered and the panel's buttons are skipped
// (and Search Inmate while it's disabled).
assert.deepEqual([await tab(), await tab(), await tab(), await tab(), await tab(true)],
  ["bookTitle", "bookAuthor", "tdcj", "ibp-scan-input", "tdcj"]);
await page.keyboard.press("Escape");
assert.equal(await focused(), "ibp-scan-input");
assert.equal(await tab(true), "tdcj"); // wraps around (Search Inmate is disabled; the panel's buttons are skipped)
await page.keyboard.press("Escape");
await tab();
await page.keyboard.type("A Book Typed By Hand");
await page.keyboard.press("Enter");
assert.equal(await focused(), "ibp-scan-input");
assert.equal(await st(), "Now scan the package label.");
await tab(); await tab();
await page.keyboard.type("Someone");
await tab();
await page.keyboard.type("4567890");
await page.keyboard.press("Enter");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.equal(await page.$eval("#tdcj", (e) => e.value), "04567890");
// Esc in the dialog is Cancel, and focus goes back to the scan box.
await page.waitForFunction(() => document.activeElement?.id === "button_submit_shipment_to_inmate");
await page.keyboard.press("Escape");
await page.waitForFunction(() => !document.getElementById("dialog_inmate_detail").open &&
  document.activeElement?.id === "ibp-scan-input", { timeout: 5000 });
// The Resource Guide button fills the book; with the label in, it searches.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
await scan("TEX-4567890-1");
await page.click("#ibp-resource-guide");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.deepEqual(await page.evaluate(() => [bookTitle.value, bookAuthor.value, tdcj.value]),
  ["Resource Guide", "Inside Books Project", "04567890"]);
// So does the Self-Care Zine button.
await page.reload();
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
await scan("TEX-4567890-1");
await page.click("#ibp-self-care");
await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
assert.deepEqual(await page.evaluate(() => [bookTitle.value, bookAuthor.value, tdcj.value]),
  ["Self-Care on the Inside", "Everett Redente", "04567890"]);
// Recording in IBP: a report that can't reach the server is kept and sent
// with the next one; a typed TDCJ # records nothing; a shipment the portal
// refuses records nothing and isn't added to the history.
const submitShown = async () => {
  await page.waitForFunction(() => document.getElementById("dialog_inmate_detail").open, { timeout: 15000 });
  await page.waitForFunction(() => document.activeElement?.id === "button_submit_shipment_to_inmate");
  await new Promise((r) => setTimeout(r, 200));
  await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
};
await page.goto(`http://localhost:${port}/BookPortal/protected/startShipmentEntry.action`);
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
await fetch(`http://localhost:${port}/api/_mock/fail-reports`, { method: "POST", body: JSON.stringify({ count: 1 }) });
await scan("TEX-3456789-4");
await scan("9780140449136");
await submitShown();
await statusMatches(/ Not recorded in IBP for package TEX-03456789-4 \(Service unavailable\); it's retried with the next book\.$/);
assert.equal((await portalRegistrations()).length, 2);
await scan("9780399590504");
await submitShown();
await statusMatches(/ Recorded in IBP for package TEX-03456789-4\.$/);
for (let i = 0; ; i++) {
  const rows = (await portalRegistrations()).filter((r) => r.code === "TEX-03456789-4");
  if (rows.length === 2) {
    assert.deepEqual(rows.map((r) => r.title).sort(), ["Crime and Punishment", "Educated: A Memoir"]);
    break;
  }
  assert.ok(i < 50, "the kept report must be sent with the next one");
  await new Promise((r) => setTimeout(r, 100));
}
const recorded = (await portalRegistrations()).length;
await clear();
await page.type("#ibp-scan-input", "3456789", { delay: 120 });
await page.keyboard.press("Enter");
await scan("9780140449136");
await submitShown();
await statusMatches(/^Same inmate: /);
await new Promise((r) => setTimeout(r, 300));
assert.doesNotMatch(await st(), /IBP/);
assert.equal((await portalRegistrations()).length, recorded);
const historyCount = (await historyRows()).length;
await clear();
await scan("TEX-3456789-4");
await page.click("#bookTitle");
await page.keyboard.type("Algebra <Second Edition>");
await page.click("#bookAuthor");
await page.keyboard.type("I. M. Gelfand");
await page.keyboard.press("Enter");
await submitShown();
assert.match(await page.$eval("#div_shipment_confirmation_message", (e) => e.textContent), /NOT saved/);
assert.equal(await st(), "The portal didn't confirm that shipment (see its message), so nothing was recorded in IBP.");
assert.equal((await portalRegistrations()).length, recorded);
assert.equal((await historyRows()).length, historyCount);
// A success message with no confirmation number the extension can read (the
// real portal's wording isn't confirmed): the shipment still counts (history,
// same inmate), but nothing is recorded in IBP and the status says why.
const mockMessage = (text) => fetch(`http://localhost:${port}/api/_mock/success-message`,
  { method: "POST", body: JSON.stringify({ text }) });
await mockMessage("Your shipment was saved.");
await clear();
await scan("TEX-3456789-4");
await scan("9780451524935");
await submitShown();
await statusMatches(/^Same inmate: .* Not recorded in IBP for package TEX-03456789-4: the portal's message shows no confirmation number\./);
assert.equal((await portalRegistrations()).length, recorded);
assert.equal((await historyRows()).length, historyCount + 1);
await mockMessage(null);
// A portal whose confirmation message moved to another element: whether the
// shipment was saved is unknown, so it isn't recorded in IBP, added to the
// history or carried over, and the status says to check the portal.
const mockConfirmationId = (id) => fetch(`http://localhost:${port}/api/_mock/confirmation-id`,
  { method: "POST", body: JSON.stringify({ id }) });
await mockConfirmationId("div_shipment_saved_message");
await clear();
await scan("TEX-3456789-4");
await scan("9780451524935");
await submitShown();
await statusMatches(/^Couldn't tell whether the portal saved that shipment, so it wasn't recorded in IBP\. Check the portal's shipment list/);
assert.equal((await portalRegistrations()).length, recorded);
assert.equal((await historyRows()).length, historyCount + 1);
assert.equal(await page.$eval("#tdcj", (e) => e.value), "");
await mockConfirmationId(null);
// If the portal's vendor list loses IBP, Vendor shows (unset) and a warning
// in the panel says why. The mock's ?novendor=1 leaves IBP out.
await page.goto(`http://localhost:${port}/BookPortal/protected/startShipmentEntry.action?novendor=1`);
await page.waitForSelector("#ibp-scan-input", { timeout: 5000 });
assert.deepEqual(await page.evaluate(() => ({
  vendorRow: bookVendor.closest(".form-row").checkVisibility(),
  vendor: bookVendor.value,
  dateRow: dateOrdered.closest(".form-row").checkVisibility(),
  warning: document.getElementById("ibp-scan-warning").checkVisibility(),
})), { vendorRow: true, vendor: "", dateRow: false, warning: true });
assert.match(await page.$eval("#ibp-scan-warning", (e) => e.textContent), /no longer has “Inside Book Project”/);
// Errors: the failures shown above that aren't normal handling went to the
// (mock) IBP server's /api/client-errors, once each, in the shared format,
// with the page's path (no query) and no inmate names. Books, UPCs and old
// labels that weren't found, and scans that aren't barcodes, sent nothing.
const expectedErrors = [
  ["ERROR", "background.upc", "UPC lookup failed: IBP server HTTP 500"],
  ["ERROR", "background.registration", "book registration failed: HTTP 503"],
  ["WARNING", "content", "portal didn't confirm the shipment"],
  ["ERROR", "content", "not recorded in IBP: the portal's message shows no confirmation number"],
  ["ERROR", "content", "portal confirmation not found after submit"],
  ["ERROR", "content", "portal vendor list has no \"Inside Book Project\""],
];
const clientErrors = async () => (await fetch(`http://localhost:${port}/api/_mock/client-errors`)).json();
for (let i = 0; (await clientErrors()).length < expectedErrors.length; i++) {
  assert.ok(i < 50, "the error reports must reach the server");
  await new Promise((r) => setTimeout(r, 100));
}
await new Promise((r) => setTimeout(r, 300)); // and nothing more
const reports = await clientErrors();
assert.deepEqual(reports.map((r) => [r.level, r.logger, r.msg]), expectedErrors);
for (const r of reports) {
  assert.equal(r.app, "book-portal-extension");
  assert.equal(r.version, manifest.version);
  // The refused submit's page is the portal's POST answer.
  assert.equal(r.data.url, `/BookPortal/protected/${r === reports[2] ? "submit" : "start"}ShipmentEntry.action`);
  assert.ok(!("host" in r));
}
assert.deepEqual(reports[1].data, { package: "TEX-03456789-4", status: 503,
  operation: "api.requests.portal-registrations.post", detail: "Service unavailable", queued: true,
  url: "/BookPortal/protected/startShipmentEntry.action" });
assert.equal(reports[2].data.refused, true);
assert.deepEqual(reports[4].data, { withPackage: true, redirected: true,
  url: "/BookPortal/protected/startShipmentEntry.action" });
assert.doesNotMatch(JSON.stringify(reports), /DOE|ROE|SMITH/);
// Options: a saved server address (here the mock) is where the options
// page's test lookup goes. Firefox asks for http://localhost:<port>/* even
// though the manifest has http://localhost/* (it doesn't count as covering a
// port); the prompt is off in this profile (see the launch above).
const opts = await browser.newPage();
// The options page's CSP (script-src 'self') blocks the Function() that
// waitForFunction() uses in Firefox, so poll it with evaluate() instead.
const optsUntil = async (fn, timeout) => {
  for (const end = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await opts.evaluate(fn).catch(() => false)) return;
    assert.ok(Date.now() < end, `options page: timed out waiting for ${fn}`);
  }
};
// Firefox's WebDriver BiDi sends no load events for moz-extension:// pages,
// so goto() never resolves there: start the navigation and wait for the page.
opts.goto(`moz-extension://${extUuid}/options.html`).catch(() => {});
await optsUntil(() => location.protocol === "moz-extension:" && document.readyState === "complete", 5000);
// Firefox granted the manifest's site access at install (the options page
// would otherwise offer a Grant access button).
assert.ok(await opts.evaluate(() => chrome.permissions.contains({ origins: [
  ...chrome.runtime.getManifest().host_permissions,
  ...chrome.runtime.getManifest().content_scripts.flatMap((c) => c.matches),
] })), "the extension must have its host permissions");
await opts.type("#server", `localhost:${port}/`);
await opts.click("#save");
await optsUntil(() => /^Saved/.test(document.getElementById("status").textContent), 5000);
assert.equal(await opts.$eval("#server", (e) => e.value), `http://localhost:${port}`);
await opts.click("#test");
await optsUntil(() => /Lookup works/.test(document.getElementById("status").textContent), 10000);
assert.match(await opts.$eval("#status", (e) => e.textContent), /Crime and Punishment.*merged from the lookup sites/);
await browser.close();
server.kill();
console.log("e2e ok");
