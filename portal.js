// The Book Portal's Add New Shipment form, shared by scan mode (content.js)
// and batch mode (batch.js). Loaded first as a classic content script; the
// later scripts see `IBPPortal` as a global. Null on pages without the form.

// eslint-disable-next-line no-unused-vars
const IBPPortal = (() => {
  const VENDOR = "Inside Book Project";
  const MAXLEN = 100; // portal's title/author maxlength

  const $ = (id) => document.getElementById(id);
  const el = {
    title: $("bookTitle"),
    author: $("bookAuthor"),
    vendor: $("bookVendor"),
    date: $("dateOrdered"),
    sid: $("sid"),
    tdcj: $("tdcj"),
    search: $("button_search_inmate"),
    detail: $("dialog_inmate_detail"),
    notFound: $("dialog_no_inmate_found"),
    submit: $("button_submit_shipment_to_inmate"),
    cancel: $("cancel_inmate_detail"),
    dialogTdcj: $("inmateTDCJ"),
    dialogSid: $("inmateSID"),
    dialogName: $("inmateName"),
    confirmation: $("div_shipment_confirmation_message"),
  };
  if (!el.title || !el.author || !el.vendor || !el.tdcj || !el.search) return null;
  // What the page loaded with, before scan mode clears the book after a
  // save: the portal keeps the submitted title and author on its success page.
  const loadedWith = { title: el.title.value, author: el.author.value };

  // Set a value so the page's own listeners see it.
  function setValue(node, value) {
    if (!node) return;
    node.value = value;
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Vendor is always IBP and Date Ordered always today, so both are set and
  // their rows hidden (the portal still reads the fields). False if the
  // portal's vendor list has no IBP: Vendor then stays visible so it can
  // still be picked by hand.
  function setDefaults() {
    const opt = [...el.vendor.options].find((o) => o.text.trim() === VENDOR);
    if (opt) {
      if (el.vendor.value !== opt.value) setValue(el.vendor, opt.value);
      hideField(el.vendor);
    }
    // The page blocks typing in the date field; setting .value works.
    if (el.date) {
      const today = todayIso();
      if (el.date.value !== today) el.date.value = today;
      hideField(el.date);
    }
    return Boolean(opt);
  }
  function hideField(node) {
    const row = node.closest(".form-row");
    // Without the portal's label/input rows, hide the field and its label.
    const parts = row ? [row] : [node, ...(node.labels ?? [])];
    for (const part of parts) part.classList.add("ibp-hidden");
  }

  // The portal keeps Search Inmate disabled until its own validation, which
  // runs on a ~300 ms timer, passes (title and author 3-100 characters, a
  // vendor, a date, an 8-digit SID or TDCJ #). Clicking it before then does
  // nothing, so wait for it to enable. `stillWanted()` is polled so a newer
  // scan or a cleared form can cancel the wait. Resolves to "clicked",
  // "cancelled" or "disabled".
  const ENABLE_TIMEOUT_MS = 3000;
  async function pressSearch(stillWanted = () => true) {
    setDefaults();
    const start = performance.now();
    while (el.search.disabled && performance.now() - start < ENABLE_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 50));
      if (!stillWanted()) return "cancelled";
    }
    if (!stillWanted()) return "cancelled";
    if (el.search.disabled) return "disabled";
    el.search.click();
    return "clicked";
  }

  const DISABLED_HELP = "The portal hasn't enabled “Search Inmate”. Check the fields: title and author need " +
    "at least 3 characters, and the TDCJ # 8 digits.";

  return { el, VENDOR, MAXLEN, setValue, setDefaults, pressSearch, DISABLED_HELP, loadedWith };
})();
