# ibp-book-portal-extension

Chrome extension for the TDCJ Book Portal's **Add New Shipment** form
(`bookportal.tdcj.texas.gov/BookPortal/protected/startShipmentEntry.action`).
A volunteer scans a book's ISBN and the IBP package label (or types the
ISBN / TDCJ number and presses Enter) with a USB barcode scanner, in either order:

- **ISBN** → title and author, looked up from Open Library, with Google
  Books as a fallback. Both fields stay editable; fix odd titles before submitting.
- **Package label** (`TEX-<inmate id>-<index>` Code128, printed by ibp-backend)
  or a bare **TDCJ #** → zero-padded to 8 digits and put in the TDCJ # field
  (SID is cleared). `FED-…` labels are rejected; the portal is TDCJ only.
- Vendor is set to **Inside Book Project** and Date Ordered to today if they're empty.
- With both in, it presses the portal's **Search Inmate**. The volunteer checks
  the name and unit in the dialog and clicks **Submit Shipment for Inmate**
  themselves. The extension never submits.

## Install

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → this folder.
2. Optional: extension **Details → Extension options** → paste a Google Books
   API key → **Save and test**. The key is stored only in that browser
   (`chrome.storage.local`); never commit it. It's in Bitwarden as `books-apikey`.

Without a key, Google Books requests share Google's anonymous daily quota,
which is usually used up, so in practice only Open Library answers.

### Getting a Google Books key

1. <https://console.cloud.google.com/> → create (or pick) a project.
2. **APIs & Services → Library** → enable **Books API**.
3. **APIs & Services → Credentials → Create credentials → API key**.
4. Edit the key: **API restrictions → Restrict key → Books API**. The free
   quota is 1,000 requests/day, which is plenty here.

## Development

`node --test test/scan.test.js` runs the ISBN/TDCJ parsing tests. After editing,
press reload on the extension's card in `chrome://extensions` and reload the portal page.

The portal's form logic is in its `shipmentEntry.js`: Search Inmate POSTs
`searchType`/`searchValue` to `searchInmate` and opens `#dialog_inmate_detail`;
Submit copies the fields into hidden inputs and posts `submitShipmentEntry.action`.
If the portal changes those element IDs, `content.js` stops working (it quietly
does nothing if `#bookTitle` etc. are missing).
