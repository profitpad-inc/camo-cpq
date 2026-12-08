// The two completion forms, as data. app.js renders the form, the review
// page and the PDF from this, so changing a form means editing only this file.
//
// PLACEHOLDER FIELDS: these are a reasonable first guess, to be replaced by
// the fields on California Mobility's current install and service
// completion forms once those arrive (see HANDOFF.md).
//
// Each form:
//   title       shown on the form, review page and PDF
//   recordType  "deal" or "ticket", the HubSpot record the form opens from
//   sections    [{ title, fields: [...] }]
//
// Each field:
//   key         unique within the form, used in the submit payload
//   label
//   type        "text" | "textarea" | "date" | "select" | "checklist" | "tel" | "email"
//   options     for "select" and "checklist": list of strings
//   required    true to block review until it's filled in (a checklist is
//               "filled in" once every item is ticked)
//   prefill     where the starting value comes from, any of:
//                 "record.<property>"    the deal's or ticket's HubSpot property
//                 "contact.<property>"   the first associated contact
//                 "company.<property>"   the first associated company
//                 "$today"               today's date (yyyy-mm-dd)
//                 "$user"                the signed-in person's name
//               or an array of those, joined with a space (blank parts skipped).
//               The value stays editable either way.
//   half        true to sit side by side with the next half field on wide screens

window.FORM_DEFS = {
  install: {
    title: "Install Completed",
    recordType: "deal",
    sections: [
      {
        title: "Customer",
        fields: [
          { key: "customer_name", label: "Customer name", type: "text", required: true, prefill: ["contact.firstname", "contact.lastname"], half: true },
          { key: "customer_phone", label: "Phone", type: "tel", prefill: "contact.phone", half: true },
          { key: "customer_email", label: "Email", type: "email", prefill: "contact.email" },
          { key: "install_street", label: "Install address", type: "text", required: true, prefill: "contact.address" },
          { key: "install_city", label: "City", type: "text", required: true, prefill: "contact.city", half: true },
          { key: "install_zip", label: "ZIP", type: "text", required: true, prefill: "contact.zip", half: true },
        ],
      },
      {
        title: "Install",
        fields: [
          { key: "deal_name", label: "Deal", type: "text", prefill: "record.dealname" },
          { key: "stairlift_model", label: "Stairlift model", type: "text", required: true, prefill: "record.stairlift_model" },
          { key: "install_date", label: "Install date", type: "date", required: true, prefill: "$today", half: true },
          { key: "installer", label: "Installer", type: "text", required: true, prefill: "$user", half: true },
          { key: "serial_number", label: "Serial number", type: "text", required: true, half: true },
          { key: "rail_length", label: "Rail length", type: "text", half: true },
        ],
      },
      {
        title: "Checks",
        fields: [
          {
            key: "install_checklist",
            label: "Completed on site",
            type: "checklist",
            required: true,
            options: [
              "Rail secured to the stairs",
              "Charger tested",
              "Safety edges tested",
              "Remote controls paired",
              "Customer trained on use",
              "Work area cleaned",
            ],
          },
          { key: "customer_comments", label: "Customer comments", type: "textarea" },
        ],
      },
    ],
  },

  service: {
    title: "Service Completed",
    recordType: "ticket",
    sections: [
      {
        title: "Customer",
        fields: [
          { key: "customer_name", label: "Customer name", type: "text", required: true, prefill: ["contact.firstname", "contact.lastname"], half: true },
          { key: "customer_phone", label: "Phone", type: "tel", prefill: "contact.phone", half: true },
          { key: "customer_email", label: "Email", type: "email", prefill: "contact.email" },
          { key: "service_street", label: "Service address", type: "text", required: true, prefill: "contact.address" },
          { key: "service_city", label: "City", type: "text", required: true, prefill: "contact.city", half: true },
          { key: "service_zip", label: "ZIP", type: "text", required: true, prefill: "contact.zip", half: true },
        ],
      },
      {
        title: "Service call",
        fields: [
          { key: "ticket_subject", label: "Ticket", type: "text", prefill: "record.subject" },
          { key: "ticket_number", label: "Ticket number", type: "text", prefill: "record.hs_object_id", half: true },
          { key: "service_date", label: "Service date", type: "date", required: true, prefill: "$today", half: true },
          { key: "technician", label: "Technician", type: "text", required: true, prefill: "$user" },
          { key: "issue_reported", label: "Issue reported", type: "textarea", prefill: "record.content" },
          { key: "work_performed", label: "Work performed", type: "textarea", required: true },
          { key: "parts_used", label: "Parts used", type: "textarea" },
          { key: "outcome", label: "Outcome", type: "select", required: true, options: ["Resolved", "Follow-up needed", "Parts on order"] },
        ],
      },
      {
        title: "Checks",
        fields: [
          {
            key: "service_checklist",
            label: "Completed on site",
            type: "checklist",
            required: true,
            options: ["Safety test passed", "Customer shown the fix"],
          },
          { key: "customer_comments", label: "Customer comments", type: "textarea" },
        ],
      },
    ],
  },
};
