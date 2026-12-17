// Fills the blanks in a contract document from the link's query string.
//
// The HubSpot quote template (Camo CPQ Bold) links here with the quote's
// values, e.g. ?quote_number=123&quote_date=12/17/2026&deposit=1000&progress=0
// &final=8450.5&manufacturer=Bruno. A value that is missing or blank leaves
// the blank line for the customer or the rep to write in. Values only ever
// go in as text, never as HTML.
(function () {
  var params = new URLSearchParams(window.location.search);
  var MONEY_KEYS = { deposit: true, progress: true, final: true };
  var money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

  function valueFor(key) {
    var raw = (params.get(key) || "").trim().slice(0, 120);
    if (!raw) return "";
    if (MONEY_KEYS[key]) {
      var n = Number(raw.replace(/[$,\s]/g, ""));
      return Number.isFinite(n) ? money.format(n) : "";
    }
    return raw;
  }

  document.querySelectorAll(".doc-content [data-fill]").forEach(function (el) {
    var value = valueFor(el.getAttribute("data-fill"));
    if (value) {
      el.textContent = value;
      el.classList.add("fill--filled");
    }
  });
})();
