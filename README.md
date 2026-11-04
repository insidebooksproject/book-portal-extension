# ibp-book-portal-extension

Chrome extension for the TDCJ Book Portal's **Add New Shipment** form
(`bookportal.tdcj.texas.gov/BookPortal/protected/startShipmentEntry.action`).
A volunteer scans a book's ISBN and the IBP package label (or types the
ISBN / TDCJ number and presses Enter) with a USB barcode scanner, in either order:

- **ISBN** → title and author, looked up from ISBNdb (only if a key is set),
  then Open Library, then Google Books. Both fields stay editable; fix odd titles before submitting.
- **Package label** (`TEX-<inmate id>-<index>` Code128, printed by ibp-backend)
  or a bare **TDCJ #** → zero-padded to 8 digits and put in the TDCJ # field
  (SID is cleared). `FED-…` labels are rejected; the portal is TDCJ only.
- Vendor is set to **Inside Book Project** and Date Ordered to today if they're empty.
- With both in, it presses the portal's **Search Inmate**. The volunteer checks
  the name and unit in the dialog and clicks **Submit Shipment for Inmate**
  themselves. The extension never submits.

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
2. **Required setup:** the Google Books API key (Bitwarden `books-apikey`).
   It is never bundled in the extension. Either set it per browser in the
   extension's **Details → Extension options** → **Save and test**, or (on
   IBP machines) by browser policy, which the extension reads as managed
   storage (`googleBooksKey`, schema in `managed_schema.json`). An ISBNdb key
   (`isbndbKey`, optional, same two ways) makes ISBNdb the first lookup. Until a key is
   set, the scan box shows a "Setup needed" warning and lookups use Open
   Library only.

### Firefox

The same folder is also a Firefox extension. Signed, self-hosted builds:

- **Install:** open <https://bookportal.jstarr.me/firefox/latest.xpi> in
  Firefox and click **Add**. It updates itself from
  `https://bookportal.jstarr.me/firefox/updates.json` (the manifest's gecko
  `update_url`).
- **Release:** bump `version` in `manifest.json`, run `deploy/sign-firefox.sh`
  (signs as an unlisted add-on on addons.mozilla.org with the API keys in
  Bitwarden item `Mozilla`, then writes `mock-portal/firefox/`), commit, push,
  and run `deploy/deploy.sh`.
- **Try unsigned:** `about:debugging#/runtime/this-firefox` → **Load Temporary
  Add-on…** → `manifest.json` (gone when Firefox restarts).
- If the scan box doesn't appear, open the extension's options: if site access
  is off it shows a **Grant access** button.

`npx web-ext lint --self-hosted` checks the package (one expected warning:
Firefox ignores `background.service_worker`).

### Getting a Google Books key

1. <https://console.cloud.google.com/> → create (or pick) a project.
2. **APIs & Services → Library** → enable **Books API**.
3. **APIs & Services → Credentials → Create credentials → API key**.
4. Edit the key: **API restrictions → Restrict key → Books API**. The free
   quota is 1,000 requests/day, which is plenty here.

## Mock portal

`mock-portal/` is a stand-in for the Book Portal's dashboard and shipment
pages, for demos and testing. It has the same form structure and element IDs
the extension relies on, but none of TDCJ's branding, made-up inmates only
(any TDCJ # up to 8 digits returns a generated fake inmate; `00000000` shows
the "not found" dialog), and in-memory shipments (max 200; **Reset demo**
clears them; a restart wipes them). Nothing is sent anywhere.

- Local: `npm run mock` → <http://localhost:8137/BookPortal/protected/dashboard.action>
- Hosted (public, no login): <https://bookportal.jstarr.me/BookPortal/protected/dashboard.action>,
  a container on jstarr-beelink built from a clone of this repo at
  `/opt/mediaserver/bookportal/app`. `deploy/deploy.sh` deploys the pushed
  `main` (refuses unpushed work). The SWAG proxy-conf and compose service
  live in the beelink's mediaserver repo.

The extension runs on the real portal, `localhost`, and `bookportal.jstarr.me`.
If the real portal's page changes, update the mock to match.

## Development

`npm test` runs the ISBN/TDCJ parsing tests. `npm install && npm run e2e`
starts the mock portal and drives the extension through a whole shipment in
headless Chromium (needs `/usr/bin/chromium` or `$CHROMIUM`, and network for
the ISBN lookup). After editing,
press reload on the extension's card in `chrome://extensions` and reload the portal page.

The portal's form logic is in its `shipmentEntry.js`: Search Inmate POSTs
`searchType`/`searchValue` to `searchInmate` and opens `#dialog_inmate_detail`;
Submit copies the fields into hidden inputs and posts `submitShipmentEntry.action`.
If the portal changes those element IDs, `content.js` stops working (it quietly
does nothing if `#bookTitle` etc. are missing).
