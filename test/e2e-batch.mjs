// End-to-end test of batch registration: the mock portal (with its stand-in
// IBP queue) and the real extension in headless Firefox, set up as in e2e.mjs.
//   npm install && node test/e2e-batch.mjs   (FIREFOX=/path/to/firefox to override)
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import puppeteer from "puppeteer-core";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.E2E_BATCH_PORT) || 18138;
const mock = `http://localhost:${port}`;
const server = spawn("python3", [root + "mock-portal/server.py", "--port", String(port)], { stdio: ["ignore", "ignore", "inherit"] });
// A second mock portal: another site, for a batch left open elsewhere.
const otherPort = port + 2;
const other = spawn("python3", [root + "mock-portal/server.py", "--port", String(otherPort)], { stdio: ["ignore", "ignore", "inherit"] });

// A stand-in for the production IBP server (the configured server URL). The
// mock portal is a demo origin, so batch mode must never talk to it.
const prodHits = [];
const prod = createServer((req, res) => {
  prodHits.push(req.url);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("[]");
});
await new Promise((r) => prod.listen(0, "127.0.0.1", r));
const prodUrl = `http://127.0.0.1:${prod.address().port}`;

let browser;
try {
  await new Promise((r) => setTimeout(r, 800));
  const api = async (path, body) => {
    const res = await fetch(`${mock}/api${path}`, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return res.json();
  };
  const book = (code, item_id, title, author, tdcj_number) => ({ code, item_id, title, author, tdcj_number });
  await api("/_mock/queue", [
    book("TEX-01234567-3", 1, "Crime and Punishment", "Fyodor Dostoyevsky", "01234567"),
    book("TEX-01234567-3", 2, "Educated: A Memoir", "Tara Westover", "01234567"),
    book("TEX-01234567-4", 6, "Dune", "Frank Herbert", "01234567"),
    book("TEX-00000000-1", 3, "Meditations", "Marcus Aurelius", "00000000"),
    book("TEX-02345678-5", 4, "Algebra <Second Edition>", "I. M. Gelfand", "02345678"),
    book("TEX-00123456-2", 5, "Nineteen Eighty-Four", "George Orwell", "00123456"),
  ]);

  // A pinned moz-extension:// UUID, to open the options page (see e2e.mjs).
  const addonId = JSON.parse(readFileSync(root + "manifest.json", "utf8")).browser_specific_settings.gecko.id;
  const extUuid = "5d6f5a3e-0b1c-4e2a-9f3d-1b2c3d4e5f61";
  browser = await puppeteer.launch({
    browser: "firefox", executablePath: process.env.FIREFOX || "/usr/bin/firefox", headless: true,
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
    extraPrefsFirefox: { "extensions.webextensions.uuids": JSON.stringify({ [addonId]: extUuid }) },
  });
  assert.equal(await browser.installExtension(root), addonId);

  // An extension page isn't the portal: batch messages from it are refused.
  // Point the configured server at the stand-in production server.
  const opts = await browser.newPage();
  // No load events for moz-extension:// pages over WebDriver BiDi: start the
  // navigation and poll for the page (evaluate(), as its CSP blocks the
  // Function() that waitForFunction() uses).
  opts.goto(`moz-extension://${extUuid}/options.html`).catch(() => {});
  for (const end = Date.now() + 5000; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await opts.evaluate(() => location.protocol === "moz-extension:" && document.readyState === "complete")
      .catch(() => false)) break;
    assert.ok(Date.now() < end, "options page didn't load");
  }
  const refused = await opts.evaluate(async (url) => {
    await chrome.storage.local.set({ serverUrl: url });
    return [
      await chrome.runtime.sendMessage({ type: "batchQueue" }),
      await chrome.runtime.sendMessage({ type: "batchWrite", expectVersion: null, state: { active: true, done: {} } }),
      await chrome.runtime.sendMessage({ type: "batchReport", expectVersion: 1, key: "TEX-01234567-3#1" }),
    ];
  }, prodUrl);
  assert.equal(refused[0].ok, false);
  assert.match(refused[0].error, /only runs on the Book Portal/);
  assert.equal(refused[1].ok, false);
  assert.match(refused[1].error, /only runs on the Book Portal/);
  assert.equal(refused[2].ok, false);
  await opts.close();

  const page = await browser.newPage();
  const st = () => page.$eval("#ibp-batch-status", (e) => e.textContent);
  const head = () => page.$eval("#ibp-batch-head", (e) => e.textContent);
  const waitText = (sel, re, timeout = 10000) => page.waitForFunction(
    (s, src) => new RegExp(src).test(document.querySelector(s)?.textContent || ""), { timeout, polling: 100 }, sel, re.source);
  const waitDialog = (id = "dialog_inmate_detail") => page.waitForFunction(
    (d) => document.getElementById(d)?.open, { timeout: 10000, polling: 100 }, id);
  const fields = () => page.evaluate(() => ({ title: bookTitle.value, author: bookAuthor.value, tdcj: tdcj.value }));
  const visible = (id) => page.$eval(`#${id}`, (e) => !e.hidden && e.offsetParent !== null);
  const click = (id) => page.$eval(`#${id}`, (b) => b.click());

  await page.goto(`${mock}/BookPortal/protected/startShipmentEntry.action`);
  await waitText("#ibp-batch-head", /IBP: 6 books not registered yet/);
  assert.ok(await visible("ibp-scan-panel"), "scan mode stays available until a batch starts");
  // The offer sits under the form; a batch takes the scan box's place above it.
  const panelAt = () => page.evaluate(() => {
    const form = document.getElementById("saveShipmentEntry").getBoundingClientRect();
    const panel = document.getElementById("ibp-batch-panel").getBoundingClientRect();
    return panel.top >= form.bottom ? "under" : panel.bottom <= form.top ? "above" : "overlap";
  });
  assert.equal(await panelAt(), "under");

  // 1. Start; the first book is filled and searched.
  await click("ibp-batch-start");
  await waitDialog();
  assert.ok(!(await visible("ibp-scan-panel")), "scan box hidden during a batch");
  assert.equal(await panelAt(), "above");
  assert.match(await head(), /Book 1 of 6: Crime and Punishment by Fyodor Dostoyevsky, TDCJ # 01234567/);
  assert.deepEqual(await fields(), { title: "Crime and Punishment", author: "Fyodor Dostoyevsky", tdcj: "01234567" });
  assert.equal(await page.$eval("#bookVendor", (e) => e.value), "Inside Book Project");
  await waitText("#ibp-batch-status", /Check the inmate \(DOE, JOHN\)/);

  // The batch belongs to this tab and site. A tab opened from this one
  // (sharing its sessionStorage) and another site don't resume it; another
  // site can only discard it.
  const openFrom = async (url) => {
    // The new tab (Firefox's WebDriver BiDi doesn't report a target's opener).
    const known = new Set(browser.targets());
    const target = browser.waitForTarget((t) => !known.has(t) && t.type() === "page");
    await page.evaluate((u) => window.open(u), url);
    const p2 = await (await target).page();
    await p2.waitForSelector("#ibp-batch-head");
    return p2;
  };
  const waitHead = (p, re) => p.waitForFunction(
    (src) => new RegExp(src).test(document.getElementById("ibp-batch-head")?.textContent || ""),
    { timeout: 10000, polling: 100 }, re.source);
  const entryPath = "/BookPortal/protected/startShipmentEntry.action";
  const site2 = await openFrom(`http://localhost:${otherPort}${entryPath}`);
  await waitHead(site2, /A batch from http:\/\/localhost:\d+ is still open/);
  assert.equal(await site2.$eval("#ibp-batch-takeover", (e) => e.hidden), true);
  assert.equal(await site2.$eval("#ibp-scan-panel", (e) => e.hidden), true);
  await site2.close();
  const tab2 = await openFrom(`${mock}${entryPath}`);
  await waitHead(tab2, /open in another tab/);
  assert.equal(await tab2.$eval("#bookTitle", (e) => e.value), "");
  // Taking it over there revokes this tab at once; taking it back does the same there.
  await tab2.$eval("#ibp-batch-takeover", (b) => b.click());
  await waitHead(tab2, /Book 1 of 6: Crime and Punishment/);
  await waitHead(page, /open in another tab/);
  // The revoked tab's dialog is closed, and a Submit there is refused.
  assert.equal(await page.$eval("#dialog_inmate_detail", (d) => d.open), false);
  await page.evaluate(() => dialog_inmate_detail.showModal());
  await click("button_submit_shipment_to_inmate");
  await waitText("#ibp-batch-status", /Not submitted: the batch is open in another tab/);
  assert.deepEqual(await api("/_mock/shipments"), []);
  await click("ibp-batch-takeover");
  await waitHead(page, /Book 1 of 6: Crime and Punishment/);
  await waitHead(tab2, /open in another tab/);
  await tab2.close();
  await page.bringToFront();
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate \(DOE, JOHN\)/);

  // A title changed in the portal blocks Submit and refills the form.
  await page.evaluate(() => { bookTitle.value = "Something Else"; });
  await click("button_submit_shipment_to_inmate");
  await waitText("#ibp-batch-status", /Submit blocked: the title or author/);
  assert.equal((await fields()).title, "Crime and Punishment");
  await waitDialog();
  // Enter on the focused Submit (as the volunteer does) saves it.
  await page.waitForFunction(() => document.activeElement?.id === "button_submit_shipment_to_inmate");
  await new Promise((r) => setTimeout(r, 200));
  await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
  assert.match(await page.$eval("#div_shipment_confirmation_message", (e) => e.textContent), /Submission successful/);

  // 2. Recorded in IBP; the next book is filled. The dialog's inmate changed
  // (another TDCJ #) blocks Submit.
  await waitText("#ibp-batch-head", /Book 2 of 6: Educated/);
  await waitDialog();
  let regs = await api("/_mock/registrations");
  assert.deepEqual(regs.map((r) => r.item_id), [1]);
  await page.evaluate(() => { inmateTDCJ.textContent = "02345678"; });
  await click("button_submit_shipment_to_inmate");
  await waitText("#ibp-batch-status", /Submit blocked: the dialog shows TDCJ # 02345678/);
  // A different SID (same TDCJ #) is blocked too.
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate/);
  await page.evaluate(() => { inmateSID.textContent = "11111111"; });
  await click("button_submit_shipment_to_inmate");
  await waitText("#ibp-batch-status", /Submit blocked: the dialog's inmate isn't the one/);
  assert.equal((await api("/_mock/registrations")).length, 1, "blocked submits save nothing");

  // A reload mid-batch picks up the same book.
  await page.reload();
  await waitText("#ibp-batch-head", /Book 2 of 6: Educated/);
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate/);
  // A reload while the report is still on its way picks up where it left off.
  await api("/_mock/delay", { seconds: 2 });
  await Promise.all([page.waitForNavigation(), click("button_submit_shipment_to_inmate")]);
  await waitText("#ibp-batch-status", /Recording it in IBP/);
  await page.reload();
  await api("/_mock/delay", { seconds: 0 });

  // 3. The Submit saves nothing (the mock drops it) and a reload shows the
  // previous book's success page again; that doesn't count. Then the report
  // fails (IBP redirects, which is refused), so it's retried before the next book.
  await waitText("#ibp-batch-head", /Book 3 of 6: Dune/);
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate/);
  await api("/_mock/drop-submit", {});
  await click("button_submit_shipment_to_inmate");
  await new Promise((r) => setTimeout(r, 500));
  assert.match(page.url(), /shipment\.id=2$/, "still on the previous book's success page");
  // While this tab's Submit is pending, another tab can't take the batch over.
  const tab3 = await openFrom(`${mock}${entryPath}`);
  await waitHead(tab3, /open in another tab/);
  await tab3.$eval("#ibp-batch-takeover", (b) => b.click());
  await tab3.waitForFunction(() => /other tab is submitting/.test(document.getElementById("ibp-batch-status").textContent),
    { timeout: 10000, polling: 100 });
  await tab3.close();
  await page.bringToFront();
  await page.reload();
  await waitText("#ibp-batch-status", /changed before the portal confirmed/);
  assert.match(await head(), /Book 3 of 6: Dune/);
  assert.equal((await api("/_mock/registrations")).length, 2, "an old success page registers nothing");
  // Nor does going to another book's confirmation page by URL.
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate/);
  await api("/_mock/drop-submit", {});
  await click("button_submit_shipment_to_inmate");
  await new Promise((r) => setTimeout(r, 500));
  await page.goto(`${mock}${entryPath}?shipment.id=1`);
  await waitText("#ibp-batch-status", /changed before the portal confirmed/);
  assert.equal((await api("/_mock/registrations")).length, 2);
  await waitDialog();
  await api("/_mock/redirect", { to: prodUrl });
  await Promise.all([page.waitForNavigation(), click("button_submit_shipment_to_inmate")]);
  await waitText("#ibp-batch-status", /Couldn't load the books from IBP/);
  assert.equal((await api("/_mock/registrations")).length, 2);
  assert.deepEqual(prodHits, [], "redirects are never followed");
  await api("/_mock/redirect", {});
  await click("ibp-batch-retry");

  // 4. Inmate not found: Skip.
  await waitText("#ibp-batch-head", /Book 4 of 6: Meditations/);
  await waitDialog("dialog_no_inmate_found");
  await waitText("#ibp-batch-status", /No inmate with TDCJ # 00000000/);
  await click("button_close_no_inmate_match");
  await click("ibp-batch-skip");

  // 5. The portal refuses the title: its message is shown, the book stays; Skip.
  await waitText("#ibp-batch-head", /Book 5 of 6: Algebra/);
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate \(ROE, RICHARD\)/);
  await Promise.all([page.waitForNavigation(), click("button_submit_shipment_to_inmate")]);
  await waitText("#ibp-batch-status", /The portal said: Shipment NOT saved/);
  assert.match(await head(), /Book 5 of 6: Algebra/);
  await click("ibp-batch-skip");

  // 6. Cancel, Refill, then the book is edited in IBP before Submit: the
  // portal saves it but IBP refuses to mark it, and the batch says so.
  await waitText("#ibp-batch-head", /Book 6 of 6: Nineteen Eighty-Four/);
  await waitDialog();
  await click("cancel_inmate_detail");
  await waitText("#ibp-batch-status", /Cancelled/);
  await click("ibp-batch-refill");
  await waitDialog();
  await waitText("#ibp-batch-status", /Check the inmate \(SMITH, JANE\)/);
  await api("/_mock/edit", { code: "TEX-00123456-2", item_id: 5, title: "1984" });
  await Promise.all([page.waitForNavigation(), click("button_submit_shipment_to_inmate")]);

  // 7. The edited book comes back as a new revision. It's this batch's own
  // book, so the batch doesn't offer it again: it ends with a summary.
  await waitText("#ibp-batch-head", /Batch finished: 3 registered, 2 skipped/);
  const summary = await page.$eval("#ibp-batch-summary", (e) => e.textContent);
  assert.match(summary, /Registered \(3\)/);
  assert.match(summary, /Skipped, still not registered \(2\)/);
  assert.match(summary, /inmate not found on the portal/);
  assert.match(summary, /Shipment NOT saved/);
  assert.match(summary, /changed in IBP, so not marked registered \(1\)/);
  assert.match(summary, /changed since the form was filled/);
  const href = await page.$eval("#ibp-batch-summary a", (a) => a.href);
  assert.equal(href, `${mock}/packages/TEX-01234567-3`);
  regs = await api("/_mock/registrations");
  assert.deepEqual(regs.map((r) => r.item_id), [1, 2, 6]);
  // What the portal saved pairs with what was reported: blocked submits
  // saved nothing, and each saved title went to the book's inmate's SID.
  const shipments = (await api("/_mock/shipments")).map((x) => [x.title, x.sid]);
  assert.deepEqual(shipments, [
    ["Crime and Punishment", "09876543"], ["Educated: A Memoir", "09876543"], ["Dune", "09876543"],
    ["Nineteen Eighty-Four", "07654321"],
  ]);

  // Close: scan mode is back with an empty form, and the queue (3 left) is
  // offered again.
  await click("ibp-batch-close");
  await waitText("#ibp-batch-head", /IBP: 3 books not registered yet/);
  assert.ok(await visible("ibp-scan-panel"));
  assert.deepEqual(await fields(), { title: "", author: "", tdcj: "" });

  assert.equal(await panelAt(), "under");
  // Batch saves are reported by the batch only: scan mode recorded nothing,
  // listed nothing as sent from this tab, and carries no inmate over.
  assert.deepEqual(await api("/_mock/portal-registrations"), []);
  assert.match(await page.$eval("#ibp-history", (e) => e.textContent), /Nothing yet/);
  assert.equal(await page.$eval("#ibp-scan-status", (e) => e.textContent), "Scan a book, or the package label.");

  // The configured (production) server was never asked anything.
  assert.deepEqual(prodHits, []);
  console.log("e2e batch ok");
} finally {
  await browser?.close();
  server.kill();
  other.kill();
  prod.close();
}
