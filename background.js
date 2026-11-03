// Looks up title/author for an ISBN. Runs in the service worker because
// content scripts can't make cross-origin requests.

async function openLibrary(isbn) {
  const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open Library HTTP ${res.status}`);
  const book = (await res.json())[`ISBN:${isbn}`];
  if (!book) return null;
  const title = [book.title, book.subtitle].filter(Boolean).join(": ");
  const author = (book.authors || []).map((a) => a.name).join(", ");
  return { title, author, source: "Open Library" };
}

// The Google Books key is never bundled. It comes from browser policy
// (managed storage, set on IBP machines) or from the options page.
async function getGoogleBooksKey() {
  try {
    const { googleBooksKey } = await chrome.storage.managed.get("googleBooksKey");
    if (googleBooksKey) return { key: googleBooksKey, source: "policy" };
  } catch (_) {
    // no policy, or managed storage unsupported
  }
  const { googleBooksKey } = await chrome.storage.local.get("googleBooksKey");
  return googleBooksKey ? { key: googleBooksKey, source: "options" } : { key: "", source: "" };
}

async function googleBooks(isbn) {
  const { key: googleBooksKey } = await getGoogleBooksKey();
  let url = `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`;
  if (googleBooksKey) url += `&key=${encodeURIComponent(googleBooksKey)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Google Books HTTP ${res.status}: ${data.error?.message || res.statusText}`);
  }
  const info = data.items?.[0]?.volumeInfo;
  if (!info) return null;
  const title = [info.title, info.subtitle].filter(Boolean).join(": ");
  const author = (info.authors || []).join(", ");
  return { title, author, source: "Google Books" };
}

async function lookupIsbn(isbn) {
  const errors = [];
  for (const provider of [openLibrary, googleBooks]) {
    try {
      const book = await provider(isbn);
      if (book && book.title) return { ok: true, book };
    } catch (e) {
      errors.push(String(e.message || e));
    }
  }
  return { ok: false, error: errors.length ? errors.join("; ") : "not found" };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "lookupIsbn") {
    lookupIsbn(msg.isbn).then(sendResponse);
    return true; // async response
  }
  if (msg?.type === "keyStatus") {
    getGoogleBooksKey().then(({ key, source }) => sendResponse({ configured: !!key, source }));
    return true;
  }
  if (msg?.type === "testGoogleBooks") {
    googleBooks(msg.isbn)
      .then((book) => sendResponse(book ? { ok: true, book } : { ok: false, error: "no match" }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
});
