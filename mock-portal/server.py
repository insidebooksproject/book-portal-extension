#!/usr/bin/env python3
"""Mock of the TDCJ Book Portal's shipment pages, for demos and testing.

It copies the real portal's form structure and element IDs (what the
extension depends on) but not its branding, and does nothing real: inmates
are made up, shipments live in memory and vanish on exit.

    python3 mock-portal/server.py [--port 8137]
    open http://localhost:8137/BookPortal/protected/dashboard.action
"""

import argparse
import html
import itertools
import json
import time
import os
import re
import urllib.parse
import urllib.request
from datetime import date
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).parent
# Signed Firefox add-ons (signed outside the image by deploy/sign-firefox.sh, so they are mounted in, not built in).
FIREFOX_DIR = Path(os.environ.get("FIREFOX_DIR", HERE / "firefox"))
BASE = "/BookPortal/protected/"

# Fixed fictional inmates. TDCJ and SID numbers are 8 digits like the real ones.
INMATES = [
    {"name": "DOE, JOHN", "tdcj": "01234567", "sid": "09876543", "unit": "Example Unit"},
    {"name": "ROE, RICHARD", "tdcj": "02345678", "sid": "08765432", "unit": "Sample Unit"},
    {"name": "SMITH, JANE", "tdcj": "00123456", "sid": "07654321", "unit": "Demo Unit"},
]

VENDORS = [
    "A New Life Bible School",
    "ABE Books Processing Acct",
    "Inside Book Project",
    "Prison Library Book Project",
    "The Living Water Project",
]

SHIPMENTS: list[dict] = []
SHIPMENT_IDS = itertools.count(1)
MAX_SHIPMENTS = 200  # it's public-facing; keep memory bounded


# Any other 8-digit TDCJ number gets a made-up inmate, so demos can use any
# number. 00000000 stays "not found" to show that dialog.
NOT_FOUND = "00000000"
FIRST = ["ALEX", "JORDAN", "TAYLOR", "MORGAN", "CASEY", "RILEY", "JAMIE", "AVERY", "DREW", "SAM"]
LAST = ["GARCIA", "JOHNSON", "LEE", "MARTINEZ", "NGUYEN", "PATEL", "ROBINSON", "WALKER", "YOUNG", "BROWN"]
UNITS = ["Example Unit", "Sample Unit", "Demo Unit", "Placeholder Unit", "Test Unit"]
GENERATED: dict[str, dict] = {}  # by SID, so submit can find them again
MAX_GENERATED = 1000


def made_up_inmate(tdcj: str) -> dict:
    n = int(tdcj)
    inmate = {
        "name": f"{LAST[n % 10]}, {FIRST[(n // 10) % 10]}",
        "tdcj": tdcj,
        "sid": f"{(n * 7919 + 1234567) % 100_000_000:08d}",  # fake, stable per TDCJ #
        "unit": UNITS[(n // 100) % len(UNITS)],
    }
    if len(GENERATED) >= MAX_GENERATED:
        GENERATED.pop(next(iter(GENERATED)))
    GENERATED[inmate["sid"]] = inmate
    return inmate


def find_inmate(search_type: str, value: str):
    value = value.strip()
    if not value.isdigit() or len(value) > 8:
        return None
    value = value.zfill(8)
    known = next((i for i in INMATES if i.get(search_type) == value), None)
    if known:
        return known
    if search_type == "sid":
        return GENERATED.get(value)
    if search_type == "tdcj" and value != NOT_FOUND:
        return made_up_inmate(value)
    return None


# Stand-in for ibp-backend's GET /api/requests/legacy/{id}/inmate, which maps an
# old package label's request ID to its inmate. IDs up to 270049 exist, except
# ones ending in 000 (not found); ...999 is a federal inmate and ...998 a
# tossed request, to show those errors.
LEGACY_MAX = 270049


# Stand-in for ibp-backend's GET /api/books/{isbn}. The real one asks several
# book sites and has Claude merge them; here a few books are canned (as
# Claude merges, with each confidence level) and anything else is asked of
# Open Library, so the demo works with real books.
BOOKS = {
    "9780140449136": ("Crime and Punishment", "Fyodor Dostoyevsky", "claude", "high"),
    "9780399590504": ("Educated: A Memoir", "Tara Westover", "claude", "medium"),
    "9780451524935": ("1984", "George Orwell", "claude", "low"),
}


def book_lookup(isbn: str):
    if isbn in BOOKS:
        title, author, source, confidence = BOOKS[isbn]
    else:
        url = ("https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys=ISBN:"
               + urllib.parse.quote(isbn))
        try:
            with urllib.request.urlopen(url, timeout=10) as res:
                book = json.load(res).get(f"ISBN:{isbn}")
        except (OSError, ValueError):
            book = None
        if not book or not book.get("title"):
            return None
        title = ": ".join(x for x in (book.get("title"), book.get("subtitle")) if x)
        author = ", ".join(a.get("name", "") for a in book.get("authors") or [])
        source, confidence = "openlibrary", None
    return {"isbn": isbn, "title": title, "author": author or None,
            "source": source, "confidence": confidence}


# Stand-in for ibp-backend's GET/PUT /api/books/upc/{code} (code = UPC-A +
# add-on, 12/14/17 digits). The real one answers only from the UPCs
# volunteers' scans have saved (only codes with an add-on); here one code is
# known and saved ones are kept in memory (reset with the demo). UPC
# 000000000000 (any add-on) answers 500, as when the server fails; 404s say
# why in "reason" ("no_isbn", or "no_book" with the ISBN).
UPC_KNOWN = {"07014203450851499": "9780399590504"}  # Educated: A Memoir
# Maps to an ISBN with no book details: 404 with reason "no_book".
UPC_NO_BOOK = {"07014203450812": "9780306406157"}
UPC_LEARNED: dict[str, str] = {}
MAX_UPC_LEARNED = 200


def upc_code_valid(code: str) -> bool:
    return code.isdigit() and len(code) in (12, 14, 17)


# Stand-in for ibp-backend's registration queue (GET /api/registration-queue)
# and POST /api/requests/{code}/items/{item_id}/registrations, for batch mode.
# A few demo books, reset with the demo; one is for inmate 00000000 (not found
# on the portal) and one has a title the mock portal rejects.
def demo_queue() -> list[dict]:
    books = [
        ("TEX-01234567-3", 1, "Crime and Punishment", "Fyodor Dostoyevsky", "01234567"),
        ("TEX-01234567-3", 2, "Educated: A Memoir", "Tara Westover", "01234567"),
        ("TEX-00000000-1", 3, "Meditations", "Marcus Aurelius", NOT_FOUND),
        ("TEX-02345678-5", 4, "Algebra <Second Edition>", "I. M. Gelfand", "02345678"),
        ("TEX-00123456-2", 5, "1984", "George Orwell", "00123456"),
    ]
    return [{"code": c, "item_id": i, "revision": 0, "title": t, "author": a,
             "tdcj_number": n, "registered": False} for c, i, t, a, n in books]


QUEUE: list[dict] = demo_queue()
REGISTRATIONS: list[dict] = []
# Test hook: when set, the stand-in IBP API answers with a redirect here.
REDIRECT_TO: list[str] = []
# Test hook: how many coming submits to drop (204, nothing saved, the page stays).
DROP_SUBMITS = [0]
# Test hook: seconds to hold each registration report.
REPORT_DELAY = [0.0]
MAX_QUEUE = 50


def queue_entry(entry: dict) -> dict:
    return {k: v for k, v in entry.items() if k != "registered"}


def register(code: str, item_id: str, revision) -> tuple[int, dict]:
    entry = next((e for e in QUEUE if e["code"] == code and str(e["item_id"]) == item_id), None)
    if entry is None:
        return 404, {"detail": "Package item not found."}
    if entry["registered"]:
        return 409, {"detail": "The book is already registered."}
    if revision != entry["revision"]:
        return 409, {"detail": "The book was changed since the form was filled."}
    entry["registered"] = True
    REGISTRATIONS.append(queue_entry(entry))
    del REGISTRATIONS[:-MAX_QUEUE]
    print(f"mock registration: {REGISTRATIONS[-1]}", flush=True)
    return 201, queue_entry(entry)


# Stand-in for ibp-backend's POST /api/requests/{code}/portal-registrations
# (scan mode records each book the portal saves for a TEX package label).
# Kept in memory; the same confirmation number again for a package is a
# retry (200). Test hook: FAIL_REPORTS answers the next N with a 503.
PORTAL_REGISTRATIONS: list[dict] = []
FAIL_REPORTS = [0]
# Test hook: the wording of the success message ({id} is the confirmation
# number), to try wordings the real portal might use.
SUCCESS_MESSAGE_DEFAULT = "Submission successful.  Confirmation #: {id}"
SUCCESS_MESSAGE = [SUCCESS_MESSAGE_DEFAULT]
# Test hook: the id of the element that holds the portal's message after a
# submit, to try a portal whose markup changed.
CONFIRMATION_ID_DEFAULT = "div_shipment_confirmation_message"
CONFIRMATION_ID = [CONFIRMATION_ID_DEFAULT]


def portal_registration(code: str, body) -> tuple[int, dict]:
    if FAIL_REPORTS[0]:
        FAIL_REPORTS[0] -= 1
        return 503, {"detail": "Service unavailable."}
    if not isinstance(body, dict):
        return 422, {"detail": "Expected a JSON object."}
    m = re.fullmatch(r"TEX-(\d{1,8})-(\d+)", code, re.IGNORECASE)
    if not m:
        return 404, {"detail": "Request not found."}
    fields = {k: body.get(k) for k in ("isbn", "title", "author", "tdcj_number", "confirmation_number")}
    text_ok = all(isinstance(fields[k], str) and 3 <= len(fields[k].strip()) <= 100 for k in ("title", "author"))
    if not text_ok or not re.fullmatch(r"\d{8}", str(fields["tdcj_number"])) \
            or not re.fullmatch(r"[A-Za-z0-9-]{1,32}", str(fields["confirmation_number"])) \
            or fields["isbn"] is not None and not re.fullmatch(r"\d{13}", str(fields["isbn"])):
        return 422, {"detail": "Invalid report."}
    if fields["tdcj_number"] != m[1].zfill(8):
        return 409, {"detail": "The portal shipment is for a different inmate."}
    code = f"TEX-{m[1].zfill(8)}-{int(m[2])}"
    old = next((r for r in PORTAL_REGISTRATIONS
                if r["code"] == code and r["confirmation_number"] == fields["confirmation_number"]), None)
    if old:
        return 200, old
    PORTAL_REGISTRATIONS.append({"code": code, **fields})
    del PORTAL_REGISTRATIONS[:-MAX_QUEUE]
    print(f"mock portal registration: {PORTAL_REGISTRATIONS[-1]}", flush=True)
    return 201, PORTAL_REGISTRATIONS[-1]


# Stand-in for ibp-backend's POST /api/client-errors (the extension's error
# reports): one event per request, at most 16 KiB (413), kept in memory (the
# last MAX_CLIENT_ERRORS) with the time added, and listed at
# /api/_mock/client-errors. Reset with the demo.
CLIENT_ERRORS: list[dict] = []
MAX_CLIENT_ERRORS = 200
MAX_CLIENT_ERROR_BYTES = 16 * 1024


def client_error(raw: bytes) -> int:
    if len(raw) > MAX_CLIENT_ERROR_BYTES:
        return 413
    try:
        event = json.loads(raw)
    except ValueError:
        return 422
    if not isinstance(event, dict) or not isinstance(event.get("msg"), str) \
            or event.get("app") not in ("frontend", "book-portal-extension"):
        return 422
    CLIENT_ERRORS.append({**event, "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z")})
    del CLIENT_ERRORS[:-MAX_CLIENT_ERRORS]
    print(f"mock client error: {event.get('level')} {event.get('logger')}: {event['msg']}", flush=True)
    return 204


def legacy_request(request_id: int):
    if not 0 < request_id <= LEGACY_MAX or request_id % 1000 == 0:
        return None
    tdcj = f"{(request_id * 37 + 1_000_000) % 10_000_000:08d}"
    inmate = made_up_inmate(tdcj)
    last, first = inmate["name"].split(", ")
    return {
        "jurisdiction": "Federal" if request_id % 1000 == 999 else "Texas",
        "id": int(tdcj),
        "first_name": first,
        "last_name": last,
        "requests": [{
            "request_id": request_id,
            "action": "Tossed" if request_id % 1000 == 998 else "Filled",
            "date_processed": date.today().isoformat(),
        }],
    }


def page(title: str, body: str) -> bytes:
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<link rel="stylesheet" href="{BASE}static/mock.css">
</head>
<body>
<header class="mock-banner"><span>MOCK BOOK PORTAL: for IBP demos and testing. Not TDCJ; nothing here is real or sent anywhere.</span></header>
<div id="main-content" class="container"><div class="panel">
{body}
</div></div>
<footer><p>Mock data only. Restarting the server clears all shipments.</p>
<p>A stand-in for testing the IBP Book Portal Scanner extension; not affiliated with TDCJ.</p></footer>
<script src="{BASE}static/mock.js"></script>
</body>
</html>""".encode()


PRIVACY = """
<h1>IBP Book Portal Scanner: privacy</h1>
<p>The IBP Book Portal Scanner browser extension is used by Inside Books Project
volunteers to fill in the TDCJ Book Portal's shipment form.</p>
<ul>
  <li>It runs only on the TDCJ Book Portal's shipment pages (and this demo site).</li>
  <li>When a book's ISBN is scanned, it sends <b>only that ISBN</b> to Inside Books
      Project's own server on its local network, which looks up the title and author
      on book sites (ISBNdb, Open Library, Google Books, the Library of Congress) and
      uses Anthropic's Claude to merge their answers. If that server can't be reached,
      the ISBN is sent to Open Library (openlibrary.org) directly.</li>
  <li>For an old package label, it sends the label's request number to that same
      server to find the inmate it was for.</li>
  <li>When the portal saves a shipment for a book scanned with an IBP package
      label, it tells that same server which book (ISBN, title, author), which
      package and TDCJ number, and the portal's confirmation number, so Inside Books
      Project knows what was sent. If the server can't be reached, it keeps that in
      the browser's extension storage and sends it later.</li>
  <li>Batch registration loads the books Inside Books Project has recorded (title,
      author, TDCJ number and IBP package code) from that same server, and tells it
      which ones the volunteer submitted. It keeps the batch in progress in the
      browser's extension storage until the batch is closed.</li>
  <li>When something goes wrong, it sends an error report to that same server:
      what failed, the page's address without its query, the extension's version
      and, for a package, its IBP package code.</li>
  <li>Nothing is sent to anyone other than Inside Books Project's own server, Open
      Library (ISBNs only), and the Book Portal page itself, which the volunteer
      submits. The extension collects no analytics.</li>
</ul>
<p>Questions: Inside Books Project, Austin, Texas.</p>
"""


def dashboard() -> bytes:
    rows = "".join(
        f"<tr><td>{html.escape(s['name'])}</td><td>{html.escape(s['title'])}</td>"
        f"<td>PENDING</td><td>{html.escape(s['dateOrdered'])}</td></tr>"
        for s in reversed(SHIPMENTS)
    ) or '<tr><td colspan="4" class="empty">No shipments yet.</td></tr>'
    return page("BookPortal Shipment Dashboard", f"""
<h1>Your Book Portal Dashboard</h1>
<div class="toolbar">
  <a class="btn" href="startShipmentEntry.action">Add New Shipment</a>
  <a class="btn" href="reset.action">Reset demo</a>
</div>
<h2>Your Shipment History:</h2>
<table>
  <thead><tr><th>Recipient</th><th>Book</th><th>Status</th><th>Date Ordered</th></tr></thead>
  <tbody>{rows}</tbody>
</table>
<p class="hint">Any TDCJ # (up to 8 digits) finds a made-up inmate; {NOT_FOUND} shows "not found".
Fixed test inmates: {", ".join(f"TDCJ {i['tdcj']} ({i['name']})" for i in INMATES)}</p>
""")


def entry(confirmation: str = "", kept: dict | None = None, vendors: list[str] = VENDORS) -> bytes:
    # After a submit the real portal reloads this page with title, author and
    # date kept (for sending the same book to more recipients), vendor reset,
    # SID/TDCJ cleared, and "No More Recipients to Add" in place of Cancel.
    kept = kept or {}
    val = lambda k: html.escape(kept.get(k, ""), quote=True)
    options = '<option value="">-- Select Vendor--</option>' + "".join(
        f'<option value="{html.escape(v)}">{html.escape(v)}</option>' for v in vendors
    ) + '<option value="--OTHER--">--OTHER--</option>'
    confirm = (
        f'<div id="{html.escape(CONFIRMATION_ID[0], quote=True)}" class="confirm">{html.escape(confirmation)}</div>'
        if confirmation else ""
    )
    # Markup follows the real page (checked 2026-11-11): label/input rows,
    # SID # and TDCJ # rows split by "-OR-", and the inmate dialog's rows.
    return page("BookPortal Shipment Entry", f"""
<h1>Shipment Entry</h1>
<div><a class="btn" href="dashboard.action">Dashboard</a></div>
{confirm}
<div id="div_shipment_book_details">
<form id="saveShipmentEntry" name="saveShipmentEntry" action="saveShipmentEntry" method="post">
  <div class="instructions">
    <span><span class="req">*</span> <i>Indicates Required Field</i></span><br><br>
    <span><i>Complete all required Shipment Entry fields before searching for an inmate.</i></span>
  </div>
  <div class="form-container validationDiv">
    <div class="form-row">
      <label for="bookTitle" class="form-label requiredFieldLabel">Title:</label>
      <div class="inputAndError"><input type="text" id="bookTitle" class="form-input" name="shipment.book.title" maxlength="100" placeholder="Book title" value="{val('title')}"></div>
    </div>
    <div class="form-row">
      <label for="bookAuthor" class="form-label requiredFieldLabel">Author:</label>
      <div class="inputAndError"><input type="text" id="bookAuthor" class="form-input" name="shipment.book.author" maxlength="100" placeholder="Book author" value="{val('author')}"></div>
    </div>
    <div class="form-row">
      <label for="bookVendor" class="form-label requiredFieldLabel">Vendor:</label>
      <span class="vendor-container">
        <select id="bookVendor" class="form-input" name="shipment.book.vendor">{options}</select>
        <input type="text" id="otherVendorInput" class="form-input" style="display:none" placeholder="Vendor name">
      </span>
    </div>
    <div class="form-row">
      <label for="dateOrdered" class="form-label requiredFieldLabel">Date Ordered:</label>
      <input type="date" id="dateOrdered" class="form-input" name="shipment.dateOrdered" value="{val('dateOrdered')}">
    </div>
  </div>
  <span id="div_inmate_search">
    <div class="form-container">
      <h2>{"Search Another Inmate" if kept else "Search Inmate"}</h2>
      <span><i>SID # or TDCJ # must be entered before searching</i></span>
      <div class="form-row">
        <label for="sid" class="form-label">SID #:</label>
        <div class="inputAndError"><input type="text" id="sid" class="form-input" name="inmate.sid" maxlength="8" placeholder="Inmate SID #"></div>
      </div>
      <div class="form-row">-OR-</div>
      <div class="form-row">
        <label for="tdcj" class="form-label">TDCJ #:</label>
        <div class="inputAndError"><input type="text" id="tdcj" class="form-input" name="inmate.tdcj" maxlength="8" placeholder="Inmate TDCJ #"></div>
      </div>
      <div class="buttons">
        <!-- Disabled until every required field is valid (mock.js), like the real page. -->
        <button type="submit" id="button_search_inmate" class="btn" disabled>Search Inmate</button>
        {'<a class="btn" href="dashboard.action">No More Recipients to Add</a>' if kept else '<a class="btn" href="dashboard.action">Cancel</a>'}
      </div>
    </div>
  </span>
</form>
<div class="buttons"></div><!-- empty on the real page too -->
</div>

<dialog id="dialog_no_inmate_found">
  <div>
    <span class="errorText">Error</span>
    <span class="errorText">No Inmate found matching your search</span>
  </div>
  <div class="buttons"><button type="submit" id="button_close_no_inmate_match" class="btn">Close</button></div>
</dialog>

<dialog id="dialog_inmate_detail">
  <div class="form-container">
    <h3>Inmate Details</h3>
    <div class="form-row"><b>Name:</b><span id="inmateName" class="form-input"></span></div>
    <div class="form-row"><b>SID #:</b><span id="inmateSID" class="form-input"></span></div>
    <div class="form-row"><b>TDCJ #:</b><span id="inmateTDCJ" class="form-input"></span></div>
    <div class="form-row"><b>Unit:</b><span id="inmateUnit" class="form-input"></span></div>
    <div class="buttons">
      <button type="submit" id="cancel_inmate_detail" class="btn">Cancel</button>
      <button type="submit" id="button_submit_shipment_to_inmate" class="btn">Submit Shipment for Inmate</button>
    </div>
  </div>
</dialog>

<form id="form_submit_shipment_entry" action="{BASE}submitShipmentEntry.action" method="post">
  <input type="hidden" id="hidden_title" name="title">
  <input type="hidden" id="hidden_author" name="author">
  <input type="hidden" id="hidden_vendor" name="vendor">
  <input type="hidden" id="hidden_sid" name="sid">
  <input type="hidden" id="hidden_dateOrdered" name="dateOrdered">
</form>
""")


class Handler(BaseHTTPRequestHandler):
    def send(self, body: bytes, ctype="text/html; charset=utf-8", status=200):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def redirect_to(self, to: str):
        self.send_response(307)
        self.send_header("Location", to)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def redirect(self, to: str):
        self.send_response(303)
        self.send_header("Location", to)
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/", "/BookPortal/", BASE):
            return self.redirect(BASE + "dashboard.action")
        if path == BASE + "dashboard.action":
            return self.send(dashboard())
        if path == BASE + "startShipmentEntry.action":
            # The real portal redirects here after a submit, with ?shipment.id=N.
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            sid = q.get("shipment.id", [""])[0]
            s = next((s for s in SHIPMENTS if str(s["id"]) == sid), None)
            if s:
                return self.send(entry(SUCCESS_MESSAGE[0].replace("{id}", str(s["id"])), s))
            if "novendor" in q:  # ?novendor=1, for testing: a vendor list without IBP
                return self.send(entry(vendors=[v for v in VENDORS if v != "Inside Book Project"]))
            return self.send(entry())
        if path == BASE + "reset.action":
            SHIPMENTS.clear()
            QUEUE[:] = demo_queue()
            REGISTRATIONS.clear()
            PORTAL_REGISTRATIONS.clear()
            CLIENT_ERRORS.clear()
            FAIL_REPORTS[0] = 0
            SUCCESS_MESSAGE[0] = SUCCESS_MESSAGE_DEFAULT
            CONFIRMATION_ID[0] = CONFIRMATION_ID_DEFAULT
            UPC_LEARNED.clear()
            return self.redirect(BASE + "dashboard.action")
        if path in ("/privacy", "/privacy.html"):
            return self.send(page("IBP Book Portal Scanner privacy", PRIVACY))
        if path.startswith("/firefox/"):
            # Signed Firefox add-on + update manifest (deploy/sign-firefox.sh).
            f = FIREFOX_DIR / Path(path).name
            if f.is_file() and f.suffix in (".xpi", ".json"):
                ctype = "application/x-xpinstall" if f.suffix == ".xpi" else "application/json"
                return self.send(f.read_bytes(), ctype)
        if path.startswith("/api/books/upc/"):
            code = path.rsplit("/", 1)[1]
            if not upc_code_valid(code):
                return self.send(b'{"detail": "Not a valid UPC."}', "application/json", 422)
            if code.startswith("0" * 12):
                return self.send(b"Internal Server Error", "text/plain", 500)
            isbn = UPC_KNOWN.get(code) or UPC_NO_BOOK.get(code) or UPC_LEARNED.get(code)
            if not isbn:
                return self.send(b'{"detail": "No ISBN known for this UPC.", "reason": "no_isbn"}',
                                 "application/json", 404)
            found = None if code in UPC_NO_BOOK else book_lookup(isbn)
            if found:
                return self.send(json.dumps({**found, "upc_source": "volunteer"}).encode(), "application/json")
            body = {"detail": "No book details for this UPC's ISBN.", "reason": "no_book", "isbn": isbn}
            return self.send(json.dumps(body).encode(), "application/json", 404)
        if path.startswith("/api/books/"):
            isbn = path.rsplit("/", 1)[1]
            if not isbn.isdigit() or len(isbn) != 13:
                return self.send(b'{"detail": "Not a valid ISBN."}', "application/json", 422)
            found = book_lookup(isbn)
            if found:
                return self.send(json.dumps(found).encode(), "application/json")
            return self.send(b'{"detail": "Book not found."}', "application/json", 404)
        if path.startswith("/api/") and REDIRECT_TO and not path.startswith("/api/_mock/"):
            return self.redirect_to(REDIRECT_TO[0] + path)
        if path == "/api/_mock/shipments":
            return self.send(json.dumps(SHIPMENTS).encode(), "application/json")
        if path == "/api/registration-queue":
            body = [queue_entry(e) for e in QUEUE if not e["registered"]]
            return self.send(json.dumps(body).encode(), "application/json")
        if path == "/api/_mock/registrations":
            return self.send(json.dumps(REGISTRATIONS).encode(), "application/json")
        if path == "/api/_mock/portal-registrations":
            return self.send(json.dumps(PORTAL_REGISTRATIONS).encode(), "application/json")
        if path == "/api/_mock/client-errors":
            return self.send(json.dumps(CLIENT_ERRORS).encode(), "application/json")
        if path.startswith("/packages/"):
            code = urllib.parse.unquote(path.rsplit("/", 1)[1])
            return self.send(page("IBP package", f"<h1>{html.escape(code)}</h1>"
                                  "<p>Mock: IBP's packing-station page for this package would open here.</p>"))
        # The old path too, as ibp-backend keeps it for extension 0.5.1.
        legacy = path.startswith("/api/requests/legacy/") and path.endswith("/inmate")
        if legacy or path.startswith("/api/inmates/by-request/"):
            rid = path.split("/")[-2 if legacy else -1]
            found = legacy_request(int(rid)) if rid.isdigit() else None
            if found:
                return self.send(json.dumps(found).encode(), "application/json")
            return self.send(b'{"detail": "No request found"}', "application/json", 404)
        if path.startswith(BASE + "static/"):
            f = HERE / "static" / Path(path).name
            if f.is_file():
                ctype = "text/css" if f.suffix == ".css" else "text/javascript"
                return self.send(f.read_bytes(), ctype + "; charset=utf-8")
        self.send(b"Not found", "text/plain", 404)

    def form(self) -> dict[str, str]:
        length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
        raw = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        if ctype.startswith("multipart/form-data"):
            msg = BytesParser(policy=email_policy).parsebytes(
                f"Content-Type: {ctype}\r\n\r\n".encode() + raw
            )
            return {
                str(p.get_param("name", header="content-disposition")): str(p.get_content()).strip()
                for p in msg.iter_parts()
            }
        return {k: v[0] for k, v in urllib.parse.parse_qs(raw.decode()).items()}

    def json_body(self):
        length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
        try:
            return json.loads(self.rfile.read(length) or b"null")
        except ValueError:
            return None

    def do_PUT(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/api/") and REDIRECT_TO and not path.startswith("/api/_mock/"):
            return self.redirect_to(REDIRECT_TO[0] + path)
        if path.startswith("/api/books/upc/"):
            code = path.rsplit("/", 1)[1]
            body = self.json_body()
            isbn = body.get("isbn") if isinstance(body, dict) else None
            if not upc_code_valid(code) or len(code) == 12 \
                    or not isinstance(isbn, str) or not isbn.isdigit() or len(isbn) != 13:
                return self.send(b'{"detail": "Need a UPC with add-on and an ISBN-13."}', "application/json", 422)
            known = UPC_KNOWN.get(code) or UPC_NO_BOOK.get(code) or UPC_LEARNED.get(code)
            if known and known != isbn:
                return self.send(b'{"detail": "UPC already mapped to another ISBN."}', "application/json", 409)
            if code not in UPC_KNOWN and code not in UPC_NO_BOOK:
                UPC_LEARNED[code] = isbn
                while len(UPC_LEARNED) > MAX_UPC_LEARNED:
                    del UPC_LEARNED[next(iter(UPC_LEARNED))]
            self.send_response(204)
            self.end_headers()
            return
        self.send(b"Not found", "text/plain", 404)

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        parts = path.split("/")
        if path.startswith("/api/") and REDIRECT_TO and not path.startswith("/api/_mock/"):
            return self.redirect_to(REDIRECT_TO[0] + path)
        if path == "/api/_mock/delay":
            REPORT_DELAY[0] = float((self.json_body() or {}).get("seconds") or 0)
            return self.send(b"{}", "application/json")
        if path == "/api/_mock/success-message":
            text = (self.json_body() or {}).get("text")
            SUCCESS_MESSAGE[0] = text[:200] if isinstance(text, str) and text else SUCCESS_MESSAGE_DEFAULT
            return self.send(b"{}", "application/json")
        if path == "/api/_mock/confirmation-id":
            ident = (self.json_body() or {}).get("id")
            CONFIRMATION_ID[0] = ident[:64] if isinstance(ident, str) and ident else CONFIRMATION_ID_DEFAULT
            return self.send(b"{}", "application/json")
        if path == "/api/_mock/fail-reports":
            FAIL_REPORTS[0] = int((self.json_body() or {}).get("count") or 0)
            return self.send(b"{}", "application/json")
        if path == "/api/client-errors":
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_CLIENT_ERROR_BYTES:
                self.send_response(413)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                return
            self.send_response(client_error(self.rfile.read(length)))
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        # /api/requests/{code}/portal-registrations
        if len(parts) == 5 and parts[1:3] == ["api", "requests"] and parts[4] == "portal-registrations":
            status, data = portal_registration(urllib.parse.unquote(parts[3]), self.json_body())
            return self.send(json.dumps(data).encode(), "application/json", status)
        if path == "/api/_mock/drop-submit":
            DROP_SUBMITS[0] += 1
            return self.send(b"{}", "application/json")
        if path == "/api/_mock/redirect":
            body = self.json_body() or {}
            REDIRECT_TO[:] = [body["to"]] if body.get("to") else []
            return self.send(b"{}", "application/json")
        # /api/requests/{code}/items/{item_id}/registrations
        if len(parts) == 7 and parts[1:3] == ["api", "requests"] and parts[4] == "items" \
                and parts[6] == "registrations":
            body = self.json_body()
            revision = body.get("revision") if isinstance(body, dict) else None
            if REPORT_DELAY[0]:
                time.sleep(min(REPORT_DELAY[0], 10))
            status, data = register(urllib.parse.unquote(parts[3]), parts[5], revision)
            return self.send(json.dumps(data).encode(), "application/json", status)
        # Test hooks: replace the queue, or change a book (bumping its revision).
        if path == "/api/_mock/queue":
            body = self.json_body()
            if not isinstance(body, list):
                return self.send(b'{"detail": "expected a list"}', "application/json", 422)
            QUEUE[:] = [{"revision": 0, **e, "registered": False} for e in body[:MAX_QUEUE]]
            REGISTRATIONS.clear()
            return self.send(b"[]", "application/json")
        if path == "/api/_mock/edit":
            body = self.json_body() or {}
            for e in QUEUE:
                if e["code"] == body.get("code") and e["item_id"] == body.get("item_id"):
                    e.update({k: body[k] for k in ("title", "author") if k in body})
                    e["revision"] += 1
            return self.send(b"{}", "application/json")
        if path == BASE + "searchInmate":
            f = self.form()
            inmate = find_inmate(f.get("searchType", ""), f.get("searchValue", ""))
            data = {"inmate": None if inmate is None else {
                "name": {"fullName": inmate["name"]},
                "sid": inmate["sid"],
                "tdcj": inmate["tdcj"],
                "unit": {"name": inmate["unit"]},
            }}
            return self.send(json.dumps(data).encode(), "application/json")
        if path == BASE + "submitShipmentEntry.action":
            f = self.form()
            if DROP_SUBMITS[0]:
                DROP_SUBMITS[0] -= 1
                self.send_response(204)
                self.end_headers()
                return
            inmate = find_inmate("sid", f.get("sid", ""))
            if not inmate or not f.get("title"):
                return self.send(entry("Shipment NOT saved: missing title or inmate."))
            # Which characters the real portal refuses is unknown; the mock
            # refuses angle brackets to show a rejection.
            if any(c in f["title"] + f.get("author", "") for c in "<>"):
                return self.send(entry("Shipment NOT saved: the title or author has characters that aren't allowed."))
            SHIPMENTS.append({
                "id": next(SHIPMENT_IDS),
                "name": inmate["name"],
                "sid": inmate["sid"],
                "title": f["title"],
                "author": f.get("author", ""),
                "vendor": f.get("vendor", ""),
                "dateOrdered": f.get("dateOrdered") or date.today().isoformat(),
            })
            del SHIPMENTS[:-MAX_SHIPMENTS]
            print(f"mock shipment: {SHIPMENTS[-1]}", flush=True)
            return self.redirect(f"{BASE}startShipmentEntry.action?shipment.id={SHIPMENTS[-1]['id']}")
        self.send(b"Not found", "text/plain", 404)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8137)
    ap.add_argument("--host", default="127.0.0.1", help="bind address (0.0.0.0 in Docker)")
    args = ap.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Mock Book Portal: http://localhost:{args.port}{BASE}dashboard.action")
    server.serve_forever()


if __name__ == "__main__":
    main()
