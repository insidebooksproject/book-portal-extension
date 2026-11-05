// Mock of the portal's shipment-entry behavior: Search Inmate POSTs to
// searchInmate and shows a confirm dialog; Submit copies the fields into the
// hidden form and posts it. Same element IDs as the real page.
//
// Like the real page, the buttons get their handlers from script (no onclick
// attributes), and Search Inmate stays disabled until every required field is
// valid. The real page checks on a ~300 ms timer, so a field set by script
// doesn't enable the button right away; the mock keeps that delay.

const gebid = (id) => document.getElementById(id);

// The real page's rules (fetched from fetchScreenValidationValidation).
function fieldsValid() {
  const len = (id, min, max) => {
    const v = gebid(id)?.value.trim() ?? "";
    return v.length >= min && v.length <= max;
  };
  const eight = (id) => /^\d{8}$/.test(gebid(id)?.value ?? "");
  const vendor = gebid("bookVendor").value === "--OTHER--" ? len("otherVendorInput", 3, 99) : len("bookVendor", 3, 99);
  return len("bookTitle", 3, 100) && len("bookAuthor", 3, 100) && vendor &&
    gebid("dateOrdered").value !== "" && (eight("sid") || eight("tdcj"));
}

window.addEventListener("load", () => {
  gebid("button_search_inmate")?.addEventListener("click", (e) => searchInmate(e.currentTarget, e));
  gebid("cancel_inmate_detail")?.addEventListener("click", (e) => closeInmateDetail(e.currentTarget, e));
  gebid("button_submit_shipment_to_inmate")?.addEventListener("click", (e) => submitShipmentEntry(e.currentTarget, e));
  const search = gebid("button_search_inmate");
  if (search) setInterval(() => { search.disabled = !fieldsValid(); }, 300);

  gebid("button_close_no_inmate_match")?.addEventListener("click", (e) => {
    e.preventDefault();
    gebid("dialog_no_inmate_found").close();
  });

  // Like the real page: no typing in the date field, only the picker.
  const dateOrdered = gebid("dateOrdered");
  if (dateOrdered) {
    dateOrdered.addEventListener("keydown", (e) => {
      if (e.key !== "Tab") e.preventDefault();
    });
    dateOrdered.addEventListener("click", function () {
      try { this.showPicker(); } catch (_) {}
    });
  }

  const vendor = gebid("bookVendor");
  const other = gebid("otherVendorInput");
  vendor?.addEventListener("change", function () {
    if (this.value === "--OTHER--") {
      other.style.display = "block";
      other.focus();
    }
  });
  other?.addEventListener("blur", function () {
    if (this.value.trim() === "") {
      this.style.display = "none";
      vendor.value = "";
    }
  });
});

async function searchInmate(btn, event) {
  event.preventDefault();
  const msg = gebid("div_shipment_confirmation_message");
  if (msg) msg.style.display = "none";

  const sid = gebid("sid").value.trim();
  const tdcj = gebid("tdcj").value.trim();
  if (!sid && !tdcj) return;

  const body = new FormData();
  body.set("searchType", sid ? "sid" : "tdcj");
  body.set("searchValue", sid || tdcj);
  const data = await fetch("searchInmate", { method: "POST", body }).then((r) => r.json());

  if (data.inmate) {
    gebid("inmateName").textContent = data.inmate.name.fullName;
    gebid("inmateSID").textContent = data.inmate.sid;
    gebid("inmateTDCJ").textContent = data.inmate.tdcj;
    gebid("inmateUnit").textContent = data.inmate.unit.name;
    gebid("dialog_inmate_detail").showModal();
    gebid("dialog_inmate_detail").focus(); // like the real page: focus lands on the dialog, not a button
  } else {
    gebid("dialog_no_inmate_found").showModal();
  }
}

function closeInmateDetail(btn, event) {
  event.preventDefault();
  gebid("dialog_inmate_detail").close();
}

function submitShipmentEntry(btn, event) {
  event.preventDefault();
  let vendor = gebid("bookVendor").value;
  if (vendor === "--OTHER--") vendor = gebid("otherVendorInput").value;
  gebid("hidden_title").value = gebid("bookTitle").value;
  gebid("hidden_author").value = gebid("bookAuthor").value;
  gebid("hidden_vendor").value = vendor;
  gebid("hidden_sid").value = gebid("inmateSID").textContent;
  gebid("hidden_dateOrdered").value = gebid("dateOrdered").value;
  gebid("form_submit_shipment_entry").submit();
}
