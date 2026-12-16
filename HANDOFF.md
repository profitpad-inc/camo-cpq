# Camo CPQ, Handoff Notes

Ignore the .archive folder altogether.

## What this is

Camo CPQ is a small configure-price-quote tool. A user picks one or more products (stairlifts, all the same brand), each with its own compatible add-ons, sees a live price/tax/discount/margin summary, and can push the resulting quote to HubSpot. It is a static, no-build, vanilla JavaScript single-page app, there is no backend server or database.

The same site also hosts the **install and service completion forms** at `/forms` (added 2026-12-08, see "Completion forms (/forms)" near the end). The two apps share the Google sign-in code in `docs/globals/google-auth.js`.

## How the app works, end to end

1. On load, the app shows a "Sign in with Google" button and fetches nothing until the visitor signs in.
2. On a successful Google sign-in, it calls the same n8n webhook once per sheet (`https://n8n.californiamobility.com/webhook/camo-cpq/pricing?sheet=products|options|packages|taxes|pricebooks`), sending the Google ID token as `Authorization: Bearer <idToken>` on each request. A 401 or 403 on `products`/`options`/`packages` means the signed-in Google account isn't allowlisted, shown inline, no data loads. Any other non-2xx or network/CORS failure on those three shows a generic "Could not reach the pricing service" message. `taxes` and `pricebooks` are best-effort instead of fatal, see their own sections below. On success, the responses are merged into the product/add-on/package catalog, see the JSON contract below.
3. **Deal/product selection step** (new, between sign-in and the main CPQ layout, `state.step === "deal-select"`): the user either searches for an existing HubSpot deal or skips straight to a price lookup. See "The deal/product selection step" below.
4. The user opens a product category, selects one product. Add-ons scoped to that product appear, grouped by category, with incompatible add-ons disabled once a conflicting add-on is selected. Product cards and the Quote Summary show the manufacturer-facing description; add-on cards show no description at all (by request). The customer-facing description is still fetched and kept on each product/add-on as `customerDescription`, unused for display, reserved for the HubSpot push described below.
5. The summary panel computes subtotal, tax (the city/zip-based tax rate, see below, applied to the product's cost, plus that same rate applied to each add-on's price, not its cost), discount ($ or %), and total in real time. A "Show Pricebook" toggle (renamed from "Show Margin" 2026-10-27 by request; internally still `state.marginHeld` / `toggle-margin`) reveals a header line reading "Pricebook: <name> | Tax Rate: <location> → <rate>" plus the Pricebook dropdown in Quote Details. The "Margin: X%" readout that used to lead that header line is still in the code but hidden behind `SHOW_MARGIN_PCT = false` in `app.js`; flip it to `true` to restore it. The margin no longer turns orange at any threshold. Instead, products and options each carry a `max_discount` column (dollars; options are per unit, multiplied by quantity). A small monospace code built from the sum of those for the current selection always shows under the totals box (`maxDiscountCodeHtml()` in `app.js`), rounded to whole dollars: with no discount applied it's `MD<max>` (e.g. `MD450`, orange); once a discount is applied it switches to `RD<max minus discount>`, the discount the rep has remaining (e.g. `RD150`, orange), and when that goes negative it turns red (`RD-50`, the `totals__code--over` class, using `--color-red-600` added to `globals/global.css`). While it's red, "Push to HubSpot" is disabled (grayed out, tooltip "Discount is over the allowed maximum"), added 2026-10-27 by request; see `overMaxDiscount` in `summarySectionHtml()`. When the over-max discount is the reason "Push to HubSpot" is blocked, the button is `aria-disabled` rather than `disabled` so a click still lands, and clicking it flashes the red `RD` code (`flashMaxDiscountCode()`) to show why. Changed 2026-10-12 by request; it used to appear only as `MD<max>` once the discount exceeded the max. It's meant to look like a stray code to a customer but tell the rep how much discount room they have. A blank `max_discount` cell counts as `0`, so an item with no max discount shows `MD0`, and any discount on it shows a red negative `RD`. The cell is read by `readMaxDiscount()`, which accepts currency-formatted values (`$1,200.00`) and header variants (`Max Discount`), since a plain `Number()` silently turned those into `0` and dropped the item out of the sum. This was a real bug, not a hypothetical: the options sheet sends `max_discount` currency-formatted, so before `readMaxDiscount()` every option's max discount counted as `0` and the `MD` code only reflected the product's (fixed and confirmed working 2026-10-06). The pricing cache key was bumped to `cpq-pricing-cache-v4` so cached rows without `max_discount` aren't served.
   Payment schedule (added and deployed 2026-12-04): under Total, inside the totals table, three light grey rows Deposit / Payment 2 / Payment 3 (`paymentScheduleRowsHtml()` in `app.js`, `.totals-table__schedule` in `styles.css`). Same rule as the HubSpot quote template `camo-quote-bold.html`: deposit = min($1,000, 10% of total rounded to nearest $50); Payment 2 = half the rest, "Waived" if the rest is under $10,000 (raised from $2,000 on 2026-12-10); Payment 3 = the remainder. No lines between the three rows (only the line under Total), deployed 2026-12-04. Display only, computed from the after-discount, after-tax total. Keep it in step with the template.
6. "Push to HubSpot" POSTs the quote to a separate n8n webhook (`https://n8n.californiamobility.com/webhook/camo-cpq/update-hs`), which updates the selected deal and its line items, voids any previous quotes on that deal, and creates a new quote, returning `quote_link` and `deal_link` URLs, which then render as buttons. This call is unauthenticated, it does not require the Google sign-in. The `create hs quote` sub-workflow (`KF2mQVNpIEUGgWyw`, camo instance) also writes the new quote's public URL to the deal's `latest_quote_link` property (`set_latest_quote_link` node, added 2026-12-09, between `create_quote` and `response`; errors continue so a failed write never blocks the quote). An info icon next to "Push to HubSpot" (`pushHubspotInfoHtml` in `app.js`) surfaces this update/void/create-new behavior to the user before they click it.

   The POST body (`handlePushToHubspot()` in `app.js`). **Changed 2026-10-27 for multiple stairlifts per quote:** the old top-level `product` object and `options` array are gone, replaced by `products[]`, one entry per stairlift in the order shown in the Quote Summary, each carrying its own `options[]`. This is a breaking change to the `update-hs` contract, the n8n workflow has to be updated to loop over `products[]` (and each one's `options[]`) when it builds line items; until it is, pushes won't land correctly. Everything below that talks about `product` and `options[]` now applies per `products[]` entry; the top-level `subtotal`/`cost`/`margin`/`discount_*`/`max_discount`/`tax_amount`/`total` are sums across every stairlift, and the discount is still one quote-level discount.
   **Identical lines merge in HubSpot only (2026-12-10, by request):** the CPQ keeps identical stairlifts and options as separate entries (in the UI and in `products[]`), but the `formatting` code node of the camo n8n workflow `update hs deal` (`2EBH3DXVC82Jw2MZ`) merges them into one deal line item, which the quote then uses. Products match on sku, name, description and price; options on sku, name, price and description including the `Config:` prefix, so different configurations stay separate. Quantities, `hs_cost_of_goods_sold` and `custom_tax` are summed, and a merged line keeps the position of its first copy, so an option shared by two different stairlifts appears under the first one. The deal's `product_add_ons` text is unchanged and still lists options per stairlift.
   ```json
   {
     "hs_deal_id": "330227396341",
     "deal_name": "Some Deal Name",
     "deal_product": "Bruno_Elite_CRE_2110_E",
     "rep_first_name": "Chris",
     "rep_last_name": "Becher",
     "rep_email": "chris.becher@profitpad.com",
     "products": [
       {
         "name": "...", "description": "...", "sku": "...", "hs_product": "...",
         "price": 0, "cost": 0, "tax_amount": 0, "max_discount": 0,
         "options": [
           { "name": "...", "description": "...", "sku": "...", "quantity": 1, "configuration": "...", "price": 0, "cost": 0, "tax_amount": 0, "max_discount": 0 }
         ]
       }
     ],
     "subtotal": 0,
     "cost": 0,
     "margin": 0,
     "discount_amount": 0,
     "discount_percentage": 0,
     "max_discount": 0,
     "pricebook": "price_base",
     "tax_amount": 0,
     "tax_percentage": 5,
     "tax_location": "12345",
     "currency": "USD",
     "total": 0,
     "comment": "",
     "quote_expiration_date": "2026-08-15",
     "ship_to": {
       "hs_contact_id": "508812292839",
       "first_name": "Chris",
       "last_name": "Becher",
       "street": "850 El Chorro Way",
       "city": "Sacramento",
       "state": "CA",
       "zip": "95864"
     }
   }
   ```
   `hs_deal_id`/`deal_name`/`deal_product` come from `state.selectedDeal` (from the deal-select step below) and are `null` when the user skipped straight to a price lookup; when present, the n8n workflow uses `hs_deal_id` to update that existing deal and its line items on the HubSpot side, void any previous quotes on it, and create a new quote. Each of `product` and every entry in `options` carries its own `tax_amount`, computed with the same formula described in step 5 (the product's `tax_amount` is its cost × the city/zip-based tax rate; each option's `tax_amount` is its price × that same rate, not its cost) and rounded to the nearest cent; the top-level `tax_amount` is their sum, also rounded to the nearest cent. `cost` and `margin` are the same combined-cost and margin-percentage figures that used to be shown behind the "Show Margin" (now "Show Pricebook") toggle, not previously sent to this endpoint. `discount_amount` (dollars) and `discount_percentage` are both always populated as equivalent values regardless of which discount mode (`$` or `%`) the user typed into, computed from whichever one was entered. `max_discount` (dollars) is the same summed limit the `MD`/`RD` code in step 5 is built from; `product` and each `options[]` entry also carry their own `max_discount` (an option's is already multiplied by its `quantity`, like its `cost`/`tax_amount`), and the top-level one is their sum. Unlike the `MD` code, it's sent unrounded. `pricebook` is the raw pricebook column every price in the body was read from (`state.activePricebook`, e.g. `price_kaiser`), not the dropdown's display name, see "The `pricebooks` sheet" below. `tax_percentage` and `tax_location` come from the city/zip-based tax rate lookup described below (the "Install Address" city/zip and the rate they resolve to; `tax_location` is the zip specifically, even when the city is what matched); `currency` is still a static value sent on every request. `rep_first_name`/`rep_last_name`/`rep_email` identify which rep pushed the quote, from the signed-in Google account's `name`/`email` claims (`state.userName`/`state.userEmail`, set in `authenticateWithGoogle()`); `rep_first_name`/`rep_last_name` are split from the single `name` claim on the first space (`splitFullName()` in `app.js`), so a name with no space (or a multi-word last name) won't split perfectly. On the local dev auth bypass, which has no real Google token to read claims from, `state.userName` is hardcoded to `"Local dev"` (splitting to `rep_first_name: "Local"`, `rep_last_name: "dev"`) and `state.userEmail` is hardcoded to a real address so pushes from a dev session still land on a valid HubSpot owner.

   Each `options[]` entry's `quantity` (an integer, always ≥ 1) and `configuration` (a string, empty when the add-on has no configuration choice) come from the new `max_quantity`/`configuration` sheet columns described below. `price`, `cost`, and `tax_amount` for an option are already multiplied by its `quantity`, this endpoint doesn't need to do that multiplication itself. Products carry neither field, quantity/configuration are add-ons only.

   `comment` is a freeform note the rep types directly on the quote (`state.quoteComment`, a new "Comment" field in the Quote Summary panel), separate from the note on the "Send Quote" email modal (`state.quoteEmailNote`, unchanged, still only used in the email body, never sent here). `quote_expiration_date` is `yyyy-mm-dd`, defaulting to 30 days from today (`defaultQuoteExpirationDate()` in `app.js`) but editable per quote via the calendar dropdown described below; it's just a value passed through, `app.js` does nothing else with it. `ship_to` is the editable shipping address described below; `hs_contact_id` is `null` whenever no HubSpot contact is selected (no deal, or the deal has no contacts), in which case the address fields are sent as-is (freeform, quote-only) and n8n shouldn't attempt to write them back onto any contact.

   The expiration date field itself (`#quote-expiration-date`) isn't a native `<input type="date">` — that calendar dropdown is unstyleable browser/OS chrome, and the ask was an on-brand look, so it's a plain `readonly` text input driven by Flatpickr instead (`renderExpirationDatePicker()` in `app.js`, on-brand overrides in `styles.css` under the `flatpickr-*` selectors). Same reasoning as the Google Sign-In button (`renderGoogleButton()`): since `render()` fully replaces `#app`'s innerHTML on every state change, the old Flatpickr instance would be left pointing at a detached DOM node, so it's torn down and a fresh one attached after every re-render instead. `onChange` calls `setQuoteExpirationDate()` with Flatpickr's own `dateFormat: "Y-m-d"` output, matching `state.quoteExpirationDate`'s format exactly.

## Multiple stairlifts per quote

Added 2026-10-27. A quote holds a list of lines (`state.lines`), one per stairlift, each `{ id, productSku, addonSkus, addonConfig, addonQty }` (`newLine()` in `app.js`). `id` is an instance id, not a sku, so the same product can be on a quote twice. `state.activeLineId` is the line the Product and Add-ons panels are editing; `getSelectedProduct()`/`getSelectedAddons()`/`getAddonQuantity()`/`getAddonConfiguration()` default to that line and take an optional `line` argument for code that reads every line (the summary, `quoteFigures()`, the push).

- **Quote Summary tabs** (`lineTabsHtml()`, below the line items, to the left of the totals table): "Stairlift 1", "Stairlift 2", ... (numbered by position, so they renumber when one is removed). Clicking a tab (or anywhere on a stairlift's card in the line items) switches the panels to it, resetting the search boxes and open categories. An × removes a line once there are 2+ (with a confirm when it has a product). The + button toggles a small popover right beside it (`addLineMenuHtml()`, closed by an outside click or Escape): clone the stairlift being edited (product, add-ons, configurations, quantities) or add a blank one. + is disabled while any line still has no product.
- **Line items**: with one stairlift the summary looks exactly as before; with 2+, each line's rows sit in their own card, identified by a small numbered badge in front of the product name (no title row), with the one being edited outlined and its badge in the brand color.
- **Brand rule**: every product on a quote has to share the same brand, the part of the sku before the first `--` (`brandOf()`), so Bruno and Access never mix. It's generic, any prefix works the same way. Once another line has a product, a product category whose products are all another brand is greyed out and can't be opened, with a hover tooltip explaining that manufacturers can't be mixed on one quote (`disabledReason` on `accordionSectionHtml()`); in a mixed category only the other-brand cards are disabled. The lock comes from `lockedBrand()`, and `selectProduct()` guards the same rule. A single-line quote can still switch brands freely.
- **Totals**: subtotal, cost, tax, margin, and the `MD`/`RD` max discount are summed across every line (`quoteFigures()`); there is one quote-level discount. The totals render as a small bordered table (Subtotal, Discount, Sales Tax, Total) with a fixed set of rows: the Discount row has the discount typed into a box in its value column with the $/% toggle inside the box's left end (green once applied; in % mode the resulting dollar amount shows in brackets on a small line under the "Discount" label; the table is a fixed 20rem wide), instead of a separate "Discount applied" row, so nothing shifts as a discount is typed.
- **Push**: disabled while any line has no product (pick one or remove the line). See the `products[]` body above.
- **Resets**: picking a deal (`chooseDeal()`) and signing out go back to one empty line; a deal's package fills line 1 only. `skipToPriceLookup()` doesn't reset lines, same as it never reset the old single selection.

## The deal/product selection step

Sits between the sign-in gate and the main product/add-on/summary layout (`dealSelectSectionHtml()` in `app.js`, gated on `state.step === "deal-select"`).

- A search box calls `GET https://n8n.californiamobility.com/webhook/camo-cpq/hs-fetch?fetch=deals&search=<term>` once the trimmed input is 2+ characters, debounced 300ms. The endpoint accepts either a text search (matches on deal name) or a HubSpot deal record ID (e.g. `330227396341`), same query param either way.
- Response shape (verified against the live endpoint): `{"hs_deals": [{"createdate": "...", "dealname": "...", "hs_lastmodifieddate": "...", "hs_object_id": "...", "product": "..."}]}`. A search with no matches returns `200` with an **empty body**, not `{}` or `{"hs_deals": []}`, `app.js` handles this explicitly in `fetchDeals()`.
- `deal.product` is the HubSpot dropdown value for the package chosen on that deal (e.g. `"Bruno_Elite_CRE_2110_E"`), it is matched against each package's `hs_product_dropdown_property_value` (see below) to figure out which product/add-on SKUs to preselect. It can be `null`/`"N/A"`/an unrecognized value for older or manually-entered deals, in which case nothing is preselected and a small notice is shown instead of failing silently.
- Selecting a deal from the search results, or a successful `?hs_deal_id=` auto-lookup (see below), preselects that deal's matched product and option SKUs and jumps straight to the main CPQ layout.
- "Skip, just do a price lookup" jumps to the main CPQ layout with nothing preselected.
- **`?hs_deal_id=<record id>` query param**: on boot, if present, the app immediately calls the same `hs-fetch` search with that ID, in parallel with (not waiting on) the sign-in-gated pricing fetch, since the deal lookup needs no sign-in. The deal-select page shows a "Looking up deal…" spinner for as long as this is unresolved. An exact `hs_object_id` match skips the picker entirely and preselects like a manual selection would; no match shows an inline "Deal not found" notice and falls back to the normal search/skip picker.
- If the browser is offline (`state.isOnline` false, tracked via the `online`/`offline` window events), the deal-select step is skipped altogether and the app goes straight to the main CPQ layout as if "Skip — just do a price lookup" had been clicked (`resolveInitialStep()`, called once pricing data has loaded). This covers both cases: a `?hs_deal_id=` is present (the auto-lookup itself is skipped, no request attempted) and no `?hs_deal_id=` at all (the picker never appears, there's no working search without a connection). Only the automatic paths are affected; the manual search box will still attempt a search if the picker is showing and the user tries it while offline, it just surfaces a "Could not search deals" error like any other failed fetch.

## The install address / HubSpot contacts

Shown in the Quote Summary panel as "Install Address" (`shipToSectionHtml()` in `app.js`, still `state.shipTo`/`ship_to` internally). It has two forms:

- **With a deal selected**: the full block described below — contact picker, Street/City/State/ZIP, all four mandatory (`shipToErrors()`), since this address is what gets written back onto the deal's HubSpot contact on push.
- **Without one** (a skip-straight-to-price-lookup quote): collapses to just **City and Zip, both optional** (`taxLocationFieldsHtml()`), with a note that they're used for the sales tax rate only and aren't saved anywhere. There's no contact to pick from (contacts are looked up per-deal) and nothing is ever pushed from a no-deal quote — the push button is already disabled without a deal — but the tax rate lookup reads city/zip either way, and before this these quotes were stuck on the taxes sheet's `zip_unknown` fallback with no way to say where the install actually is. Both forms write to the same `state.shipTo` fields via the same `set-ship-to-field` action, so nothing downstream cares which one rendered. The zip's 5-digit format check still applies here (it's a format complaint, not a "Required."), the rest of `shipToErrors()` is skipped entirely when there's no deal.

The "Quote Details" column beside it (comment + expiration date) stays hidden without a deal, there's still no quote to attach either to.

- On `chooseDeal()` (a manual pick from search results, or a successful `?hs_deal_id=` auto-lookup, see above), `app.js` fires off `GET https://n8n.californiamobility.com/webhook/camo-cpq/hs-fetch?fetch=contacts&search=<hs_deal_id>` (`fetchContactsForDeal()`/`loadContactsForDeal()`), in the background, not blocking the jump to the CPQ layout.
- **Deposit already paid notice** (added 2026-12-03): `chooseDeal()` also fires `GET https://n8n.californiamobility.com/webhook/camo-cpq/hs-fetch?fetch=deposit&search=<hs_deal_id>` (`fetchDepositStatus()`/`loadDepositStatusForDeal()`, best-effort, in the background). It returns `{"deposit_paid": bool, "deposit_amount": number|null}`; n8n checks the deal's `deposit_paid` property and the deposit payment link's completed purchases live. When paid, `dealBannerHtml()` adds a green `.deposit-paid-notice` under the deal banner saying the deposit is already paid and that pushing a new quote keeps it (n8n won't make a new deposit link; the quote shows "Deposit received"). `state.depositStatus` is cleared on sign-out, skip-to-price-lookup, and each new deal; a late answer for a deal the user already left is dropped. It does not block pushing.
- Response shape (as given, not yet independently re-verified against the live endpoint the way the deals/pricing shapes were): `{"contacts": [{"hs_contact_id": "...", "email": "...", "firstname": "...", "lastname": "...", "address_street": null, "address_city": "...", "address_state": null, "address_zip": "...", "lead_source": "..."}]}`. `lead_source` picks the pricebook, see "The `pricebooks` sheet". Address fields can individually be `null`. Assumed, by analogy with `fetchDeals()`/the deals endpoint, to also return `200` with an **empty body** (not `{}`/`{"contacts": []}`) when a deal has no contacts; `fetchContactsForDeal()` handles that case the same way `fetchDeals()` does. Worth confirming against the live endpoint the first time this is actually exercised.
- The first contact returned is preselected automatically. If the deal has 2+ contacts, a "Contact" dropdown appears to switch between them. If it has zero, the address fields are simply left blank, with a small note that this address is quote-only and won't sync to HubSpot.
- Selecting a contact (or the auto-preselected one) prefills Street/City/State/ZIP (`applyContactToShipTo()`); those fields stay freely editable from there, independent of the contact record, and switching the "Contact" dropdown overwrites them again with that contact's stored address, discarding any manual edits. The contact's `firstname`/`lastname` are still captured into `state.shipTo` and still sent as `ship_to.first_name`/`ship_to.last_name` in the push body below, they're just not shown or editable in this section (by request, the rep didn't need to see/change them here).
- A note next to the fields ("Editing this address will update this contact in HubSpot") makes clear that this isn't a passive display field, even though nothing is actually written to HubSpot until "Push to HubSpot" is clicked; editing here only changes local state (see `ship_to` in the POST body above), and it's the `update-hs` n8n workflow's job to actually apply `ship_to` back onto the contact identified by `ship_to.hs_contact_id`.

## The `packages` array (part of the `camo-cpq-pricing` response)

Added to the pricing endpoint alongside `products`/`options` specifically to support preselecting a deal's product/add-ons. Each entry:

```json
{
  "package_name": "Bruno Elan Straight Indoor",
  "hs_product_dropdown_property_value": "Bruno_Elan_SRE_3050",
  "product_sku": "bruno--sre-3050--indoor-straight",
  "option_skus": "bruno--sre-3050--power-folding-footrest, bruno--sre-3050--power-swivel-seat, bruno--sre-3050--15.5ft-anodized-power-folding-hinge"
}
```

- `hs_product_dropdown_property_value` is matched against a HubSpot deal's `product` field (see above), it is not a SKU.
- `option_skus` is a comma-joined string like the other SKU lists in this endpoint, not a JSON array, `app.js` splits it with the existing `splitSkuList()` helper.
- `option_skus` can be an empty string (some packages have no add-ons).

## The `pricebooks` sheet (part of the `camo-cpq-pricing` response) and which price column a quote reads

A fifth sheet, `?sheet=pricebooks`, same `PRICING_URL` endpoint and same credential as the others, fetched alongside `options`/`packages`/`taxes` at load. Products and options don't carry a single `price` column; they each carry a **set** of pricebook columns (`price_base`, `price_kaiser`, `price_regional_center`, `price_travel`, ..., the same set on both sheets), and this sheet decides which of those columns a given quote reads from.

Response rows (as given on 2026-10-05; `extractPricebookSheet()` also tolerates the older `[{ "pricebooks": [...] }]` wrapper):

```json
[
  { "row_number": 2, "pricebook": "price_base", "location_type": "fallback", "searches": "", "status": "active" },
  { "row_number": 3, "pricebook": "price_kaiser", "location_type": "lead_source", "searches": "Kaiser", "status": "active" },
  { "row_number": 4, "pricebook": "price_regional_center", "location_type": "lead_source", "searches": "Far Northern Regional Center;North Bay Regional Center;Regional Center East Bay;Central Valley Regional Center", "status": "active" },
  { "row_number": 5, "pricebook": "price_travel", "location_type": "manual", "searches": "", "status": "active" }
]
```

- **Resolution order** (`resolvePricebookMatch()` in `app.js`):
  1. A pricebook the rep picked from the **Pricebook dropdown** (in the Quote Details column, below Comment, only shown while "Show Pricebook" is on; on a no-deal quote the Quote Details column appears with just this dropdown while margin is on), `state.pricebookOverride`. It sticks for the rest of that quote, including across contact switches, and is cleared by `chooseDeal()`/`skipToPriceLookup()`/sign-out.
  2. The selected contact's HubSpot `lead_source` (from the `hs-fetch?fetch=contacts` response), matched against the semicolon-separated `searches` of each active `lead_source` row. Matching is trimmed and case-insensitive, exact per term (not substring). First matching row in sheet order wins.
  3. The sheet's active `fallback` row.
  4. Hardcoded `price_base`, if the sheet didn't load.
  - `manual` rows are never picked automatically, only from the dropdown. Rows whose `status` isn't `active` are ignored everywhere.
  - Install-address City/Zip **no longer** affect the pricebook (they used to, via `city`/`zip` rows); they only drive the tax rate now.
- **The dropdown** (`pricebookSelectHtml()`) lists every active row whose column the catalog actually carries (`selectablePricebooks()`), with the currently active column selected. Display names come from `pricebookDisplayName()`: strip `price_`, `_` becomes a space, each word capitalized (`price_regional_center` → `Regional Center`). Picking one calls `setPricebookOverride()`, which re-runs `applyActivePricebook()` and does a full `render()` since card prices change too.
- Like the taxes sheet, this one is **best-effort, not fatal** (`fetchPricebooks()`): a non-2xx, an unexpected shape, or a network failure just means no pricebook rows this session, so everything prices off `price_base` and the dropdown only offers Base.
- **Which columns exist is read off the data, not hardcoded**: `detectPriceColumns()` takes the first row of the products (and, separately, of the options) response and treats every key with `price` in its name as a pricebook column (this also picks up `price_pricing_tool`, harmless since no pricebook row names it). Each product/add-on keeps all of them in a `prices` map (`extractPrices()`), and each sheet's column list is kept on `state.priceColumns`.
- **A pricebook only counts if the catalog actually carries that column, on both the products and options sheets** (`isPricebookAvailable()`). An unavailable column is skipped by the lead-source match, falls through to the fallback, and isn't offered in the dropdown, so the label never names a column nothing is priced off.
- A **blank cell** in a column that does exist is handled per row: `extractPrices()` leaves it out, so `priceFromBook()` falls back to that row's base price instead of quoting `$0`. A half-filled column will therefore quote a mix of that column and base prices without saying so.
- The base column has shipped under more than one name (`price`, `base_price`, `price_base`); `BASE_PRICE_KEYS` treats all three as the base.
- The active pricebook is **not** shown in the summary header's margin line (it used to be, as `Price Book: <why> → <name>`); the dropdown's selected value is the only place it's displayed. `resolvePricebookMatch()` still returns `{ book, source, label }` (label is the matched lead source, `Manual`, or `Default`) in case that's wanted again.
- Nothing downstream knows there's more than one price column. `applyActivePricebook()` rewrites `unit_price` on every product and add-on; cards, summary, margin, tax, and the `update-hs` push body all read `unit_price`. It's called when pricing data loads, from `applyContactToShipTo()` (every contact change sets `selectedContactId` first), and from `setPricebookOverride()`.
- Costs are unaffected, there's still one `cost` column, so switching pricebooks moves price and margin but not cost.
- The pricing cache key was bumped to `cpq-pricing-cache-v3` with this change, so a cached old-shape `pricebooks`/`options` payload isn't served for up to 48 hours.

## The `taxes` sheet (part of the `camo-cpq-pricing` response) and city/zip-based tax rate lookup

A fourth sheet, `?sheet=taxes`, same `PRICING_URL` endpoint as `products`/`options`/`packages`, same `Authorization: Bearer <idToken>` / dev-bypass `?p=<password>` credential as those three, and confirmed working correctly under both. It's fetched separately from them (not in the same all-or-nothing `Promise.all`, see `fetchTaxRates()` in `app.js`), so a miss here just means no tax rates loaded this session rather than a broken sign-in — a deliberate exception to the "any failure is fatal" rule the other three sheets use, since this one is newer and more likely to have rough edges while it settles in. Once it succeeds at least once, it's merged into the same combined pricing payload as `products`/`options`/`packages` and gets the same app-level cache treatment described below, plus the service worker's own offline/cache fallback underneath that, with no extra code.

Response is a **bare top-level array holding a single object with two row lists**, `zip_taxes` (~1817 rows) and `city_taxes` (~483 rows), not the `{"taxes": [...]}` wrapper `products`/`options`/`packages` use. The two lists have **different column names for the same two values** — that's the sheet's own inconsistency, not a typo here:

```json
[
  {
    "zip_taxes": [
      {
        "row_number": 2,
        "Zip": 90001,
        "City": "Los Angeles",
        "County": "Los Angeles County",
        "Stairlift Region": "Los Angeles",
        "State": "CA",
        "tax_rate": 0.0975,
        "rate_type": "City"
      }
    ],
    "city_taxes": [
      {
        "row_number": 2,
        "Location": "Adelanto",
        "Rate": 0.0775,
        "County": "San Bernardino",
        "Type": "City",
        "Notes": ""
      }
    ]
  }
]
```

Only `Zip`/`tax_rate` (zip rows) and `Location`/`Rate` (city rows) are used, everything else (`City`/`County`/`Stairlift Region`/`State`/`rate_type`/`Type`/`Notes`/`row_number`) is thrown out. Note the city rows also carry a stray key whose *name* is the CDTFA API URL the sheet was built from, ignored like the rest.

`extractTaxSheet()` in `app.js` flattens the response down to `{ zip_taxes, city_taxes }` for `normalizeTaxRates()`, and deliberately still tolerates the older shapes this sheet shipped in while the n8n workflow settled: the unwrapped `{"zip_taxes": ..., "city_taxes": ...}` object, the legacy zip-only `{"taxes": [...]}` wrapper, and a legacy bare array of zip rows. The legacy shapes yield no city rows at all, which just means the city lookup below never matches and every rate comes from the zip fallback, exactly the old behavior. This matters beyond back-compat: the `localStorage` pricing cache stores the raw pre-normalization payload (see below), so a returning visitor can boot with a legacy-shaped cache written before this change.

`normalizeTaxRates()` builds two lookups on `state.taxRates`:

- `byCity`: city-name -> `Rate`, with **every key lowercased**, and `resolveTaxRate()` lowercases (and trims) the city it's given before matching, so a rep typing `san diego` or `SAN DIEGO` still matches the sheet's `San Diego`. The city comes either from a HubSpot contact record or from the rep's own typing, there's no reason to expect it to match the sheet's casing. `cityNames` keeps the same keys pointing at the sheet's own spelling, purely so the summary panel can display `Tax Rate: San Diego → …` instead of echoing back whatever the rep typed.
- `byZip`: zip-string -> `tax_rate`, each `Zip` re-padded to 5 digits since the sheet returns it as a bare number (e.g. `90001`), which would otherwise silently drop a leading zero on a zip outside CA's `9xxxx` range.

The zip rows carry one special row for this, always last in that list: `"Zip": "zip_unknown"` (a literal string, not a real zip), whose `tax_rate` is the fallback rate. There is no city-side equivalent.

`getTaxRate(city, zip)` (`app.js`) resolves in that order: **city first, then zip, then the `zip_unknown` fallback.** City wins because it's the more precise signal wherever the sheet knows it — an unincorporated address inside a city's zip pays the county rate, and the zip rows collapse that distinction (they carry a `rate_type` of `City` vs `County` per zip, but only one rate either way). The `zip_unknown` rate is also what's shown/sent before a deal (and its address) has been selected at all.

Both values come from the editable "Install Address" fields (`state.shipTo.city`/`state.shipTo.zip`, see below), the only address captured anywhere in the app — and captured on a no-deal price lookup too, which is the whole reason that block now shows a City/Zip-only variant instead of nothing at all. The resolved rate is shown next to the pricebook name once "Show Pricebook" is toggled (`summarySectionHtml()`), as `Tax Rate: <matched location> → <rate>%`, and it populates `tax_percentage` (as a percent, e.g. `9.75` for a `0.0975` rate) and `tax_location` in the `update-hs` push body below, both of which used to be hardcoded stub values (`5` and `"12345"`) before this lookup existed. **`tax_location` is still the zip, even when the rate was resolved by city name** — it was left alone deliberately, since changing it is a change to the `update-hs` contract rather than to this lookup; worth deciding with whoever owns that workflow whether it should instead report the key the rate actually came from. It also drives the actual `tax_amount` dollar figure everywhere it's computed (the Quote Summary display and the `update-hs` push body): `product cost * tax rate`, plus `add-on price * tax rate` for each selected add-on (add-on cost is not taxed). An earlier version of this formula also taxed each add-on's cost on top of its price and taxed the product's combined cost (product + all add-ons) rather than just the product's own cost, both double-counted and have been corrected.

## The pricing data cache (options/packages/taxes/pricebooks; `products` is deliberately excluded)

`products` is split out from the other two core sheets (`fetchProductsSheet()`/`fetchProductsSheetWithDevPassword()` in `app.js`) and always fetched fresh, every single call, never through the cache described below. It's the sheet whose 401/403 response doubles as this session's live auth check, so it can't be allowed to go stale, an account whose access was just revoked needs to be caught immediately, not masked by a still-fresh cache of some other sheet. "Fetched fresh" still just means a plain `fetch()` call, so it goes through the service worker's own network-first-with-cache-fallback (see below) like any other request: fresh whenever the network's actually reachable, last-known-good from the service worker's cache when it isn't.

The merged `options`/`packages`/`taxes`/`pricebooks` payload (the combined return value of `fetchCatalogSheets()`/`fetchCatalogSheetsWithDevPassword()`) is cached separately, in `localStorage` (`cpq-pricing-cache-v3`, raw pre-normalization shape, alongside the time it was fetched), since none of the four gate access on their own, they're just catalog data, so a routine sign-in doesn't need to cost a round-trip to n8n for them every time. The key is versioned: a cache written before the pricebook columns landed has neither the new `price_*` columns on its options rows nor a `pricebooks` list at all, and serving one for up to 48 hours would silently price everything off the base column with no rows to switch on, so bumping the key (`cpq-pricing-cache` → `cpq-pricing-cache-v2`) retires those entries outright. The old shapes are still tolerated downstream (see `BASE_PRICE_KEYS`), the bump just avoids leaning on that on a fresh deploy. `loadPricingData()` in `app.js` wraps both auth paths and decides what to do based on the cache's age:

- **Under 48 hours old**: used as-is, no network call at all.
- **48 hours to 30 days old**: a fresh fetch is attempted if `navigator.onLine`, and the cache is overwritten on success; if that fetch fails for any reason other than an outright `unauthorized` result (a real 401/403), the stale-but-still-under-30-days cache is served instead of surfacing an error over what would otherwise just be a network hiccup. If the browser is offline, the cache is used without even attempting the fetch.
- **30+ days old, or no cache yet**: always fetched fresh, no fallback; this is the outer bound past which stale pricing data shouldn't be trusted even as a last resort.

An explicit page reload (`performance.getEntriesByType("navigation")[0].type === "reload"`, checked by `isExplicitPageReload()`) always forces a fresh fetch of `options`/`packages`/`taxes`/`pricebooks` regardless of the cache's age (`products` is already always-fresh, see above, so a reload changes nothing for it). This covers both a plain refresh (F5/Cmd+R) and a true cache-bypassing hard reload (Cmd+Shift+R/Ctrl+Shift+R); JS has no reliable, cross-browser way to tell those two apart, so both are treated as "the visitor explicitly asked for a fresh load," the safer failure mode for a live pricing tool than silently continuing to serve a cache the visitor is actively trying to shake loose.

This `options`/`packages`/`taxes`/`pricebooks` cache lives underneath (and is separate from) the service worker's own network-first-with-cache-fallback handling described below, it's what actually avoids the network call in the first place for those four; the service worker's own cache is still what serves any of the five sheets on a genuinely offline visit once a fetch is actually attempted (`products` always attempts one; `options`/`packages`/`taxes`/`pricebooks` only do once 30+ days stale, or on an explicit reload, while offline). It's also separate from the Google sign-in session cache (`GOOGLE_SESSION_STORAGE_KEY`, see below), which is about staying signed in, not about the pricing data itself; the caches don't interact.

### Re-checking auth on resume, not just on load

"`products` is always fetched fresh" above only actually holds if the boot code that calls `fetchPricingData()` runs in the first place, and that code (near the bottom of `app.js`, under `--- boot ---`) is one-time, top-level script execution — it does not automatically re-run just because the visitor comes back to an already-loaded page. Closing a tab and opening a new one to the same URL is a fresh navigation, so that's not an issue; but switching away and back, minimizing/restoring the window, or backgrounding and foregrounding this app once installed as a PWA (`manifest.json` supports "Add to Home Screen") can all resume the exact same JS execution without reloading anything, in which case the products-sheet auth check simply never fires again, even while online the whole time.

`revalidateAuthOnResume()` in `app.js` covers this: it's wired to both `visibilitychange` (fires whenever the tab/window/app becomes visible again) and `pageshow` with `event.persisted` (specifically covers a same-page restore from the browser's back/forward cache, which doesn't reliably fire `visibilitychange` in every browser). Whenever either fires, if the visitor is already signed in (not the local dev bypass, which has no real token to re-check) and the browser reports itself online, it re-runs just `fetchProductsSheet()` with the stored session's ID token, the same auth check `fetchPricingData()` already does on a real load, without touching `options`/`packages`/`taxes`/`pricebooks` or anything else about the current session, so an in-progress product/add-on/deal selection is left alone. A 401/403 here is handled the same way a rejected stored-session replay is handled at boot: clear the stored session and reload straight into a clean sign-in screen, which can interrupt whatever the visitor was doing, accepted as the safer failure mode over continuing to let a revoked account use pricing data.

## Typeface

The app uses **Lexend Deca** (400/500/600/700), loaded from Google Fonts in `cpq/index.html`. It's applied by overriding `--font-sans` in `cpq/styles.css` rather than in `globals/global.css`, since that file is shared with other California Mobility webtools. Offline, the font files come from the service worker's runtime cache (it caches every successful GET, cross-origin included), so they work after one online visit; before that, text falls back to the system font. The MD/RD code keeps its monospace font.

## Rendering approach

There is no framework. `app.js` keeps one mutable `state` object and re-renders the whole `#app` container to an HTML string on every change (`render()`), using event delegation (`data-action` attributes) instead of per-element listeners. Focus and text-selection are captured before a re-render and restored after, so typing in the discount field does not lose cursor position.

The "Send Quote" modal's preview iframe (`quoteIframeContainerEl`) loads a cross-origin HubSpot quote page (`state.quoteLink`), which we can't inject CSS into or measure the height of. On screens under 900px it's hidden entirely (`.send-quote__preview` in `styles.css`), the "Sign Quote" / "View HubSpot Deal" buttons are the only way to view it there. At 900px and up, `applyQuoteIframeScale()` lays the iframe out at a fixed desktop width (`QUOTE_IFRAME_NATIVE_WIDTH`) and shrinks it with a CSS `transform: scale()` to fit the preview pane's actual width, a `ResizeObserver` on the pane keeps this in sync as the window/pane resizes. This avoids horizontal scrolling inside the iframe without touching the page it's showing. Since 2026-12-03 the iframe's height is set so that, once scaled, it exactly fills the pane (pane height / scale), the pane is `overflow: hidden`, and the iframe scrolls its own page, so scrolling stops at the real end of the quote. Before that it was a fixed 3000px tall inside a scrolling pane, which let the user scroll well past the end of the quote into empty gray (worse because a transform doesn't shrink the layout box, so the pane scrolled the full unscaled 3000px).

## File map

Everything lives under one `docs/` root (the folder GitHub Pages publishes), served as a single static site:

| File | Purpose |
|---|---|
| `docs/index.html` | Thin client-side redirect (meta refresh) to `./cpq` |
| `docs/CNAME` | Custom domain for GitHub Pages (`sales.californiamobility.com`) |
| `docs/.nojekyll` | Tells GitHub Pages to serve the folder as-is, with no Jekyll processing |
| `docs/cpq/index.html` | Page shell, loads `app.js` and the Google Identity Services script, the actual app |
| `docs/cpq/app.js` | Everything CPQ: sign-in wiring (the shared part lives in `globals/google-auth.js`), pricing fetch + normalization, rendering, the HubSpot push |
| `docs/globals/google-auth.js` | Shared Google sign-in (`window.CamoAuth`), used by both `cpq/` and `forms/`. See "Shared sign-in module" below |
| `docs/forms/**` | The completion forms app, see "Completion forms (/forms)" |
| `docs/cpq/styles.css` | Hand-written CSS, app-specific, no build step, no framework |
| `docs/cpq/vendor/flatpickr.min.js`, `flatpickr.min.css` | Vendored (not CDN-linked) copy of Flatpickr v4.6.13, MIT licensed, pinned/downloaded once rather than fetched at runtime so it still works offline like everything else here; drives the expiration date field's calendar dropdown, see below |
| `docs/service-worker.js` | PWA offline caching; deliberately lives one directory *above* `cpq/`, not inside it, see "Service worker scope" below |
| `docs/cpq/manifest.json` | PWA manifest (name, icons, standalone display) |
| `docs/globals/global.css` | Shared brand tokens + reset, meant to be reused by other California Mobility webtools, not just this one (renamed from `static.californiamobility.com/`, since it's not actually a separate host). A sibling of `cpq/` and of `service-worker.js` |
| `docs/globals/index.html` | Same redirect stub pattern, to `../cpq`, still unclear why this folder needs one at all, worth a quick check with the team |

Until 2026-10-27 this tree lived at `html/sales.californiamobility.com/` (a holdover from when the app was served at `http://34.20.174.32/sales.californiamobility.com/cpq`). It was moved to `docs/` to deploy on GitHub Pages; every internal path is relative, so nothing inside the tree changed.

## Deployment

This app deploys on GitHub Pages from the `docs/` folder of `main` in `profitpad-inc/camo-cpq` (Settings → Pages → Deploy from a branch → `main` / `/docs`). `docs/CNAME` sets the custom domain `sales.californiamobility.com`, so the app is at `https://sales.californiamobility.com/cpq/` (without the CNAME it would be `https://profitpad-inc.github.io/camo-cpq/cpq/`). `cpq/index.html` links `global.css` with a relative path (`../globals/global.css`), and `service-worker.js` does the same from its own location one level up (`./globals/global.css`), so the app works at a domain root or under any path prefix, such as the `/camo-cpq/` project-site prefix GitHub Pages uses without a custom domain. The site's origin (`https://sales.californiamobility.com`) also needs to be an authorized JavaScript origin on the Google OAuth client (see "Google sign-in" below) and allowed by the n8n webhook's CORS settings, otherwise sign-in or the pricing fetch fails there.

## Service worker scope: why it lives outside `cpq/`

`service-worker.js` lives at `docs/service-worker.js`, one directory above `cpq/`, not inside it. This matters for offline use of the no-trailing-slash URL, `.../cpq` — which isn't a typo/edge case, it's the actual redirect target of `docs/index.html`'s meta-refresh (`url=./cpq`, see the file map above).

A service worker only intercepts requests whose URL starts with its scope string, and by default that scope is the directory containing the SW script itself. With the file at `cpq/service-worker.js`, the default scope is `.../cpq/` (trailing slash); `.../cpq` (no slash) doesn't start with that string, so a visit to the no-slash URL was never actually controlled by the service worker at all, no fetch handler in this file could ever run for it, no matter what that handler did. Online, that visit still "worked" because the browser could reach the network directly; offline, there was nothing installed to catch it, so it failed outright, while `.../cpq/` (with the slash) worked fine since that's the URL the service worker actually installs itself against on a normal first visit.

Moving the file up one level makes its default scope the site root (`https://sales.californiamobility.com/`), which is a prefix of both `.../cpq` and `.../cpq/`, so both are covered. `PRECACHE_URLS` and the navigate-fallback path in `service-worker.js` were updated to the new `./cpq/...`-relative paths to match (they're relative to the *service worker's own* location, not the page's).

The registration call itself (`navigator.serviceWorker.register(...)` in `app.js`, near the bottom) doesn't use a plain relative `"./service-worker.js"` string, for a related reason: a relative path resolves against *the current page's own URL*, so `"./service-worker.js"` from a document loaded at the no-slash `.../cpq` would actually resolve one level too high (to `.../service-worker.js`, wrong location) instead of `.../cpq/service-worker.js`, since `.../cpq` has no trailing slash to resolve "the current directory" against.

An earlier version of this worked around that by hardcoding the absolute path `/sales.californiamobility.com/service-worker.js`, which broke once this app started being served with `sales.californiamobility.com` as the real domain root rather than an IP + `/sales.californiamobility.com/cpq` path, since the hardcoded prefix then doubled up (`sales.californiamobility.com/sales.californiamobility.com/service-worker.js`, a 404 whose response's `text/html` body then also fails registration with an "unsupported MIME type" error). It's resolved instead against this script's *own* URL: `APP_SCRIPT_URL` (`document.currentScript.src`, captured once at the top of `app.js` while that's still reliable, since `document.currentScript` is `null` again by the time the `"load"` listener that actually calls `register()` runs) plus `new URL("../service-worker.js", APP_SCRIPT_URL)`. Since `APP_SCRIPT_URL` always ends in the literal file `cpq/app.js`, "one directory up" is unambiguous regardless of the page's own URL shape or of whatever path this app is actually deployed under.

`CACHE_NAME` was bumped (`cpq-v2-cache-v5` → `cpq-v2-cache-v6`) alongside this move so returning visitors' browsers install the new precache list under the new scope rather than continuing to serve out of the old one.

2026-12-08 (`cpq-v2-cache-v7`): `./globals/google-auth.js` was added to `PRECACHE_URLS` (the CPQ can't sign in offline without it); the navigate fallback to `./cpq/index.html` now only applies to URLs whose path includes `/cpq`, so an offline visit to `/forms` fails instead of showing the CPQ; and requests to `/webhook/camo-forms/` are left entirely to the network and never cached, since the forms are online-only and those responses hold customer details. The forms pages themselves still get cached as ordinary GETs, which is harmless.

2026-12-16 (`cpq-v2-cache-v8`): bumped with the shared sign-in session so an offline visitor never pairs a cached old `google-auth.js` (no `isTokenExpired`) with the new `app.js`.

`service-worker.js`'s `PRECACHE_URLS` now points at `../../globals/global.css` (was the old absolute `https://static.californiamobility.com/global.css`, a host that no longer factors into this setup), matching the relative-path scheme used everywhere else under `docs/`.

## Google sign-in

**Status: client-side half is fully implemented and merged to `main` (the old `feature/google-auth` branch it started on has been deleted, it was already an ancestor of `main`), including a real GCP OAuth Client ID in `GOOGLE_CLIENT_ID` in `app.js`. Whether the n8n workflow has actually been updated to verify tokens (see spec below) isn't visible from this repo and hasn't been independently re-confirmed here; until it has, this doesn't function as a real gate, same as the old password wasn't a real gate without the n8n check.**

The password gate (`?p=<password>`, checked server-side by n8n) has been replaced with Google Sign-In. There is still no client-side secret, the security boundary is entirely server-side; the client's job is only to obtain a Google ID token and attach it to the pricing request, not to decide who's allowed in.

- `app.js` loads the Google Identity Services script (`https://accounts.google.com/gsi/client`, tag added in `index.html`) and renders the standard "Sign in with Google" button (`renderGoogleButton()`, `shape: "pill"` for the roundest corners Google's button supports, it's rendered inside a cross-origin iframe so its CSS isn't otherwise ours to override) in place of the old password form.
- Sign-in is a hard gate in front of everything else, including the deal search step: `appHtml()` only renders the deal-select screen once `state.authed` is true, never speculatively while a sign-in attempt is still in flight. (The `?hs_deal_id=` auto-lookup network call itself can still kick off immediately on boot, same as before, since that endpoint needs no auth either way, it's just that nothing about it is shown to the visitor until they've signed in.)
- On sign-in, Google calls back with a signed ID token (a JWT). `app.js` sends it as `Authorization: Bearer <idToken>` on each of the three pricing sheet requests (`fetchPricingData` in `app.js`), instead of the old `?p=` query param.
- A 401/403 from any of the three calls means "this Google account isn't authorized," shown inline, same as a wrong password before. `app.js` never decides this itself, it only reacts to what n8n returns.
- The token payload is decoded client-side purely for display (`decodeIdTokenPayload`). The signed-in account is shown via an avatar button in the site header (`headerUserMenuHtml`/`renderHeaderUserMenu` in `app.js`, rendered into the static `#header-user-menu` placeholder in `index.html`, outside `#app`, same pattern as the Google Sign-In button), showing the account's initials; clicking it opens a small panel with the full email and a "Sign out" button. This is not verification, reading a JWT's own claims proves nothing about its authenticity; n8n verifying the signature is what actually matters.

### Shared sign-in module

Since 2026-12-08 the app-agnostic parts of sign-in live in `docs/globals/google-auth.js` (a classic script exposing `window.CamoAuth`, loaded before `app.js` in both `cpq/index.html` and `forms/index.html`). Function names mentioned elsewhere in this section (`renderGoogleButton`, `bootGoogleAuth`, `revalidateAuthOnResume`, stored-session helpers) are now thin CPQ wrappers around it; behavior is unchanged. API:

- `GOOGLE_CLIENT_ID`, `decodeIdTokenPayload(idToken)`, `splitFullName(name)`
- `createSessionStore(...legacyKeys)` returns `{ load, store(idToken, email, name), clear }`. Since 2026-12-16 both apps share ONE localStorage key, `camo-google-last-session`, so signing in to the CPQ also signs in to /forms and vice versa, and signing out of either signs out of both. The old per-app keys (`cpq-google-last-session`, `forms-google-last-session`) are passed as `legacyKeys`: read once, moved to the shared key, then removed.
- `isTokenExpired(idToken)`: reads the token's `exp` claim (client-side only, 30s margin). Both apps use it on a stored-session replay that comes back 401: an expired token is plain expiry (clear the shared session, reload into silent one-tap), but an in-date token means this app's allowlist rejected an account the other app accepted, so the shared session is left alone (the other app stays signed in) and this app just shows its sign-in screen with the error.
- `boot({ sessionStore, onCredential(idToken, isReplay), onLoadError(message), onReady() })`: replays a stored session first; one-tap (`prompt()`) only when there is none. Since 2026-12-16, while online, a stored token whose `exp` has already passed is NOT replayed: it would only come back 401 and force a reload, so boot goes straight to silent one-tap instead (the stored session stays until the new token overwrites it). Offline, an expired token is still replayed, for offline continuity.
- `boot`'s optional `onSilentSignIn(waiting)`: on a re-sign-in visit (expired stored session, or a `reloadForReSignIn()` reload), online, the button stays hidden behind each app's existing "Signing you in…" spinner (CPQ `state.checkingGoogleSession`, forms `state.checkingSession`) while silent one-tap runs. The wait starts before Google's script loads and ends on a one-tap credential, a skipped or non-success dismissed prompt moment, or `SILENT_SIGN_IN_WAIT_MS` (4s, chosen, not measured) after `prompt()`, whichever is first. The timeout exists because under FedCM Google's skipped moment is only partly supported and can arrive up to a minute late. First visits and visits after sign-out still show the button immediately.
- `reloadForReSignIn()` / `wasReSignInReload()`: every automatic "token rejected, reload into one-tap" reload (CPQ, forms, `watchResume`) goes through `reloadForReSignIn()`, which sets a `sessionStorage` flag (`camo-auth-reload`), read and cleared once when `google-auth.js` loads. The CPQ copies it to `PAGE_IS_RE_SIGN_IN_RELOAD` so `isExplicitPageReload()` returns false for those reloads. Before this, every automatic re-sign-in counted as a manual refresh and skipped the 48-hour pricing cache, refetching all five sheets.
- `renderButton(containerEl)`, `disableAutoSelect()`
- `watchResume({ isActive, sessionStore, check })`: on `visibilitychange` / `pageshow`, runs `check(idToken)`; a rejection with `e.code === "unauthorized"` clears the session and reloads.

The CPQ keeps its own `authenticateWithGoogle`, dev bypass and `signOut`. The forms app has its own copy of the dev bypass (added 2026-12-10), see "Local dev auth bypass" under "Completion forms (/forms)".

### Returning visitors, online or offline

The last successfully-verified ID token is kept in `localStorage` (`camo-google-last-session`, shared with /forms, see `googleSession` in `app.js`), and on boot, if one is found, it's replayed straight into `authenticateWithGoogle()`, skipping Google's own sign-in flow entirely, the same effect the old stored-password auto-retry had.

- While online, that replayed token still goes through the normal `Authorization: Bearer` pricing fetch, so n8n fully re-verifies it (signature, `aud`, `exp`) exactly as it would a fresh token; an expired or no-longer-allowlisted token is rejected (401/403). Since a stored session can only exist for an account that was previously allowlisted, a 401/403 on this specific replay path is treated as a plain expiry rather than "account isn't authorized": `authenticateWithGoogle(idToken, isStoredSessionReplay)` in `app.js` clears the stored session and immediately calls `window.location.reload()` instead of showing an error. Because the stored session is already cleared before the reload, the next boot has nothing left to replay, so this can't loop.
- **Only on that reload does the visitor actually not need to click anything**: with no stored session left to replay, `bootGoogleAuth()` calls `initGoogleAuth(attemptSilentSignIn: true)`, which sets `auto_select: true` on `google.accounts.id.initialize()` and immediately calls `google.accounts.id.prompt()`, a silent one-tap sign-in against the browser's own live Google account session (independent of anything this app stores). If that browser is still signed into the same Google account, this gets a fresh ID token and re-authenticates with no click at all; the explicit "Sign in with Google" button is still rendered underneath as a fallback for whenever one-tap doesn't fire (no active Google session, the visitor dismissed it before, third-party-cookie restrictions, etc). One-tap is only attempted when there's no stored session to replay in the first place, replaying is always tried first.
- A 401/403 from an explicit button click (a freshly chosen account) keeps the original "isn't authorized" message instead of reloading, since that one can genuinely be an unallowlisted account, and this is the only case that calls `disableAutoSelect()`. A plain stored-session-replay expiry (the common case, since the ID token's own lifetime is short) deliberately does **not** call `disableAutoSelect()`, doing so would tell Google to stop silently offering that account and defeat the one-tap re-sign-in on the very next reload; `revalidateAuthOnResume()`'s mid-session 401 handling follows the same rule for the same reason.
- While offline, that fetch fails over the network instead (there's no reaching n8n offline either), and the service worker's existing cache-fallback handling serves the last successful pricing response, exactly as it always has for offline visits, see `service-worker.js`. Because that path never actually reaches n8n, it doesn't matter that the replayed token may have since expired, it only needs to exist so the fetch has a header value to send; nothing is actually re-verified until the visitor is back online.
- If a stored session's account turns out not to be allowlisted via an explicit button click (401/403), `disableAutoSelect()`/`clearStoredGoogleSession()` runs so a rejected account's token isn't kept around to replay again, and one-tap won't keep silently offering it either.
- This stored token is cleared on sign-out and on any 401/403, same as it's set on a successful sign-in. Sign-out (`signOut()`) also calls `disableAutoSelect()`, an explicit sign-out shouldn't be immediately undone by a silent one-tap re-sign-in on the next load.

### What's needed from GCP

1. A Google Cloud project (existing org project, or a new one dedicated to this).
2. **OAuth consent screen**, configured once per project:
   - User type: **External** (needed since the allowlist may include email addresses outside the org's own Workspace domain, e.g. dealers/manufacturers on personal Gmail).
   - Publishing status: if the allowlist is small (fewer than 100 people), leave it in **Testing** and add each allowed email as a "test user" there — this gives a free, Google-enforced second check on top of n8n's own allowlist. If it needs to scale past 100 or avoid the "unverified app" warning screen, it'll need to go through **Production**/verification instead, at which point the allowlist is enforced by n8n alone.
3. **Credentials > Create Credentials > OAuth client ID**, type **Web application**.
   - **Authorized JavaScript origins**: add every origin this app is actually served from, e.g. `http://localhost:4173` for local dev, plus whatever the production origin is (per the Deployment section above, now `https://sales.californiamobility.com`, served by GitHub Pages).
   - **Authorized redirect URIs**: none needed, the Google Identity Services button/One Tap flow used here doesn't redirect.
4. The resulting **Client ID** (looks like `xxxxxxxxxxxx-yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy.apps.googleusercontent.com`). This is public, safe to commit, it identifies the app requesting sign-in, it's not a secret and grants nothing by itself. Drop it into `GOOGLE_CLIENT_ID` in `app.js` (currently a `REPLACE_ME` placeholder).
   - No client secret is needed anywhere for this flow, not in this repo and not in n8n; ID-token verification only needs the token itself plus this same Client ID (to check the `aud` claim matches) and Google's public signing keys, all fetchable without any credential.
5. The actual **explicit email allowlist** (since that's the access model chosen here) isn't a GCP setting by itself, it's a list n8n needs to check the signed-in email against, maintained wherever's convenient (a sheet, an n8n variable, etc.). If Testing mode's 100-person test-user list (#2 above) is used, that list should stay in sync with whatever n8n checks, so a removed access doesn't linger as a valid sign-in that then just gets rejected downstream, or vice versa.

### What n8n needs to change

The `camo-cpq-pricing` webhook currently checks `?p=` against a fixed password. It needs to instead:

1. Read the token from the `Authorization: Bearer <idToken>` header (no more `?p=` param to check).
2. **Verify the ID token's signature** against Google's public keys (JWKS at `https://www.googleapis.com/oauth2/v3/certs`), don't trust the JWT's claims until the signature checks out. Most JWT/Google-auth libraries available in an n8n Function/Code node (e.g. `google-auth-library`'s `verifyIdToken`, or a generic JWKS-verifying JWT library) do this in one call. Reject with 401 if verification fails for any reason.
3. Confirm the token's `aud` claim equals the GCP OAuth Client ID from above, and `iss` is `https://accounts.google.com` or `accounts.google.com`, and `exp` hasn't passed. A verifying library normally checks all of this when given the expected audience; hand-rolled JWT decoding must check these explicitly.
4. Check the token's `email` claim against the maintained allowlist (see above). Reject with 401/403 if not present.
5. Only then behave exactly as it does today: return the sheet data for `sheet=products|options|packages`, same response shape as now, nothing about the JSON contract changes.
6. Because the client now sends a custom `Authorization` header instead of putting everything in the URL, this is no longer a "simple" CORS request, browsers will send a preflight `OPTIONS` request first. The webhook needs to respond to `OPTIONS` with `Access-Control-Allow-Origin`, `Access-Control-Allow-Headers: Authorization`, and `Access-Control-Allow-Methods: GET` (or however n8n's CORS handling is configured), or every pricing fetch will fail at the preflight before the actual GET is even sent.

## The `camo-cpq-pricing` endpoint

**This section describes the endpoint's original password contract. `app.js` on `main` has already switched to sending `Authorization: Bearer <googleIdToken>` instead (see "Google sign-in" above); whether n8n has actually been updated to match isn't visible from this repo. See "What n8n needs to change" above; this section needs a pass once that's confirmed.**

Request (original contract): `GET https://n8n.californiamobility.com/webhook/camo-cpq/pricing?p=<password>&sheet=<sheet>`, where `<sheet>` is one of `products`, `options`, `packages`, `taxes`, or `pricebooks` (the last two documented in their own sections above). Once n8n is migrated, the password query param goes away and the client instead sends `Authorization: Bearer <googleIdToken>`.

The n8n workflow behind this reads from a Google Sheet and can't fetch every sheet in a single request without serializing them server-side, so `app.js` makes one call per sheet, **in parallel** (`Promise.all`, see `fetchPricingData`/`fetchCatalogSheets`), rather than one combined call. Omitting `sheet` entirely returns a `200` with an empty body, it's required.

This is currently a plain GET with no custom headers, so it does not trigger a CORS preflight today, it just needs the response itself to carry `Access-Control-Allow-Origin`, which it already does. Once migrated to the `Authorization` header, this stops being true, see point 6 under "What n8n needs to change" above, preflight `OPTIONS` handling will need to be added.

On a wrong password it currently returns `401` with `{"error":{"message":"Incorrect password"}}` for any `sheet` value; the client treats both 401 and 403 (from any of the three calls) as "unauthorized" and anything else non-2xx as "service unavailable." The post-migration 401/403 body shape (for an unrecognized/unauthorized Google account) is up to whoever implements the n8n side, `app.js` doesn't read the error body at all, it shows its own fixed message either way.

### Actual response shape (verified against the live endpoint)

Each call returns only the one key matching its `sheet` value, confirmed by calling it directly, not a spec written in advance:

```json
// ?sheet=products
{
  "products": [
    {
      "row_number": 2,
      "sku": "access--flowx--180",
      "base_sku": "access--flowx",
      "name": "FlowX with 180° turn",
      "customer_description": "Access Flow X 180 Curved Stairlift. ...",
      "manufacturer_description": "Curved Stairlift.  Package price for 1 single 180º turn",
      "price_base": 16285,
      "price_kaiser": 16773.55,
      "price_regional_center": 16773.55,
      "price_travel": 16585,
      "price_pricing_tool": "",
      "cost": 9591,
      "max_discount": 500,
      "threshold": 15785,
      "photo_url": "",
      "category": "Access FlowX"
    }
  ]
}
```

```json
// ?sheet=options
{
  "options": [
    {
      "row_number": 2,
      "sku": "access--flowx--auto-folding-footrest",
      "name": "Automatic Folding Footrest",
      "customer_description": "",
      "manufacturer_description": "Automatic folding footrest",
      "price_base": 600,
      "price_kaiser": 618,
      "price_regional_center": 618,
      "price_travel": 600,
      "price_pricing_tool": "",
      "cost": 294,
      "max_discount": "$90.00",
      "threshold": 510,
      "configuration": "",
      "max_quantity": "",
      "category": "Chair Options",
      "compatible_base_product_skus": "access--flowx",
      "incompatible_option_skus": ""
    }
  ]
}
```

`configuration` and `max_quantity` are both consumed now (`app.js`, `normalizePricingData`):

- `configuration` is a comma-joined list of configuration choices, same convention as `compatible_base_product_skus`/`incompatible_option_skus` (e.g. `"Left, Right"`); empty/blank means the add-on has no configuration choice. Normalized into `configurations` (an array). When an add-on has 2+ configurations, a select appears under its card once checked (`addonExtrasHtml` in `app.js`), defaulting to the first listed choice until the user picks one (`getAddonConfiguration`).
- `max_quantity` is a plain number; blank/`0`/non-numeric all normalize to `1` (`Math.max(1, ...)` in `normalizePricingData`). When `max_quantity` is greater than 1, a quantity stepper (1 to `max_quantity`) appears under the add-on's card once checked, defaulting to 1 (`getAddonQuantity`). Quantity multiplies that add-on's price, cost, and tax everywhere: the add-on card's own displayed price, the Quote Summary line item and totals, and the `options[]` entries sent to `update-hs` (see below). Products have no quantity or configuration concept, this is add-ons only.

`?sheet=packages` returns `{"packages": [...]}`, shape documented separately below.

There is no `product_categories` / `option_categories` list anymore, the endpoint used to send these but no longer does. `app.js` derives both client-side from the `category` field on the products/options actually returned, deduped in first-seen order (`uniqueInOrder` in `normalizePricingData`). This means a category with zero products/options simply won't appear, there's no way to know about categories that exist in the sheet but have no rows.

Things that are easy to get wrong here, and did trip up earlier versions of this integration:

- The top-level keys are `products` / `options`, not `productCategories` / `addonCategories` / `addons`.
- Costs are under `cost`, not `unit_cost`. Prices are no longer under a single `price` at all, they're the `price_base`/`price_kaiser`/`price_regional_center`/`price_travel`/... pricebook columns, selected per quote by the contact's lead source or the rep's dropdown pick, see "The `pricebooks` sheet" above. `app.js` discovers which columns exist from the first row rather than hardcoding them, so nothing here needs changing when a `price_*` column is added. `max_discount` and `threshold` are present on both sheets. `max_discount` is read (see step 5 above for the `MD<sum>` code); note the two sheets format it differently, products send a bare number (`500`) while options send a currency string (`"$90.00"`), which is why it goes through `readMaxDiscount()` rather than `Number()`. `threshold` is still not read by `app.js`. **The `price_*` column names above are as given in example responses on 2026-10-05, not re-verified against the live endpoint** the way the rest of this section's shapes were, since the `?p=` dev-bypass password no longer authenticates against n8n (see "Local development" below). Both `base_price` and the original `price` are still accepted as aliases for the base column (`BASE_PRICE_KEYS`), so a column named either way still prices correctly.
- There are two description fields, `customer_description` and `manufacturer_description`. Either can be empty. For products, the app displays `manufacturer_description` (falling back to `customer_description` if that's blank); `customer_description` is kept as `customerDescription` on the normalized object for the HubSpot push, not shown in the UI. For add-ons, no description is shown at all, `customerDescription` is still kept on the normalized object for the same reason.
- **`compatible_base_product_skus` lists a product's `base_sku`, not its `sku`.** A product's own `sku` is the specific variant (e.g. `access--flowx--180`), but add-on compatibility is scoped to the `base_sku` (e.g. `access--flowx`), which is shared across all variants of that base product. Matching an add-on's compatible list against `product.sku` instead of `product.base_sku` will silently show zero compatible add-ons for every product. `app.js` normalizes this into `parentBaseSkus` and matches against `product.baseSku`.
- `compatible_base_product_skus` and `incompatible_option_skus` are comma-joined strings (e.g. `"bruno--cre-2110, bruno--cre-2110e"`, note the space after the comma), not JSON arrays. `app.js` splits and trims these into arrays (`normalizePricingData` / `splitSkuList`).
- `incompatible_option_skus` refers to full option `sku` values (not base skus), matched directly.

## Local development

`.claude/launch.json` defines a single `static-site` config (`python3 -m http.server 4173`, serving `docs/`), matching how GitHub Pages serves everything from one root. There is no build step, edit `app.js` directly and reload.

The app itself is at `http://localhost:4173/cpq/`, not the server root, opening `http://localhost:4173/` locally hits the redirect stub described above. Because the whole `docs/` tree is now one server root both locally and in production, the relative `global.css` link resolves correctly in both places, there's no longer a local/production split to work around here.

Since the `python3 -m http.server` in `.claude/launch.json` binds all interfaces, not just `localhost`, a phone on the same wifi can reach it at `http://<this computer's LAN IP>:4173/cpq/` too, useful for testing on a real device without deploying.

### Skipping Google Sign-In locally

**Status, as of 2026-08-11: the bypass currently doesn't get data.** The password in the local `dev-auth.local.js` was tried directly against `?sheet=products|options|pricebooks&p=…` and every call came back `401 {"error":{"message":"Incorrect password"}}`. Either that stored password is stale or n8n has stopped accepting `?p=` at all (which would be consistent with the Google-token verification described above having gone live, though that still isn't confirmed from this repo). Worth checking against whoever owns the n8n workflow: if `?p=` is gone for good, this whole bypass needs replacing (e.g. a dev-only allowlisted Google account, or a separate dev token) rather than just having its password updated.

Google Identity Services is registered against specific origins (see "What's needed from GCP" above, currently just `http://localhost:4173`); a phone's LAN-IP origin isn't one of them, so the Google button may not work there at all. `app.js` (see "local dev auth bypass" comment near `fetchPricingData`) can skip Google entirely on both localhost and a phone-over-LAN-IP, still loading real pricing data via the old `?p=` password:

1. Copy `dev-auth.local.js.example` to `dev-auth.local.js` (same directory), fill in the password.
2. `dev-auth.local.js` is gitignored, never committed, so the password never ships in source anyone could view on the live site.
3. This only ever activates when the page's own hostname is `localhost`/`127.0.0.1`/a private LAN address (`isLocalDevHost()`), which production never is, and only when `dev-auth.local.js` is actually present. A yellow banner appears whenever it's active, and it's logged to the console.
4. Anyone else on the same wifi who found the file's URL while the dev server is running could read the password too. Fine for a trusted home/office network during dev, not a substitute for real auth anywhere else.

## Completion forms (/forms)

**Status (2026-12-08): built, not yet tested end to end in a browser.** Reads from HubSpot (search and prefill) are live. **HubSpot writes went live 2026-12-16** (PDF, voice notes, the note, the deal's serial numbers, check payments, payment links; see "HubSpot writes" below). The customer email is still held. None of the live writes has been tried on a real record yet. **2026-12-10:** the fields and the PDF now follow California Mobility's own templates (see "PDF layout" below); the new form fields, photos and PDF are not browser tested yet (the PDF renderer was tested in Node with sample data only).

Served at `https://sales.californiamobility.com/forms/`. Online only (no offline support, per the proposal).

### Flow

1. **Sign in** with Google (hard gate, same as the CPQ). The first `lookup?fetch=ping` call is the auth check. A 401/403 mid-session (expired token) keeps the form state and shows an inline re-sign-in card.
2. **Pick a record.** `?type=deal&id=<id>` or `?type=ticket&id=<id>` loads it directly; this is the link to put on the HubSpot record, e.g. `https://sales.californiamobility.com/forms/?type=deal&id=123`. Without params: a Deal/Ticket toggle and a debounced search. A deal opens **Install Completed**, a ticket opens **Service Completed** (`FORM_FOR_RECORD_TYPE` in `app.js`).
3. **Fill in.** Fields prefill from the record, its first associated contact and company, `$today` and `$user`; all editable. Required fields are checked before review. Work in progress is saved to `localStorage` per record (`forms-draft:<type>:<id>`) and cleared after submit.
4. **Notes.** Two notes (`NOTE_KINDS` in `app.js`, added 2026-12-10), shown as a two-tab strip in one Notes panel so only one text box is open at a time on a phone. A dot on a tab means that note has something in it; a pulsing red dot means it's recording, a spinner means it's transcribing.
   - `tech`, **Technician notes for the customer** (tab "For customer"): on the customer's copy.
   - `internal`, **Internal notes**: team only, never on the PDF or the customer email; only on the HubSpot note, marked internal. The tab has a lock icon and the panel a "Team only" badge.
   Each note has its own text and its own voice note (`state.notes[kind]`, `state.voices[kind]`): mic button (`MediaRecorder`, webm/opus with mp4 fallback for iOS Safari, capped at 10 minutes), live level meter, Stop / Restart / Cancel. There's one mic, so only one note records at a time (`recordingKind`); the others' record buttons are disabled meanwhile. On stop the audio goes to `transcribe` (with `note_type` = the kind); the AI summary is written into that note's box below anything already typed (`placeSummaryInNotes(kind, ...)`), the transcript shows under the recording. Re-recording swaps the old summary, deleting removes it, but only while it's still in the box word for word. Drafts keep `notes` and `voices` per kind; older single-note drafts load into `tech`. A third "Customer comments" note (`customer`) existed briefly on 2026-12-10 and was dropped; any draft text from it is folded into `tech`. Recording and transcription were confirmed working on the live site on 2026-12-08 with the single note (one desktop test; iPhone not yet tried); the two-note version is not browser tested yet.
5. **Review and sign.** A preview of the unsigned PDF (see "Review page PDF preview" below), signature canvas (pointer events, own code, no library), printed name of the person signing, their relationship to the customer if they aren't the customer (`state.signerRelationship`, printed on the PDF and sent as `signer_relationship`), and an optional "Email a copy to the customer" checkbox.
6. **Confirm.** Builds the PDF in the browser (`buildPdf()` in `app.js` hands plain data to `CamoPdf.build()` in `pdf.js`, see "PDF layout"), **downloads it first**, then POSTs it to `submit`. The done screen shows the dry-run notice, the files and the HubSpot note that would have been written, plus an "Open the deal/service ticket in HubSpot" button (`hubspotRecordUrl()` in `app.js`: the CPQ's portal URL `app-na2.hubspot.com/contacts/4185119/record/`, object type `0-3` for deals and `0-5` for tickets; the ticket link is untested).

**Payment** (install form, `payment` field type, added 2026-12-16, required): the last panel on the form, after Notes (its section has `afterNotes: true` in `fields.js`; `fillHtml()` renders such sections after `notesHtml()` via `sectionHtml()`); on the review page it is listed after the internal notes. radio choices from `PAYMENT_METHODS` in `app.js`: Credit card, ACH (bank transfer), Check, Payment coming later. The value is `{ method, check_amount, check_number, link }` (`normalizePayment()`), kept in the draft like any field. It is not on the PDF; the review page lists it under the preview with a "Not on the PDF" badge, and it goes in the submit payload as `payment` (see the submit contract) and in the HubSpot note.
- **Card or ACH**: picking one calls `POST camo-forms/payment-link` with `action=create` right away (`paymentLinkRequest()`, the user chose "on selection"). n8n makes a one-time HubSpot payment link for the deal's **Amount Outstanding** (`amount_outstanding`, a deal property the user created 2026-12-16 with `amount` and `amount_paid`). One link takes both card and ACH (the customer picks at checkout, by request), so switching between card and ACH keeps the link. The field shows the amount, "Open the payment page" (new tab; `paymentPageUrl()` adds `?email=<customer email>` so HubSpot's checkout fills in the email, which works only on the link's own `/payments/<slug>` URL, not the `/payments/purchase/hscs_...` page it redirects to; tested 2026-12-16), and turns green once the link has a completed purchase. There's no "Check if paid" button any more (removed 2026-12-16, by request): while an unpaid link is showing on the fill or review step, a background timer (`PAY_POLL_MS`, 5 seconds) calls `action=status` quietly (`paymentLinkRequest("status", { quiet: true })`: no spinner, errors ignored, re-render only if the link changed). It pauses while the tab is hidden, offline, or another payment-link call is running. Errors show with "Try again"; no Amount Outstanding, $0, or under $50 (HubSpot's minimum, same rule as the deposit link) say so instead of making a link. Review is blocked until card/ACH has a link.
- **Check**: an "only if you have the check in hand, otherwise choose Payment coming later" notice (the "Payment coming later" words are a link-style button, `pick-payment-later`, that selects that option), a required check amount (`parseMoney()`, the deal's Amount Outstanding shown under it as a hint, not prefilled) and an optional check number. On submit n8n records it as a HubSpot payment on the deal (see "HubSpot writes").
- **Switching to Check or Payment coming later keeps the link** (changed 2026-12-16, by request): it stays in the field's value, so switching back to card or ACH brings back the same link and URL. Submit deletes it if the final choice is check or later and it has no completed purchase (`hs_get_link` / `hs_delete_link` in `camo forms submit`). Until submit the link still works, so a customer with the page open could pay it while a check is being recorded (accepted trade-off). The n8n `action=cancel` still exists but the form no longer sends it. A paid link is never deleted or replaced.
- On opening a deal the form calls `action=status`, which returns the Amount Outstanding and whether a link from the draft is paid or still for the current amount; a link for an old amount is dropped and the field offers "Make the payment link".
- `state.payLink` holds the call in flight (`busy`), its error or message, and the outstanding amount; `payLinkSeq` drops an answer that arrives after the record changed or a newer call started.
- Not tested in a browser or against a real deal yet. Unverified: the shape of HubSpot's GET payment link response (`id`, `paymentLinkUrl`, `completedPurchaseCount` are what the deposit workflow already relies on).

**Photos** (install form, `photos` field type, changed 2026-12-16): **picked from the deal's CompanyCam project, never uploaded in the form.** The project is the deal's HubSpot property "Eval Photos Link" (`eval_photos_link`, e.g. `https://app.companycam.com/projects/120892722`; `companyCamProject()` in `app.js` takes the number and only accepts a `companycam.com/projects/<id>` link). The field shows a notice ("Photos can't be uploaded here. Upload them to the CompanyCam project first..."), an "Open the CompanyCam project" link (new tab), a "Refresh photos" button (`loadCompanyCamPhotos()`, for a photo uploaded after the list loaded), and the project's photos newest first as tappable tiles (`photosFieldHtml()`). Up to 4 can be picked; a numbered badge shows the PDF order (pick order). Picking one fetches its full-size image through the lookup workflow (`fetchPhotoData()`, `fetch=photo`, which takes the deal id) and shrinks it to 1600px JPEG (`shrinkPhoto()`); the download runs in the background (`photoLoads` in `app.js`): the tile shows as picked at once with no loading indicator (by request), and a red border with Retry if it failed. Only "Review and sign" waits for downloads still in flight (`goToReview()`, button shows "Getting the photos ready…", `state.preparingPhotos`); a failed photo blocks review until it's retried or unpicked (`fieldError()`). Tiles are square. `state.companyCam` is the project list, `state.photos[key]` the picked ones (`{ id, thumb, dataUrl, status, error }`). The draft keeps the picked ids and thumbnails (`photos` in the draft), and `openRecord()` re-fetches their images, so picked photos survive a reload now and leaving the form no longer warns about losing them. A picked photo no longer in the project list still shows (first) so it can be unpicked. With no Eval Photos Link the field says so and nothing can be picked. Only ready photos go in the PDF (`readyPhotos()`); the payload still only carries the count. `photoEpoch` drops a list or photo that arrives after the record changed. **Not tested yet in a browser; the n8n side is tested and published (see the lookup contract below). The form change goes live once the site is pushed.** The PDF logo is fetched once at page load (`loadLogoBytes()`), and again at PDF time if that failed.

### Files

| File | Purpose |
|---|---|
| `docs/forms/index.html` | Shell. Links `../globals/global.css`, then `../cpq/styles.css` (reused for the header, cards, inputs and buttons), then `./styles.css`. Loads GIS, `../globals/google-auth.js`, `vendor/pdf-lib.min.js`, `fields.js`, `pdf.js`, `app.js` |
| `docs/forms/fields.js` | `window.FORM_DEFS` (the fields), `window.FORM_COMPANY` (service phone, footer, acknowledgment wording) and `window.FORM_WARRANTY` (warranty components, default terms, exclusions) |
| `docs/forms/pdf.js` | `window.CamoPdf.build(data)`, the PDF layout. Reads only the data it's given, never `app.js` state |
| `docs/forms/app.js` | Flow, API calls, voice notes, photos, signature pad, submit. Same pattern as the CPQ: one `state`, full `render()`, `data-action` delegation, focus restore |
| `docs/forms/styles.css` | Forms-only styles |
| `docs/forms/assets/california-mobility-logo.png` | The PDF header logo, a 900px copy of the site header logo (transparent PNG). If it fails to load the PDF falls back to a text header |
| `docs/forms/vendor/pdf-lib.min.js` | pdf-lib 1.17.1, MIT, vendored |
| `docs/forms/vendor/pdfjs/` | pdfjs-dist 6.5.438 legacy build (`pdf.min.mjs`, `pdf.worker.min.mjs`, `LICENSE`), vendored; renders the review page's PDF preview, see "Review page PDF preview" |

Note the dependency on `../cpq/styles.css`: a CPQ style change can change the forms too.

### Review page PDF preview

Since 2026-12-10 the review page shows the customer's copy itself instead of a list of fields: `buildPreview()` in `app.js` builds the PDF with `buildPdf(null)` (same layout as the real one, no signature image, no signed date or signer name), then PDF.js draws each page to a PNG shown as an `<img>` (images, not canvases, because `render()` replaces `#app`). Pages appear one by one as they're drawn; only `#pdf-preview-slot` is updated (`syncPreviewDom()`), never the whole review page, so a signature in progress isn't interrupted. The review step widens `.app-main` (`.app-main--review`) so the preview box is up to 1000px wide; pages are drawn at the shown width times `devicePixelRatio`, capped at 2000px (`previewDrawWidth()`). Internal notes aren't on the PDF, so they're listed under the preview with a "Team only" badge. "Open full size" opens the unsigned PDF in a new tab. The preview is rebuilt each time the review page opens and cleared on "Edit the form", record change and "Start another". The signed PDF is still built fresh on confirm.

- PDF.js is vendored in `docs/forms/vendor/pdfjs/` (`pdf.min.mjs`, `pdf.worker.min.mjs`, `LICENSE`): pdfjs-dist 6.5.438, Apache-2.0, the **legacy** build so older iPadOS Safari works. About 1.8 MB, loaded with `import()` only when the review page first opens.
- No iframe on purpose: the techs mostly use iPads, and Safari's inline PDF display in a frame isn't reliable.
- `page.render()` is given both `canvas` and `canvasContext`, which keeps drawing on the main thread; without `canvasContext` PDF.js 6 may hand the canvas to its worker, and then `toBlob()` can't read it.
- The PDF uses pdf-lib's standard Helvetica (not embedded); PDF.js draws it with the device's own Helvetica (built into iPadOS). PDF.js's `standard_fonts` folder is not vendored.
- PDF.js 6 frees a document through its loading task (`loadingTask.destroy()`); the document object has no `destroy()` any more.
- Tested 2026-12-10 on localhost in the desktop app's Chromium browser pane, at desktop and iPad (768px) widths: a test deal's 4-page install PDF rendered (at 1000px wide and 2x density: first page shown after about 0.4 s, all four by about 2.2 s, the warranty page being the slowest), sign-off left blank, internal note listed below, "Edit the form" and back rebuilt it. Not yet tried on a real iPad. Unverified: that GitHub Pages serves `.mjs` with a JavaScript MIME type (module loading needs it; the local Python server does).

### Local dev auth bypass

Same as the CPQ's (see its "local dev auth bypass" section): on `localhost`/`127.0.0.1`/a private LAN address, `docs/forms/app.js` loads the CPQ's gitignored `../cpq/dev-auth.local.js` (one password file for both apps) and, if it defines a password, skips Google entirely. Every API call then sends `?p=<password>` and no `Authorization` header. The `google_auth` node in all three camo-forms workflows accepts that password only when the request's Origin contains `localhost` or `10.88.111` (same gate as `fetch pricing data`'s `if_authed`), and returns `chris.becher@profitpad.com` / "Local dev" as the identity, so `ping` and the submit note's "Completed by" still have an email. The orange banner shows while it's active. Keep `DEV_PASSWORD` in those three nodes in step with `fetch pricing data`. The three forms webhooks only allow CORS from `https://sales.californiamobility.com`, `http://localhost:4173` and `http://localhost` (port 80, e.g. `http://localhost/camo-cpq/docs/forms/`, added 2026-12-10). Any other local origin, including a phone on a LAN IP, fails as "Could not reach the forms service" until it is added to each webhook's `allowedOrigins`.

### `fields.js` format

`FORM_DEFS.install` / `FORM_DEFS.service` = `{ title, recordType: "deal"|"ticket", sections: [{ title, fields: [...] }] }`. A field is `{ key, label, type, options, required, prefill, half, placeholder, max }`. The comment at the top of `fields.js` is the full reference; in short:

- `type`: `text`, `textarea`, `date`, `select`, `checklist`, `tel`, `email`, `number`, `photos`. `date` fields use the CPQ's Flatpickr calendar (`../cpq/vendor/flatpickr.*`, on-brand overrides in `../cpq/styles.css`), mounted by `mountDatePickers()` in `app.js` after every render, same pattern as the CPQ's expiration date; the stored value stays `Y-m-d`.
- `options`: for `select` (strings) and `checklist` (strings, or `{ label, detail, pdfLabel }`: `detail` is the small print under the item, `pdfLabel` replaces the label on the PDF). Option text may use `{atServicePhone}`, `{warrantyPage}`, `{signoffPage}`; `pdf.js` fills in the real page numbers, the form says "the warranty page". Ticked values are stored by `label` (`optionLabel()` in `app.js`).
- `prefill`: `"record.<prop>"`, `"contact.<prop>"`, `"company.<prop>"`, `"$today"`, `"$user"`, `"$product"` (the deal's `stairlift_model` with `_` as spaces), `"$manufacturer"` (from `FORM_MANUFACTURER_KEYWORDS` in `fields.js`, Flow X and HomeGlide are "Access BDD"; otherwise the product name's first word), `"$warrantyTerm:<component>"` (from `FORM_WARRANTY.termsByManufacturer[manufacturer]`), or an array of those joined with a space. A HubSpot property used here must also be requested in the lookup workflow's `build_record` node.
- `half`: half width at 640px and up.
- **Several stairlifts on one install (added 2026-12-16).** The install form's Product, Manufacturer, Serial numbers and Stairlift type fields were replaced by one `units` field (type `units`, prefill `$units`): a card per stairlift with those four inputs (serial is per unit), "Add another stairlift" (copies the last unit minus its serial) and Remove. `unitsPrefill()` in `app.js` makes one unit per stairlift line item on the deal (quantity 2 = two units; stairlift lines are the ones `FORM_REMOTES.stairliftSku` matches, same as the remotes count), named after the line item, with manufacturer and type from that name. **When the deal has stairlift line items, its `stairlift_model` dropdown is ignored**; with none, one unit comes from the dropdown as before. The deal's `serial_numbers` go one per unit when the counts match, else all on the first unit. The warranty term prefill uses the first unit's manufacturer. `pdfValues()` hands `pdf.js` the list as `values.units` plus joined `product`/`manufacturer`/`serial_numbers`/`stairlift_type`; with 2+ units the PDF shows a row per stairlift (product, serial, type) on the report page, a row per stairlift on the warranty summary, ticks every type present in "Stairlift type", says "Products (N stairlifts)" on the cover, and lists them in one box on the sign-off page so the signature still fits (checked in Node with 3 units: 4 pages). One unit looks exactly as before. The submit payload's `units` field carries the array as `value` plus a readable `text` (one line per unit); the `prepare` node in `camo forms submit` reads only that field out of `fields` (published 2026-12-16): it adds a "Stairlift" / "Stairlifts (N)" paragraph to the HubSpot note after the signed-by line, one line per unit ("1. Bruno Elan SRE 3050, Bruno, Straight, serial A1"). Payloads with no `units` field (service form) get no such paragraph. Every other field value is still only in the PDF. Checked in Node with sample payloads, not yet through a real submit (it shows in the done screen's dry-run note preview). Install drafts saved before this keep a hand-edited single product as unit 1 (`migrateDraftUnits()`), unless the deal now lists 2+ stairlifts. The service form is unchanged (still single product fields). Not browser tested yet.
- **Keys matter for the PDF.** `pdf.js` places fields by key (the list is at the top of `fields.js`: `customer_name`, `street`/`city`/`state`/`zip`, `product`, `manufacturer`, `serial_numbers`, `job_date`, `technician`, `warranty_*`, and per form `stairlift_type`, `remotes_provided`, `install_verification`, `customer_checklist` or `warranty_start`, `warranty_coverage`, `reported_issue`, `cause`, `work_performed`, `result`, `follow_up`, `unit_status`). A new key shows on the form, the review page and in the payload but not on the PDF until `pdf.js` places it. Drafts saved before 2026-12-10 used other keys (`install_street`, `install_date`...); `migrateDraftValues()` in `app.js` maps the renamed ones (`DRAFT_KEY_RENAMES`) and moves values with no field any more (customer comments, rail length, parts used, outcome) into the technician notes. Old checklist ticks don't carry over. On restore, a blank draft value never replaces a non-blank prefill, so a draft saved before a prefill existed (or before the HubSpot value was filled in) still picks it up. Since 2026-12-16 drafts also store the prefill they were saved with (`prefill`), and a draft value still equal to it counts as untouched, so the current prefill replaces it (e.g. "Remotes provided" after the counting rule or the deal's line items change). Values the tech edited are kept. Drafts saved before this have no `prefill` and keep every value, which is why a deal opened under the old remotes rule kept showing 4 instead of 8.

### PDF layout

Matches California Mobility's **Private** "Installation Package" and "Service Package" templates (received 2026-12-10 as fillable PDFs; the originals are not in the repo). The layout follows those templates (dark header band with the logo, page title and "Install | <date>", labeled fill-in boxes, label tables, check boxes, signature lines, and a footer with "California Mobility Inc. | www.camobility.com | Retain for warranty and service records." and "Page N of M"). The **colours, rounded corners and type weights come from the quote customers download from the CPQ** (HubSpot quote template "Camo CPQ Bold", `camo-quote-bold.css`; a local copy is under `~/Desktop/python/_profitpad/camo/hs_design_manager/camo-quotes-theme/`), restyled 2026-12-10: the quote's brand-to-gold bar under the header band, boxes in `#f4f9fb` with `#cfe3ea` borders and 6pt rounded corners, uppercase bold grey `#7c8a94` labels, table headers `#eaf6fa` with `#4a9ab8` text, section headings in bold `#1a1a1a` over a brand-colour rule, ticked boxes filled with the brand colour. Helvetica throughout, which is the quote's font too (it sets Arial, Helvetica). The palette is the `C` object in `render()` in `pdf.js`. Note: poppler's `pdftoppm` draws Helvetica-Bold as regular on this Mac; `sips -s format png page.pdf` (CoreGraphics, like Preview; one page per file, split with `pdfseparate`) shows the real weights.

- **Install** (5 pages): 1 Installation package (service type, copy: both Customer and California Mobility ticked since one file serves both, customer and installation boxes, package contents checklist with real page numbers, your CMI contact), 2 Installation report (job details, stairlift type, remotes, installation notes, verification checklist; its last line, "Customer trained... (see page 4)", isn't on the form, it's ticked when every `customer_checklist` item is, via the field's `pdfSummary`. On the form both checklists share one "Verification & customer review" section), 3 Warranty coverage, 4 Customer sign-off (8-item checklist with small print, acknowledgment, product/serial/date/address, "sign-off obtained: Yes", signature, date, printed name, relationship), 5 Photo documentation (2 by 2; the page and its contents row are left out when there are no photos).
- Warranty coverage page (both forms): summary, coverage table, exclusions. The manufacturer warranty registration box and the "How to make a warranty claim" section were removed 2026-12-16 by request, along with the forms' `warranty_registration`/`warranty_confirmation` fields and `FORM_WARRANTY.claimNote`.
- **Service** (4 pages): 1 Service package, 2 Service report (job details, warranty coverage tick boxes, reported issue / cause / work performed / result / follow-up, then the customer-facing notes as extra rows, unit status), 3 Warranty coverage, 4 Customer sign-off (the service summary repeated, unit status, acknowledgment, future-service line, signature).
- **Warranty page**: manufacturer, product, serial, warranty start (install: the install date; service: the original installation date field), registration (Registered by CMI / Customer to register, confirmation #), and a coverage table of `FORM_WARRANTY.components`. Each term is typed as years or "Lifetime"; covered-through is start + term minus one day and status is Active or Expired as of the job date (`coverage()` in `pdf.js`). Exclusions and claim wording come from `FORM_WARRANTY`.
- **Notes**: only customer-facing `NOTE_KINDS` go on the PDF (install: in the "Installation notes" row; service: extra rows in the work table). Internal notes never do.
- **Long text**: a box or section that doesn't fit continues on a "<title> (continued)" page; a single row taller than a page is split into "(cont.)" chunks. `build()` renders once, and if a continuation page moved the warranty or sign-off page, renders again so every "see page N" and the contents page numbers are right.
- **Left out on purpose**: the invoice page (by request, for now), and the Kaiser templates entirely (see "PHI" below).
- **Differences from the templates**: the quote's colours and rounded corners (the layout is the templates'), and Helvetica (the quote's font) instead of the templates' Poppins. The "[phone number]" placeholders print nothing until `FORM_COMPANY.servicePhone` is set, and the sentences around it drop "at <phone>". The template's Manufacturer dropdown is a text field prefilled from the deal.
- **Testing without a browser**: load `vendor/pdf-lib.min.js`, `fields.js` and `pdf.js` in Node with `global.window = global` and call `CamoPdf.build()` with sample data; `Blob` needs a stub. `pdftoppm -png` renders the result to images.

### PHI

The Kaiser templates are patient records for Kaiser Permanente billing: patient name, Kaiser MRN / member ID, referral or authorization number, date of service, HCPCS code / CMS-1500, the patient's address, and the Kaiser-issued referral attached. **As of 2026-12-10 the decision is to collect no PHI in the forms**, so none of the Kaiser-only fields exist and only the Private layouts are built. Things to keep in mind:

- On a Kaiser job, even the Private fields (name, address, phone, date of service, signature, photos of the home) are PHI, because they're tied to a Kaiser patient's care. Whether that's also true for private-pay customers depends on whether California Mobility is a HIPAA covered entity; that's their compliance call, not settled here.
- Voice notes and their transcripts (sent to Gemini) can capture health details a customer mentions. The deal's `pricebook` (`price_kaiser`) and the contact's `lead_source` already mark Kaiser jobs in HubSpot.
- Before adding Kaiser fields: confirm with California Mobility whether HubSpot, n8n, Gemini and the email sender are covered by a BAA, and where Kaiser packages should be stored.

### n8n workflows (camo instance, all published 2026-12-08)

All three start with the same `google_auth` Code node as `fetch pricing data` (JWKS + RS256, `aud`/`iss`/`exp`, email allowlist) and answer 401 with `{ error: { message } }` when it fails (403 cases also come back as 401). **Each has its own `ALLOWED_EMAILS` list, seeded with the CPQ list; keep the three in step and add the installers and techs.** CORS allows `https://sales.californiamobility.com`, `http://localhost:4173` and `http://localhost`. Each ends with the usual `record_tasks` usage ping. Successful executions are not saved (`saveDataSuccessExecution: none`) because they carry customer details.

| Workflow | ID | Endpoint |
|---|---|---|
| camo forms lookup | `Xqyw4c7ftYQqgdyP` | `GET /webhook/camo-forms/lookup` |
| camo forms transcribe | `RxOfppMzFBLgwZct` | `POST /webhook/camo-forms/transcribe` |
| camo forms submit | `UNjKWgeycqMUpx5g` | `POST /webhook/camo-forms/submit` |
| camo forms payment link | `vVmEBj76TVYhbDYn` | `POST /webhook/camo-forms/payment-link` (created and published 2026-12-16, live) |

Contracts:

- `lookup?fetch=ping` returns `{ ok, email }`.
- `lookup?fetch=search&type=deal|ticket&search=<term>` returns `{ results: [{ id, name, subtitle }] }` (deal name or ticket subject `CONTAINS_TOKEN`, plus an id match for an all-digit term; 20 max for deals). **Tickets also match by associated name (2026-12-16):** `build_search` also searches contacts, companies ("customer") and deals by name (HubSpot `query`, 20 each), `is_ticket` sends ticket searches through `build_assoc` → `hs_assoc` (v4 association batch reads to tickets) → `build_ticket_read` → `hs_ticket_read` (ticket batch read, 50 max), and `format_search` lists subject/id matches first, then associated tickets newest first with a subtitle saying what matched ("Contact: Jane Smith · Opened Dec 1, 2026"), 30 max. Published 2026-12-16. Tested in n8n with pinned (simulated) HubSpot responses only, not against live HubSpot data or in the browser. The ticket search box placeholder says "Search by subject, customer, contact, deal or ticket ID…".
- `lookup?fetch=record&type=deal|ticket&id=<id>` returns `{ record: { id, type, properties } | null, contact, company, line_items, owner }` (first associated contact and company; contact zip prefers the custom `leadin_zip_code_...` property like the CPQ). `line_items` (added 2026-12-10, `hs_get_line_items` node) is deals only: `[{ sku, name, quantity }]`, `[]` when the deal has none, `null` for tickets or when they couldn't be read. The install form's "Remotes provided" prefills from it (`$remotes`, `remotesFromLineItems()`): `FORM_REMOTES_INCLUDED` (2, in `fields.js`; every Bruno and Access BDD stairlift comes with 2, confirmed with Dominic 2026-12-16) per stairlift line (quantity counted), plus add-on remote lines, each worth the number its name starts with times its quantity ("2 Keyed Remote Controls" x2 = 4). So 2 SRE 5000s plus "2 Keyed Remote Controls" x2 is 8. Stairlift lines are recognized by SKU and remote lines by name, both configured in `FORM_REMOTES` in `fields.js` (names, not SKUs, because "Remote Wall Mounting Kit" SKUs also contain "remote"). With no line items, or none recognized as a stairlift, it counts one stairlift, so 2. Most older deals have no line items; only deals pushed from the CPQ do. The deal request also asks for `serial_numbers` (HubSpot "Serial Numbers", multi-line text, group `service_related`), which prefills the install form's "Serial numbers" field (key `serial_numbers` on both forms, the PDF and the submit payload; drafts saved with the old `serial_number` key are migrated); line breaks become ", " since the field is one line. The service form's field has the same label but no prefill, since tickets don't carry that property.
- `owner` (added 2026-12-16, `hs_get_owner` node, deals and tickets): the record's HubSpot owner `{ id, name, email }` from `hubspot_owner_id` via `GET /crm/v3/owners/{id}`, `null` when the record has none or it couldn't be read. The PDF cover's "Your California Mobility contact" (CMI contact, Phone / email) shows it (`state.owner`, `pdfContact()` in `app.js`, `data.contact` in `pdf.js`), falling back to the signed-in tech when it's `null`. The sign-off's "completed by" and the submit payload's `tech_name`/`tech_email` stay the signed-in tech. Owners have no phone in HubSpot, so that box shows the email only. Published 2026-12-16. Unverified: whether the `hs_camo-n8n` private app has the owners read scope (`crm.objects.owners.read`); without it the owner comes back `null` and the cover falls back to the tech.
- CompanyCam photos (added 2026-12-16, **published 2026-12-16**; the same version also adds `eval_photos_link` to the deal record request). Both calls take the **deal id**, not the project: `cc_read_deal` reads the deal's `pipeline` and `eval_photos_link`, and `cc_auth` (Code node) takes the project number from the link and picks the CompanyCam API token by pipeline, the same rule as the project-creation workflow "HS Deal Name Changed → Create/Update CompanyCam Project" (`jYD1vRH75ZO25Yrz`, its `mappings1` node): pipeline `default` uses one CompanyCam account, every other pipeline the other. **The two tokens live only in that Code node (and in the creation workflow), never in this repo; keep them in step with the creation workflow if either changes.** The "CompanyCam Homelifts" n8n credential is not used (it answered Unauthorized). `is_photo_list` then splits the two calls:
  - `lookup?fetch=photos&id=<dealId>` returns `{ photos: [{ id, thumb, captured_at, creator }], error }`. `cc_list_photos`: `GET https://api.companycam.com/v2/projects/{project}/photos`, `per_page=100`, up to 10 pages. `format_photos` takes the `thumbnail` URI (250px), skips photos whose `processing_status` is `processing_error`, sorts newest first (`captured_at` is Unix seconds). An empty project gives `{ photos: [], error: null }`; a deal with no link, or a CompanyCam error body, gives an `error` message.
  - `lookup?fetch=photo&id=<dealId>&photo=<photoId>` returns `{ id, dataUrl, error }`. `cc_get_photo` reads `GET /v2/photos/{id}`, `pick_photo_url` refuses a photo whose `project_id` isn't the deal's project and takes the image URL only from CompanyCam's answer, preferring the `original` URI (CompanyCam's `web` size is only 400px, too small for the PDF; the original is capped at 4032px), `cc_download_photo` downloads it with no auth header (`img.companycam.com` CDN links), `format_photo` makes the data URL. Failures come back as `{ dataUrl: null, error }` via `photo_error`.
  - Tested 2026-12-16 with manual runs (dev bypass): deal "Test Karrie - HomeGlide" (`382420123382`, pipeline `default`, project 120892722) listed its one photo and `fetch=photo` returned it as a 93 KB JPEG data URL; deal `382682697404` (empty project) returned an empty list. Not tested: a deal on a non-default pipeline (the other token), a project with more than 100 photos (pagination), and the form itself in a browser (including whether the thumbnails load in an `<img>`; they're plain CDN links, so they should).
- `transcribe`: multipart `audio` (+ `form_type`, and `note_type` = `tech|internal`, which the workflow doesn't use yet; its prompt is still written for technician notes; plus spelling hints added 2026-12-16: `contact_first_name`, `contact_last_name` and `line_item_names` (JSON array of the deal's unique line item names, empty for tickets), which `restore_audio` turns into a `context_hint` "SPELLING LIST" in the Gemini prompt, used only to spell words the speaker actually says. The first version leaked the customer name and line items into a summary of a note that never mentioned them, so on 2026-12-16 the hint was reframed as not being information about the note, and the summary is told to contain only what is in the transcript, adding no names, products, work or follow-up status that weren't said (published; not yet re-checked on a real note), returns `{ transcript, summary }`. Uses Gemini (`models/gemini-flash-lite-latest`, switched from `gemini-flash-latest` on 2026-12-16 to speed it up; not yet timed or quality-checked on real notes, switch back in the `gemini_transcribe` node if transcripts get worse) via the **`profitpad gemini`** credential. The forms app records at `audioBitsPerSecond: 32000` (2026-12-16) so the upload is small on a phone.
- `submit`: multipart `pdf`, one optional `audio_<kind>` per recorded note (`audio_tech`, `audio_internal`), and `payload` (JSON: form_type, form_title, record_type, record_id, record_name, contact_id, fields, `notes_sections: [{ key, label, customer_facing, text, voice_summary, voice_transcript, has_recording, audio_field }]`, notes (all notes as one labeled string, for reference), has_recording, signer_name, signed_at, signed_at_display, tech_name, tech_email, email_customer, customer_email, pdf_file_name, and `payment` on the install form: `{ method, method_label, summary, check_amount, check_number, link_id, link_url, link_amount, link_paid, outstanding }`, null on the service form). Since writes went live (2026-12-16) it answers after the HubSpot writes with `{ dry_run: false, files, pdf_saved, note_saved, recordings_failed, deal_updated, payment: { recorded, message } | null, email_held }`; the done screen lists anything that failed. With `WRITES_ENABLED = false` it still returns the old `{ dry_run, note_preview, files, would_email }`. The note's "Completed by" email comes from the verified token, not the payload. `prepare` still accepts the old single-note payload (`notes` + `audio`).
- Voice notes in HubSpot (built 2026-12-10, held with the other writes): `prepare` writes each note section into the note HTML with a `[[recording:<kind>]]` token, `split_recordings` makes one item per recording, `if_has_recordings` skips the upload when there are none, `hs_upload_recording` uploads each to HubSpot Files (`/completion-forms/recordings`, PRIVATE), and `build_note` swaps each token for a "Listen to the voice note" link to that file (or a "could not be saved" line if its upload failed) and sets `hs_attachment_ids` to the PDF plus every recording, so they're also attached to the note. `build_response` shows a placeholder where each link goes in the dry run. Published 2026-12-10. Unverified: whether a PRIVATE file's `url` opens for HubSpot users from the note link (the attachments are the fallback).

### HubSpot writes (live since 2026-12-16)

Turned on by request on 2026-12-16 ("both the PDFs themselves and the property updates"). In `camo forms submit`: `WRITES_ENABLED = true` in `prepare`, and `hs_upload_pdf`, `hs_upload_recording` and `hs_create_note` are enabled (`hs_upload_pdf` and `hs_create_note` continue on error so one failure doesn't lose the rest). After the note, in order:
- `if_deal_updates` / `hs_update_deal`: install form only, writes the stairlifts' serial numbers (one per line, from the `units` field) to the deal's `serial_numbers`. The only deal property the form writes; manufacturer, type, install date and technician have no deal property.
- `if_check_payment` / `hs_create_check_payment`: a check in hand becomes a HubSpot payment, `POST /crm/objects/2026-09/commerce_payments` with `hs_initial_amount`, `hs_initiated_date` (signed time), `hs_payment_method_type: check`, `hs_latest_status: succeeded`, `hs_currency_code: USD`, `hs_internal_comment` (check number, amount, who collected it), associated to the deal with type `391` (from HubSpot's Payments API guide). It doesn't write `amount_paid` or `amount_outstanding` itself: HubSpot rolls those up from the deal's payments automatically (confirmed by the user 2026-12-16), so the check payment and any payment-link payment update them.
- `if_cancel_link` / `hs_get_link` / `if_link_unpaid` / `hs_delete_link`: deletes the form's payment link when the final choice was check or later and it has no completed purchase.
- `build_response` (moved after all of the above, so the form now waits for the writes) reports what saved.

Still held: **the customer email**. `EMAIL_ENABLED = false` in `prepare` gates `if_email_customer`, and `send_customer_email` stays disabled, because it uses the `chris_gmail` SMTP credential with a placeholder from address; it needs California Mobility's own sender. The done screen tells the tech no email was sent.

**First real submit, 2026-12-16** (deal `335881108161`, by the user): the note saved on the deal with both note sections and transcripts, and the check became a $1,000 payment on the deal. **The PDF and both voice recordings failed to upload.** Cause, confirmed with a temporary probe workflow (archived): the `hs_camo-n8n` private app token is missing HubSpot's Files scopes (HubSpot answered `403 MISSING_SCOPES`, asking for `files.ui_hidden.read` on a read; uploads need the `files` scope too). **Fixed 2026-12-16:** the user added the Files scopes. A second probe (archived) then read files (200) and uploaded a PRIVATE file to `/completion-forms` (201), the same request `hs_upload_pdf` makes; the same token is used, so no credential change was needed. Deleting a file still fails (needs `files.ui_hidden.write`), which the form never does; the probe's `/completion-forms/scope-probe.txt` (id `448542068454`) is left there, safe to delete by hand. Nothing in the workflow changed. A full form submit with the PDF and recordings hasn't been re-run yet.

Unverified (check on the next real submit):
- **Note to ticket association** (`228` in `prepare`). Note to deal (`214`) works.
- **Tickets scope** of `hs_camo-n8n` (service form not submitted yet). Commerce payments write works.
- Whether a PRIVATE file's link opens from the note (attachments are the fallback).
- **Gemini key**: `profitpad gemini` is ProfitPad's key, not California Mobility's. The proposal bills transcription to the client, so they may need their own key before go-live.

### Not done yet

- Browser test end to end (sign in, search a deal and a ticket, prefill, voice note, payment link, check, sign, PDF, the live HubSpot writes) and a CPQ regression check after the sign-in extraction. Use a test deal: card/ACH creates a real, payable HubSpot link, and a check creates a real payment record.
- Customer email sender (see "HubSpot writes").
- Data the templates need that nothing supplies yet (gap review of 2026-12-10): the CMI **service phone** (`FORM_COMPANY.servicePhone`), **warranty terms per manufacturer** (`FORM_WARRANTY.termsByManufacturer`), and on the HubSpot side the **serial number, manufacturer, stairlift type, install date and technician** (no such deal or ticket properties are used by any readable camo workflow, so the tech types them and they only live in the PDF). A service ticket also has no product, serial or original install date to prefill from unless it's linked to the install deal. The lookup workflow could prefill the address from the deal's `install_address` instead of the contact, but that's not done.
- Kaiser packages (see "PHI").
- Add the "Open completion form" link to the HubSpot deal and ticket records.
- CompanyCam photo picker: browser test picking, refresh, reload and the PDF photo page, and try a deal on a non-default pipeline.

## Pricing KB (n8n)

An n8n workflow writes a Markdown knowledge base article from the Camo CPQ Products sheet, meant as a source for other AIs: price books, packages, products and options, with prices per active price book and max discounts (labeled reference only: the agent reading it never offers discounts). It is not part of the web app.

- Workflow: "camo cpq pricing kb", id `EGq8JhXE3aAl57Bw`, on the camo instance. Published 2026-12-09.
- Endpoint: `GET /webhook/camo-cpq/pricing-kb` with a Google ID token as `Authorization: Bearer`, checked by the same `google_auth` Code node as `fetch pricing data`. Its `ALLOWED_EMAILS` list must be kept in step with the other workflows. Returns the stored article as `text/markdown`. `?format=json` returns `{ markdown, generated_at, prompt_variant, validation_ok }`. `?refresh=1` rebuilds first; add `&variant=blocks|tables|chunks` to use the AI path for that run.
- Two build paths after `clean_data` (`if_code_build`):
  - **Default, code** (`build_markdown`): the whole article from a fixed template, no AI. About 6 s per run, almost all of it the 4 sheet reads. Customer descriptions go in word for word as nested bullets.
  - **AI** (`kb_agent` + Gemini `profitpad gemini`, `gemini-flash-latest`): kept for comparison. One call per section (intro, products per base SKU, options per base SKU), 7 at a time, 2 to 11 minutes per run. A single call for the whole article timed out at about 300 s.
- Storage: n8n data table `camo_cpq_pricing_kb`, one row with `kb_key = latest`.
- Schedule: hourly at :07. `clean_data` hashes `PROMPT_VERSION + variant + catalog` and stops when it matches the stored hash, so it only rebuilds when the sheet changed. Bump `PROMPT_VERSION` in `clean_data` after changing the template or prompts so the next scheduled run rebuilds. Because the variant is in the hash, an AI test article is replaced by the code build on the next scheduled run. The `start_schedule` Set node holds `force` and `variant` for scheduled runs (normally `false` and empty).
- Cost safety: `clean_data` keeps an **allowlist** of columns. `cost`, `threshold` and any new column never reach the article or the AI. Only `status = active` price books become price columns.
- Validation: the `validate` node checks that every SKU and every price and max discount appear, and that no raw cost or threshold dollar amount appears. A failed article is not saved, and the previous one keeps being served.
- Manual runs in the n8n editor skip the Google token check (`$execution.mode === "test"` in `if_authed`); only n8n editors can start those.
