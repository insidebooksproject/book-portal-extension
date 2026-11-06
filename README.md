# ibp-book-portal-extension

Chrome extension for the TDCJ Book Portal's **Add New Shipment** form
(`bookportal.tdcj.texas.gov/BookPortal/protected/startShipmentEntry.action`).
A volunteer scans a book's ISBN and the IBP package label (or types the
ISBN / TDCJ number and presses Enter) with a USB barcode scanner, in either order:

- **ISBN** → title and author from the IBP server
  (`http://ibp-server.local/api/books/<isbn>`), which asks ISBNdb, Open
  Library, Google Books and the Library of Congress and has Claude merge their
  answers; the API keys live only on the server. A low-confidence merge says
  so in the status line. If the server can't be reached, Open Library is asked
  directly. Both fields stay editable; fix odd titles before submitting.
- **Package label** (`TEX-<inmate id>-<index>` Code128, printed by ibp-backend)
  or a bare **TDCJ #** → zero-padded to 8 digits and put in the TDCJ # field
  (SID is cleared). `FED-…` labels are rejected; the portal is TDCJ only.
- **Old package labels** (printed before the 2026-11-02 cutover) encode only
  the legacy request ID (1–270049), which looks like a TDCJ #. A bare number
  is taken as an old label when it arrives as a scanner burst, or when it's
  typed and in 264807–270049 (the IDs on packages from the six months before
  the cutover; no TDCJ inmate numbered in that range had a package then). The
  extension asks the IBP server (`http://ibp-server.local/api/requests/legacy/<id>/inmate`,
  so the computer must be on the IBP LAN) for that request's inmate and fills
  in the TDCJ #. Federal or tossed requests, unknown IDs, or no server give an
  error asking for the TDCJ # by hand. A number typed with leading zeros
  (`00268213`) is always a TDCJ #. On the mock portal, the mock's own `/api`
  stands in for the server (IDs ending in 000 are not found, 999 federal, 998
  tossed).
- Vendor is set to **Inside Book Project** and Date Ordered to today if they're empty.
- With both in, it presses the portal's **Search Inmate**. The volunteer checks
  the name and unit in the dialog and clicks **Submit Shipment for Inmate**
  themselves. The extension never submits.

## Batch registration

Books recorded at IBP's packing station (ibp-frontend `/packages`) are
registered here in a batch, after packing and QC are done for the day. When
the IBP server answers, the Add New Shipment page shows a purple panel:
"IBP: N books not registered yet" and **Register books from IBP**.

- The batch loads `GET /api/registration-queue` (every Texas book not
  registered yet) and, for each book, fills title, author, TDCJ #, vendor and
  date and presses **Search Inmate**. The scan box is hidden meanwhile.
- The volunteer checks the inmate and clicks **Submit Shipment for Inmate**
  (or presses Enter). The extension lets the click through only if the form
  still holds the book's title, author and TDCJ #, and the dialog shows the
  book's TDCJ # and the SID its own search found; otherwise it blocks the
  click and refills the form.
- When the portal's "Submission successful" page appears, the book is
  reported registered (`POST /api/requests/<code>/items/<id>/registrations`
  with the item revision the form was filled from) and the next book is
  filled. If the book was edited or deleted in IBP meanwhile, IBP refuses
  and the batch says so; if the server can't be reached, it's retried.
- **Skip** (inmate not found, a portal rejection, a wrong book) moves on and
  changes nothing; the book comes back in the next batch. **Refill and search
  again** redoes the current book. **Stop batch** ends early.
- The end shows what was registered and skipped (with the portal's message),
  linking each package's station page.
- Submit reloads the page, so the batch is kept in `chrome.storage.local`;
  a reload resumes it. Only the background worker writes it, one
  compare-and-swap at a time, and it sends the registration reports itself
  from the stored rows. It belongs to the tab (the browser's tab id) and site
  it was started in and the IBP server it was loaded from: another tab
  offers **Continue it here** (which stops it in the first tab at once, and
  waits while that tab is submitting), another site only **Discard it**, and
  reports for another server are refused.
- A book counts as saved only on the portal's redirect after its Submit: a
  "Submission successful" page with a new confirmation number that still
  shows that book's title and author. A reload, Back, or a link to an older
  success page doesn't count; the batch asks the volunteer to check the
  portal's shipment history instead. (Check on the real portal during the
  pilot that its save redirects, as the mock's does.)
- Batch messages go to the configured IBP server only from the real portal
  (`https://bookportal.tdcj.texas.gov`, checked from the message's sender),
  and never follow redirects. The mock portal gets its own `/api`, so a demo
  can never mark real books.

Needs ibp-backend 1.0.7 or later (the queue, registrations, and the
`/requests/legacy/…` old-label lookup this version uses), so release the
extension after that backend is deployed.

## Install

### Chrome / Chromium

**Chrome Web Store (unlisted):** submitted for review 2026-11-03 as version
0.2.1; the link goes here once it's approved. To release: bump `version`,
run `deploy/build-chrome.sh`, and upload the zip from `web-ext-artifacts/` in
the developer dashboard (Chrome blocks extensions from automating it). The
reviewer test instructions point at the mock portal. Store icon: the 96px
artwork on a 128px transparent canvas.

**Unpacked, for development:**

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → this folder.
2. No API keys are needed: lookups go through the IBP server (see
   ibp-backend's `[books]` config). **Extension options → Test book lookup**
   checks that this computer can reach it. **IBP server** in the options
   overrides `http://ibp-server.local` for this browser only, e.g. with the
   Pi's tailnet address `http://100.119.68.125` to test off the LAN (saving
   asks for access to that address; the manifest's
   `optional_host_permissions` allow any). Versions before 0.5 kept keys in
   the browser (built-in `keys.json`, the options page or browser policy);
   0.5 deletes the ones saved in options, and any policy keys can be removed.

### Firefox

The same folder is also a Firefox extension. Signed, self-hosted builds:

- **Install:** open <https://bookportal.jstarr.me/firefox/latest.xpi> in
  Firefox and click **Add**. It updates itself from
  `https://bookportal.jstarr.me/firefox/updates.json` (the manifest's gecko
  `update_url`).
- **Release:** bump `version` in `manifest.json` (commit it), then run
  `deploy/sign-firefox.sh`. It stages the files, signs them as
  an unlisted add-on on addons.mozilla.org (AMO API keys: Bitwarden item
  `Mozilla`), keeps the signed files in `web-ext-artifacts/firefox/`
  (gitignored), regenerates `updates.json`, and
  rsyncs that folder to `jstarr-beelink:/opt/mediaserver/bookportal/firefox/`,
  which the mock container serves at `/firefox/`. No redeploy needed.
- **Try unsigned:** `about:debugging#/runtime/this-firefox` → **Load Temporary
  Add-on…** → `manifest.json` (gone when Firefox restarts).
- If the scan box doesn't appear, open the extension's options: if site access
  is off it shows a **Grant access** button.

`npx web-ext lint --self-hosted` checks the package (one expected warning:
Firefox ignores `background.service_worker`).

## Mock portal

`mock-portal/` is a stand-in for the Book Portal's dashboard and shipment
pages, for demos and testing. It has the same form structure and element IDs
the extension relies on, but none of TDCJ's branding, made-up inmates only
(any TDCJ # up to 8 digits returns a generated fake inmate; `00000000` shows
the "not found" dialog), a stand-in `/api/books` (a few canned merges, one per
confidence level, e.g. `9780451524935` is low; other ISBNs come from Open
Library), a stand-in IBP registration queue for batch mode (five demo books,
one for the "not found" inmate and one whose title has `<>`, which the mock
portal refuses), and in-memory shipments (max 200; **Reset demo**
clears them and the queue; a restart wipes them). Only ISBNs the mock doesn't know leave
it (to Open Library).

- Local: `npm run mock` → <http://localhost:8137/BookPortal/protected/dashboard.action>
- Hosted (public, no login): <https://bookportal.jstarr.me/BookPortal/protected/dashboard.action>,
  a container on jstarr-beelink built from a clone of this repo at
  `/opt/mediaserver/bookportal/app`. `deploy/deploy.sh` deploys the pushed
  `main` (refuses unpushed work). The SWAG proxy-conf and compose service
  live in the beelink's mediaserver repo.

The extension runs on the real portal, `localhost`, and `bookportal.jstarr.me`.
If the real portal's page changes, update the mock to match.

## Development

`npm test` runs the ISBN/TDCJ parsing and batch-check tests. `npm install &&
npm run e2e` starts the mock portal and drives the extension through a whole
shipment, then a batch (registered, not-found, rejected, cancelled, skipped
and edited books, blocked submits, a reload), in headless Chromium (needs
`/usr/bin/chromium` or `$CHROMIUM`). After editing,
press reload on the extension's card in `chrome://extensions` and reload the portal page.

The portal's form logic is in its `shipmentEntry.js`: Search Inmate POSTs
`searchType`/`searchValue` to `searchInmate` and opens `#dialog_inmate_detail`;
Submit copies the fields into hidden inputs and posts `submitShipmentEntry.action`.
If the portal changes those element IDs, the extension stops working (it quietly
does nothing if `#bookTitle` etc. are missing). The IDs are in `portal.js`.
