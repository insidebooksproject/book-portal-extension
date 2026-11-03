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

async function googleBooks(isbn) {
  const url = `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Google Books HTTP ${res.status}`);
  const info = (await res.json()).items?.[0]?.volumeInfo;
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
});
