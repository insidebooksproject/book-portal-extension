# book-portal-extension

IBP Book Portal Scanner, a Firefox extension for the TDCJ Book Portal's
**Add New Shipment** form
(`bookportal.tdcj.texas.gov/BookPortal/protected/startShipmentEntry.action`).
A volunteer scans a book's ISBN and the IBP package label with a USB barcode
scanner (or types the ISBN / TDCJ # and presses Enter), in either order:

- **ISBN** → title and author from the IBP server
  (`http://ibp-server.local/api/books/<isbn>`), which asks ISBNdb, Open
  Library, Google Books and the Library of Congress and has Claude merge their
  answers; the API keys live only on the server. A low-confidence merge says
  so in the status line, and the warning stays there while the inmate dialog
  is open. If the server can't be reached, Open Library is asked directly.
  Both fields stay editable; fix odd titles before submitting.
- **UPC** (some mass-market paperbacks have only a retail UPC, often with a
  2- or 5-digit add-on, on the cover) → the IBP server
  (`GET /api/books/upc/<upc+add-on>`) looks it up in the UPCs volunteers
  have saved (no outside lookup service: none turned up useful results), and
  the title and author fill in as for an ISBN. Only the exact code is
  matched: the 12-digit UPC identifies just the publisher and price point,
  and the add-on tells its titles apart. If the server doesn't know the UPC
  (or can't be reached), the status line asks for the ISBN barcode inside the
  front cover, or the ISBN or title and author typed in; if it knows the
  UPC's ISBN but has no title for it, it asks for the title and author.
  **Saving:** when an unknown UPC *with an add-on* is followed by an ISBN
  (scanned or typed) that looks up, the extension saves it on the server
  (`PUT /api/books/upc/<code>`, in the background; a failure is only logged
  to the console), so the next copy's UPC scan finds it; the status line
  says so at the UPC scan. A bare UPC (no add-on) is never saved, since it
  would give every title at that price one ISBN, nor is a title typed by
  hand; Clear, another UPC scan or a failed ISBN lookup forget the pending UPC.
- **Buttons** on a row under the scan box, for titles with no ISBN, count as
  the book scan: **Resource Guide** → title "Resource Guide", author "Inside
  Books Project"; **Self-Care Zine** → title "Self-Care on the Inside",
  author "Everett Redente" (the Sylvia Rivera Law Project's 2017 zine).
  They are listed in `PRESETS` in `content.js`.
- **Package label** (`TEX-<inmate id>-<index>` Code128, printed by the IBP
  backend) or a bare **TDCJ #** → zero-padded to 8 digits and put in the
  TDCJ # field (SID is cleared). `FED-…` labels are rejected; the portal is
  TDCJ only.
- **Old package labels** (printed before the 2026-11-02 cutover) encode only
  the legacy request ID (1–270049), which looks like a TDCJ #. A bare number
  is taken as an old label when it arrives as a scanner burst, or when it's
  typed and in 264807–270049 (the IDs on packages from the six months before
  the cutover; no TDCJ inmate numbered in that range had a package then). The
  extension asks the IBP server
  (`http://ibp-server.local/api/requests/legacy/<id>/inmate`; there is no
  fallback) for that request's inmate and fills in the TDCJ #. Federal or
  tossed requests, unknown IDs, or no server give an error asking for the
  TDCJ # by hand. A number typed with leading zeros (`00268213`) is always a
  TDCJ #.

With both in, the extension presses the portal's **Search Inmate**. The
dialog covers the form, so the extension adds the title and author (and any
title warning) under the inmate's details. The volunteer checks the inmate
and the book and clicks **Submit Shipment for Inmate** themselves: the
extension never submits.

- **Same inmate for the next book:** volunteers usually register several
  books for one inmate in a row, so after a submit the TDCJ # stays filled
  in and the status line says who it is and how many books so far; the next
  book scan searches that inmate again, and the inmate dialog warns that
  it's the same inmate as the last book. Scanning the next package's label
  (or a TDCJ #), Clear, or editing the TDCJ # ends it, and a plain reload
  doesn't bring it back. It's kept in the tab's `sessionStorage` (cleared
  when the tab closes) across the reload after each submit.
- **Saved:** a submit counts as saved if the page after it came by
  navigation (not a reload or Back), within 10 minutes, and shows a message
  that isn't a refusal; a confirmation number in it must be a new one. After
  a "Shipment NOT saved" message the status line says nothing was recorded.
- **Recorded in IBP:** when the inmate came from a `TEX-…` package label
  (the carried-over inmate keeps it) and the shipment is saved, the
  extension tells the IBP server
  (`POST /api/requests/<code>/portal-registrations`: ISBN, title and author
  as submitted, TDCJ #, and the portal's confirmation number). The server
  marks that package's matching book registered (one the packing station
  recorded), or records the book already registered, so the package page
  and shippy's check see it. The status line says whether it was recorded.
  If the server can't be reached or fails, the report is kept in the
  extension's local storage and retried with the next one (resending the
  same confirmation number is harmless); a refusal is shown and dropped. A
  typed TDCJ # or an old numeric label records nothing, and so does a saved
  message with no confirmation number the extension can read (the status
  line says so).
- **Sent from this tab:** a table to the right of the form (below it in a
  narrow window) lists the saved shipments from this tab, newest first (the
  last 10, with the session's count): time, inmate and TDCJ #, title. Rows
  for the TDCJ # in the form are highlighted. If the book in the form
  already went to that TDCJ # this session, the inmate dialog shows a red
  warning (the portal can't undo a shipment). Kept in the tab's
  `sessionStorage`, like the carry-over.
- **Vendor** is always **Inside Book Project** and **Date Ordered** always
  today, and both rows are hidden (the portal still reads the fields). If the
  portal's vendor list ever loses Inside Book Project, Vendor shows again so
  it can be picked by hand, and a red warning in the scan panel says so.
- **Layout:** the scan box sits above the form, as wide as its rows. IBP
  doesn't use SID numbers, so the extension hides the SID # row (and the
  inmate dialog's SID line), the "-OR-" row, the "Search Inmate" heading and
  hint, and the required-field instructions, and moves Logout beside the
  heading. The rows show as Title, Author, TDCJ #, then Search Inmate (a
  display-only reorder), so the whole form fits on a laptop screen without
  scrolling.
- **Keyboard:** Tab and Shift+Tab go scan box → Title → Author → TDCJ # →
  Search Inmate and around (the order they're shown; the panel's buttons
  are skipped). Esc goes back to the scan box (in the inmate dialog it's
  Cancel, which also returns there). Enter in Title, Author or TDCJ # after
  a hand edit carries on: it searches if the book and inmate are in, or goes
  back to the scan box for what's missing. A short TDCJ # typed there gets
  its leading zeros.

## Batch registration

Books recorded at IBP's packing station (ibp-frontend `/packages`) are
registered here in a batch, after packing and QC are done for the day. When
the IBP server answers, the Add New Shipment page shows a purple panel under
the form (so scan mode's page still fits a laptop screen): "IBP: N books not
registered yet" and **Register books from IBP**. During a batch it takes the
scan box's place above the form.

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
  Scan mode's own recording (`portal-registrations`), its same-inmate
  carry-over and its "Sent from this tab" list leave batch saves alone.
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

Firefox 140 or newer (Firefox for Android 142 or newer). Builds are signed as
unlisted add-ons on addons.mozilla.org and served by GitHub Pages from this
repo's `gh-pages` branch: <https://insidebooksproject.github.io/book-portal-extension/firefox/>.

- The station image (`insidebooksproject/kiosk`, Debian's firefox-esr)
  force-installs
  <https://insidebooksproject.github.io/book-portal-extension/firefox/latest.xpi> by Firefox
  policy (add-on ID `book-portal-scanner@ibp.jstarr.me`). The old Chromebook
  kiosk (archived `jonkensta/ibp-book-portal-kiosk`) runs Firefox ESR 140.
- On any other Firefox, open that link and click **Add**.
- It updates itself from
  `https://insidebooksproject.github.io/book-portal-extension/firefox/updates.json`
  (the manifest's gecko `update_url`). Versions up to 0.7.0 still ask the old
  host, `https://bookportal.jstarr.me/firefox/updates.json`, which offers them
  the newest build from GitHub Pages.
- If the scan box doesn't appear, open the extension's options: if site access
  is off it shows a **Grant access** button.

No API keys are needed: lookups go through the IBP server (see the `[books]`
section of the backend's `sample.conf`). **Extension options → Test book
lookup** checks that this computer can reach it. **IBP server** in the options
overrides `http://ibp-server.local` for this browser only, e.g. with the Pi's
tailnet address `http://100.119.68.125` to test off the LAN (saving asks for
access to that address; the manifest's `optional_host_permissions` allow any).
Keys from before 0.5 are unused: the extension deletes any saved in its
options, and any set by browser policy can be removed.

## Development

`npm test` runs the `scan.js` tests (ISBN/UPC/TDCJ parsing, confirmation
numbers) and the `batch-core.js` ones (batch checks). `npm install && npm run
e2e` starts the mock portal and drives the extension (installed as a
temporary add-on) through a whole shipment, then a batch (registered,
not-found, rejected, cancelled, skipped and edited books, blocked submits, a
reload), in headless Firefox (needs `/usr/bin/firefox` or `$FIREFOX`). To test on Firefox
ESR 140 (the minimum, as on the old Chromebook kiosk), download one with
`npx @puppeteer/browsers install firefox@esr_140.17.0esr --path <dir>` and
point `FIREFOX` at the `firefox` binary it prints. `npx web-ext lint
--self-hosted` checks the package.

To try it unsigned: `about:debugging#/runtime/this-firefox` → **Load
Temporary Add-on…** → `manifest.json` (gone when Firefox restarts). After
editing, press **Reload** on its card there and reload the portal page.

The portal's form logic is in its `shipmentEntry.js`: Search Inmate POSTs
`searchType`/`searchValue` to `searchInmate` and opens `#dialog_inmate_detail`;
Submit copies the fields into hidden inputs and posts `submitShipmentEntry.action`.
If the portal changes those element IDs, the extension stops working (it quietly
does nothing if `#bookTitle` etc. are missing). The IDs are in `portal.js`.

## Mock portal

`mock-portal/` is a stand-in for the Book Portal's dashboard and shipment
pages, for demos and the e2e test:

- Local: `npm run mock` → <http://localhost:8137/BookPortal/protected/dashboard.action>
- Hosted (public, no login): <https://bookportal.jstarr.me/BookPortal/protected/dashboard.action>,
  a container on jstarr-beelink built from a clone of this repo at
  `/opt/mediaserver/bookportal/app`. `deploy/deploy.sh` deploys the pushed
  `main` (refuses uncommitted or unpushed work). The SWAG proxy-conf and
  compose service live in the beelink's mediaserver repo.

It has the same form structure and element IDs the extension relies on, and
the shipment page copies the real page's layout and styles (sizes, spacing,
fonts, colours; measured 2026-11-11), so the extension lays out the same on
both. If the real portal's page changes, update the mock to match. It has none
of TDCJ's branding (a striped MOCK banner the height of TDCJ's header instead)
and made-up inmates only (any TDCJ # up to 8 digits returns a generated fake
inmate; `00000000` shows the "not found" dialog). Shipments are kept in memory
(max 200); **Reset demo** clears them and a restart wipes them.

Besides the real portal, the extension runs on `localhost` and
`bookportal.jstarr.me`, and there it sends its IBP server calls to the mock's
own `/api` instead:

- `/api/books`: a few canned merges, one per confidence level (e.g.
  `9780451524935` is low); other ISBNs are asked of Open Library, the only
  thing that leaves the mock.
- `/api/books/upc`: `07014203450851499` is known, `07014203450812` has an
  ISBN but no book, `000000000000` answers a 500, others are not found until
  saved by a PUT (reset with the demo).
- `/api/requests/legacy/<id>/inmate` (old labels; also the deprecated
  `/api/inmates/by-request/<id>`): IDs up to 270049 are found, except those
  ending in 000; ...999 is federal and ...998 tossed.
- `/api/requests/<code>/portal-registrations`: kept in memory, reset with the
  demo.
- `/api/registration-queue` and `/api/requests/<code>/items/<id>/registrations`
  (batch mode): five demo books, one for the "not found" inmate and one whose
  title has `<>`, which the mock portal refuses; reset with the demo.

## Release

Bump `version` in `manifest.json` and commit it, then run
`deploy/sign-firefox.sh` (needs `jq`, push access to this repo and an unlocked
Bitwarden vault for the AMO API keys, item `Mozilla`). It stages the extension
files, signs them as an unlisted add-on on addons.mozilla.org (AMO refuses a
version twice), keeps `ibp-book-portal-scanner-<version>.xpi`, `latest.xpi`
and a regenerated `updates.json` in `web-ext-artifacts/firefox/` (gitignored),
and commits those three to the `gh-pages` branch, which GitHub Pages serves
within a minute or two. Until no install is older than 0.7.1 it also rsyncs
them to `jstarr-beelink:/opt/mediaserver/bookportal/firefox/` (the old host,
which those versions ask for updates; needs SSH there, or `LEGACY_HOST=` to
skip). Builds 0.3.2 to 0.4.0 had API keys inside them and are no longer served
anywhere.
