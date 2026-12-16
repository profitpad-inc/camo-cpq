// The two completion forms, as data. app.js renders the form and the review
// page from this, and pdf.js lays the PDF out like California Mobility's
// "Installation Package" and "Service Package" templates (Private versions,
// received 2026-12-10).
//
// The PDF is laid out by field KEY, not generically, so a field pdf.js prints
// must keep its key. Keys pdf.js reads:
//   both:     customer_name, customer_phone, customer_email, street, city,
//             state, zip, product, manufacturer, serial_numbers, job_date,
//             technician, warranty_term_<component key> (see FORM_WARRANTY)
//   install:  units (in place of product, manufacturer, serial_numbers and
//             stairlift_type), remotes_provided, install_verification,
//             customer_checklist
//   service:  warranty_start, warranty_coverage, reported_issue, cause,
//             work_performed, result, follow_up, unit_status
// A new field with any other key shows on the form, the review page and in
// the submit payload, but not on the PDF until pdf.js places it.
//
// NO PHI: the Kaiser templates ask for a Kaiser MRN / member ID, a referral or
// authorization number and an HCPCS code per patient. Those are deliberately
// not collected here (see HANDOFF.md, "PHI").
//
// Each form:
//   title       shown on the form and review page
//   recordType  "deal" or "ticket", the HubSpot record the form opens from
//   sections    [{ title, fields: [...] }]
//
// Each field:
//   key         unique within the form, used in the submit payload
//   label
//   type        "text" | "textarea" | "date" | "select" | "checklist" | "tel" |
//               "email" | "number" | "photos" | "units" | "payment"
//               "units" is the install form's list of stairlifts, one entry
//               per unit installed: [{ product, manufacturer, serial_numbers,
//               stairlift_type }], with Add / Remove on the form. Its
//               typeOptions are the stairlift_type choices.
//               "payment" is the install form's payment type: { method:
//               card | ach | check | later, check_amount, check_number,
//               link }. Card or ACH makes a HubSpot payment link for the
//               deal's Amount Outstanding (n8n camo-forms/payment-link), see
//               PAYMENT_METHODS in app.js. Not on the PDF.
//   options     for "select" and "checklist": strings, or for a checklist
//               { label, detail, pdfLabel } where detail is the small print
//               under the item and pdfLabel replaces the label on the PDF.
//               Text may use {atServicePhone} (" at <phone>", or nothing while
//               FORM_COMPANY.servicePhone is blank), {warrantyPage}, {signoffPage}.
//   required    true to block review until it's filled in (a checklist is
//               "filled in" once every item is ticked, photos once there's one)
//   prefill     where the starting value comes from, any of:
//                 "record.<property>"    the deal's or ticket's HubSpot property
//                 "contact.<property>"   the first associated contact
//                 "company.<property>"   the first associated company
//                 "$today"               today's date (yyyy-mm-dd)
//                 "$user"                the signed-in person's name
//                 "$product"             the deal's stairlift_model, readable
//                                        ("Bruno_Elite_CRE_2110_E" ->
//                                        "Bruno Elite CRE 2110 E")
//                 "$manufacturer"        from keywords in that product name,
//                                        see FORM_MANUFACTURER_KEYWORDS;
//                                        otherwise its first word ("Bruno")
//                 "$stairliftType"       Straight or Curved, from keywords in
//                                        that product name, see
//                                        FORM_STAIRLIFT_TYPE_KEYWORDS; blank
//                                        when none match
//                 "$units"               for a "units" field: one entry per
//                                        stairlift line item on the deal
//                                        (quantity 2 = two entries, matched
//                                        by FORM_REMOTES.stairliftSku), named
//                                        after the line item; the deal's
//                                        stairlift_model dropdown is ignored
//                                        then. With no stairlift line items,
//                                        one entry from stairlift_model.
//                                        Manufacturer and type come from each
//                                        name like "$manufacturer" and
//                                        "$stairliftType"; the deal's
//                                        serial_numbers go one per entry when
//                                        the counts match, else all on the first.
//                 "$remotes"             from the deal's line items:
//                                        FORM_REMOTES_INCLUDED per stairlift
//                                        plus every add-on remote, see
//                                        FORM_REMOTES below; just the
//                                        included count when it has none
//                 "$warrantyTerm:<key>"  the term for that component from
//                                        FORM_WARRANTY.termsByManufacturer
//               or an array of those, joined with a space (blank parts skipped).
//               The value stays editable either way.
//   half        true to sit side by side with the next half field on wide screens
//   placeholder optional input placeholder
//   max         for "photos": how many can be picked (the PDF has room for
//               4). Photos are picked from the deal's CompanyCam project
//               (eval_photos_link), never uploaded in the form

// Company details printed on every PDF.
window.FORM_COMPANY = {
  legalName: "California Mobility Inc.",
  website: "www.camobility.com",
  footerNote: "Retain for warranty and service records.",
  // UNCONFIRMED: the templates leave this as "[phone number]". Until it's set
  // the PDF leaves the Service Phone box empty and words the future-service
  // line without a number.
  servicePhone: "",
  acknowledgment: {
    install:
      "I have inspected the work completed by California Mobility Inc. and I am satisfied with the installation. The stairlift listed below was delivered and installed at the address shown, and the technician explained its operation, maintenance and safety features. I have been given the contact information for questions, repairs and warranty issues, and I received the operator's manual for the stairlift.",
    service:
      "I confirm that California Mobility Inc. performed the service summarized above on the stairlift listed below, at the address and on the date shown, and that the stairlift was left in the condition indicated.",
  },
};

// Product name keywords for the "$stairliftType" prefill, checked in order,
// first match wins. Case and spacing don't matter ("Flow_X", "FlowX" and
// "flow x" all match "flowx"). Short codes like SRE/CRE must be a whole word
// of the product name, so "SRE" doesn't match inside a longer word. Each type
// must be one of the stairlift_type field's options.
window.FORM_STAIRLIFT_TYPE_KEYWORDS = [
  { keyword: "SRE", type: "Straight" },
  { keyword: "CRE", type: "Curved" },
  { keyword: "FlowX", type: "Curved" },
  { keyword: "HomeGlide", type: "Straight" },
];

// Product name keywords for the "$manufacturer" prefill, matched the same way
// as FORM_STAIRLIFT_TYPE_KEYWORDS. When none match, the manufacturer is the
// product name's first word ("Bruno Elite" -> "Bruno").
// For stairlift line items, the SKU's prefix wins over the name, since line
// item names often leave the maker out ("SRE 2010E - Elite - Straight Rail").
window.FORM_MANUFACTURER_SKU_PREFIXES = [
  { prefix: "bruno--", manufacturer: "Bruno" },
  { prefix: "access--", manufacturer: "Access BDD" },
];

window.FORM_MANUFACTURER_KEYWORDS = [
  { keyword: "FlowX", manufacturer: "Access BDD" },
  { keyword: "HomeGlide", manufacturer: "Access BDD" },
];

// Remotes that come with every stairlift, before any add-on remotes on the
// deal (confirmed with Dominic for both Bruno and Access BDD, 2026-12-16).
window.FORM_REMOTES_INCLUDED = 2;

// How the "$remotes" prefill reads the deal's line items (each { sku, name,
// quantity }; identical CPQ lines arrive merged, so quantity can be 2+).
// Example: "SRE 5000 ... Stairlift" x2 and "2 Keyed Remote Controls" x2 is
// 2 x 2 included + 2 x 2 add-on = 8.
window.FORM_REMOTES = {
  // A line is a stairlift when its SKU matches one of these. Bruno stairlift
  // SKUs are the only ones whose last part starts with indoor-/outdoor-
  // ("bruno--sre-5000--indoor-straight", "bruno--cre-2110--indoor-turn-90");
  // Access ones are checked by model. Add a pattern for a new product line.
  stairliftSku: [
    /^bruno--[^-]+(-[^-]+)*--(indoor|outdoor)-/i,
    /^access--flowx--\d+$/i,
    /^access--homeglide--/i,
  ],
  // A line is an add-on remote when its name matches `remote` and not
  // `notRemote` (so "Remote Wall Mounting Kit" doesn't count). Each one holds
  // the number its name starts with ("2 Keyed Remote Controls" = 2), else 1.
  remote: /remote control/i,
  notRemote: /mounting|repeater/i,
};

// The warranty page. Terms are years ("1", "5") or "Lifetime".
window.FORM_WARRANTY = {
  components: [
    { key: "motor", label: "Motor and gearbox", coveredBy: "Manufacturer" },
    { key: "rail", label: "Rail", coveredBy: "Manufacturer" },
    { key: "electronics", label: "Electronics and controls", coveredBy: "Manufacturer" },
    { key: "batteries", label: "Batteries", coveredBy: "Manufacturer" },
    { key: "rollers", label: "Rollers and wear parts", coveredBy: "Manufacturer" },
    { key: "labor", label: "Labor on covered repairs", coveredBy: "California Mobility" },
    { key: "service_calls", label: "Service calls / trip charges", coveredBy: "California Mobility" },
  ],
  // UNCONFIRMED: default terms per manufacturer, keyed by the manufacturer
  // name as it's prefilled ("Bruno"), e.g. { Bruno: { motor: "Lifetime" } }.
  // Empty until California Mobility confirms them; the tech types the terms.
  termsByManufacturer: {},
  exclusions: [
    "Damage caused by user error or misuse (voids the warranty)",
    "Service trips, batteries and parts after the warranty period expires",
  ],
  manufacturerNote: "Manufacturer coverage is subject to the manufacturer's verification, product registration and warranty terms.",
};

function warrantyFields() {
  return window.FORM_WARRANTY.components.map((c) => ({
    key: `warranty_term_${c.key}`,
    label: `${c.label} (${c.coveredBy})`,
    type: "text",
    half: true,
    placeholder: "Years, or Lifetime",
    prefill: `$warrantyTerm:${c.key}`,
  }));
}

function customerFields(addressLabel) {
  return [
    { key: "customer_name", label: "Customer name", type: "text", required: true, prefill: ["contact.firstname", "contact.lastname"], half: true },
    { key: "customer_phone", label: "Customer phone", type: "tel", prefill: "contact.phone", half: true },
    { key: "customer_email", label: "Customer email", type: "email", prefill: "contact.email" },
    { key: "street", label: addressLabel, type: "text", required: true, prefill: "contact.address" },
    { key: "city", label: "City", type: "text", required: true, prefill: "contact.city", half: true },
    { key: "state", label: "State", type: "text", prefill: "contact.state", half: true },
    { key: "zip", label: "ZIP", type: "text", required: true, prefill: "contact.zip", half: true },
  ];
}

window.FORM_DEFS = {
  install: {
    title: "Install Completed",
    recordType: "deal",
    sections: [
      { title: "Customer & installation", fields: customerFields("Installation address") },
      {
        title: "Stairlift",
        fields: [
          // One entry per stairlift installed, see the "units" type above.
          { key: "units", label: "Stairlifts", type: "units", required: true, prefill: "$units", typeOptions: ["Straight", "Curved", "Outdoor"] },
          { key: "remotes_provided", label: "Remotes provided", type: "number", prefill: "$remotes", half: true },
          { key: "job_date", label: "Date of installation", type: "date", required: true, prefill: "$today", half: true },
          { key: "technician", label: "Technician", type: "text", required: true, prefill: "$user", half: true },
        ],
      },
      {
        title: "Warranty",
        fields: [
          ...warrantyFields(),
        ],
      },
      {
        // One section on the form. The PDF still splits it like the template:
        // the on-site checks go on the report page, the customer review on
        // the sign-off page.
        title: "Verification & customer review",
        fields: [
          {
            key: "install_verification",
            label: "Checked on site",
            type: "checklist",
            required: true,
            options: [
              { label: "Stairlift run full length of rail, up and down, with no faults" },
              { label: "Seat swivel, seatbelt and footrest / carriage safety sensors tested" },
              { label: "Stairlift charging at its charge point(s)" },
            ],
            // PDF only: the template's 4th item, ticked when every
            // customer_checklist item is ticked, so the tech never ticks it twice.
            pdfSummary: {
              label: "Customer trained on operation, charging and safety (see page {signoffPage})",
              tickedWhenAll: "customer_checklist",
            },
          },
          {
            key: "customer_checklist",
            label: "Reviewed with the customer",
            type: "checklist",
            required: true,
            options: [
              { label: "Stairlift operation", detail: "Riding up and down, swiveling the seat at the top, seatbelt use, and the remote controls." },
              { label: "Maintenance & cleaning", detail: "Monthly rail cleaning. I am responsible for cleaning the rail and carriage." },
              { label: "Power outage protocol", detail: "How to turn the unit off during an outage. Batteries will not charge without power, and an extended power-off may require battery replacement." },
              { label: "Charging position", detail: "Where the stairlift must be parked to charge." },
              { label: "Safety features", detail: "Safety sensors on the footrest and motor (HomeGlide only), seat swivel safety feature and seatbelt were demonstrated and confirmed working." },
              { label: "Warranty coverage", detail: "Reviewed the warranty coverage on page {warrantyPage}: what the manufacturer covers, what California Mobility covers, and what is not covered." },
              { label: "Fees after warranty", detail: "There may be fees for service trips, batteries or other parts once the warranty period has expired." },
              { label: "Future service", detail: "For any future service needs, contact California Mobility{atServicePhone}." },
            ],
          },
        ],
      },
      {
        title: "Photos",
        fields: [
          { key: "photos", label: "Installed stairlift, landings, power supply, serial label", type: "photos", max: 4 },
        ],
      },
      {
        title: "Payment",
        // Shown after the Notes panel instead of with the other sections.
        afterNotes: true,
        fields: [
          // See the "payment" type above. Not on the PDF.
          { key: "payment", label: "Payment type", type: "payment", required: true },
        ],
      },
    ],
  },

  service: {
    title: "Service Completed",
    recordType: "ticket",
    sections: [
      { title: "Customer & service", fields: customerFields("Service address") },
      {
        title: "Stairlift",
        fields: [
          { key: "product", label: "Product", type: "text", required: true },
          { key: "manufacturer", label: "Manufacturer", type: "text", required: true, half: true },
          { key: "serial_numbers", label: "Serial numbers", type: "text", required: true, half: true },
          { key: "warranty_start", label: "Original installation date", type: "date", half: true },
          { key: "warranty_coverage", label: "Warranty coverage", type: "select", required: true, options: ["Under Warranty", "Partial Warranty", "Out of Warranty"], half: true },
          { key: "job_date", label: "Date of service", type: "date", required: true, prefill: "$today", half: true },
          { key: "technician", label: "Technician", type: "text", required: true, prefill: "$user", half: true },
        ],
      },
      {
        title: "Work performed / service issue",
        fields: [
          { key: "reported_issue", label: "Reported issue", type: "textarea", required: true, prefill: "record.content" },
          { key: "cause", label: "Cause", type: "textarea" },
          { key: "work_performed", label: "Work performed", type: "textarea", required: true },
          { key: "result", label: "Result", type: "textarea", required: true },
          { key: "follow_up", label: "Follow-up", type: "textarea" },
          {
            key: "unit_status",
            label: "Unit status at completion",
            type: "checklist",
            options: [
              { label: "Stairlift fully operational" },
              { label: "Follow-up visit required" },
              { label: "Customer action required (see Follow-up)" },
            ],
          },
        ],
      },
      {
        title: "Warranty",
        fields: [
          ...warrantyFields(),
        ],
      },
    ],
  },
};
