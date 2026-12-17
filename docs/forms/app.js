// Camo completion forms: Install Completed (from a deal) and Service
// Completed (from a service ticket). Same no-build pattern as the CPQ: one
// mutable `state`, a full re-render of #app on change, event delegation via
// data-action. Sign-in comes from ../globals/google-auth.js (window.CamoAuth).
//
// Flow: sign in -> pick a record -> fill in -> review and sign -> done.
// Confirming builds the signed PDF in the browser (pdf-lib), downloads it,
// then posts it to n8n. While HubSpot writes are off, n8n answers with a dry
// run describing what it would have saved. See HANDOFF.md.

const FORMS_API = "https://n8n.californiamobility.com/webhook/camo-forms";
const SESSION_STORAGE_KEY = "forms-google-last-session";
const DRAFT_STORAGE_PREFIX = "forms-draft:";
const SEARCH_DEBOUNCE_MS = 400;
const MAX_RECORDING_SECONDS = 10 * 60;

// Which form a record type opens. One to one for now; the picker shows the
// title so it's clear which document is being filled in.
const FORM_FOR_RECORD_TYPE = { deal: "install", ticket: "service" };
const RECORD_TYPE_LABEL = { deal: "Deal", ticket: "Service ticket" };

// HubSpot record pages, same portal as the CPQ's HUBSPOT_DEAL_URL_BASE.
// 0-3 is HubSpot's object type id for deals, 0-5 for tickets.
const HUBSPOT_RECORD_URL_BASE = "https://app-na2.hubspot.com/contacts/4185119/record/";
const HUBSPOT_OBJECT_TYPE_ID = { deal: "0-3", ticket: "0-5" };

function hubspotRecordUrl(type, id) {
  const objectType = HUBSPOT_OBJECT_TYPE_ID[type];
  return objectType && /^\d+$/.test(String(id)) ? `${HUBSPOT_RECORD_URL_BASE}${objectType}/${id}` : null;
}

// The two notes on every form, each with its own text and voice note.
// customerFacing notes go on the signed PDF (and so the customer's emailed
// copy); internal notes only go on the HubSpot note. `tab` is the short
// label for the tab strip.
const NOTE_KINDS = [
  {
    key: "tech",
    tab: "For customer",
    label: "Technician notes for the customer",
    hint: "What was done and what the customer should know.",
    customerFacing: true,
  },
  {
    key: "internal",
    tab: "Internal",
    label: "Internal notes",
    hint: "For the team only.",
    customerFacing: false,
  },
];
const NOTE_KIND_KEYS = NOTE_KINDS.map((k) => k.key);
const noteKind = (key) => NOTE_KINDS.find((k) => k.key === key);

function emptyNotes() {
  return Object.fromEntries(NOTE_KIND_KEYS.map((k) => [k, ""]));
}

function emptyVoices() {
  return Object.fromEntries(NOTE_KIND_KEYS.map((k) => [k, emptyVoice()]));
}

// Same opt-out the CPQ uses, so password managers don't offer to fill these.
const FIELD_NO_AUTOFILL_ATTRS =
  'autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-dashlane-ignore="true" data-form-type="other"';

// Shared with the CPQ (one key for the whole origin, see createSessionStore
// in ../globals/google-auth.js), so signing in to either app signs in to
// both. SESSION_STORAGE_KEY is the old per-app key, migrated on first load.
const sessionStore = CamoAuth.createSessionStore(SESSION_STORAGE_KEY);

const urlParams = new URLSearchParams(window.location.search);
const initialRecordType = ["deal", "ticket"].includes(urlParams.get("type")) ? urlParams.get("type") : null;
const initialRecordId = initialRecordType && /^\d+$/.test(urlParams.get("id") || "") ? urlParams.get("id") : null;

const state = {
  // sign-in
  authed: false,
  authLoading: false,
  checkingSession: false,
  authError: null,
  sessionExpired: false,
  // shown in the "sign in again" card, e.g. when the account picked there
  // isn't allowed
  sessionExpiredMessage: null,
  idToken: null,
  userEmail: null,
  userName: null,
  userMenuOpen: false,
  // true when the local dev auth bypass is active, see "local dev auth bypass"
  devBypass: false,
  devPassword: null,

  step: "pick", // pick | fill | review | done

  // record picker
  pickType: initialRecordType || "deal",
  // A record ID from the URL shows in the search box while it loads.
  searchQuery: initialRecordId || "",
  searchLoading: false,
  searchError: null,
  searchResults: [],
  // "<type>:<query>" of the last search that finished, so "Nothing found"
  // only shows for a search that actually ran (not for a URL record ID that
  // is just sitting in the box while it loads).
  searchedFor: null,
  recordLoading: false,
  recordError: null,

  // the open record
  record: null, // { id, type, properties }
  contact: null,
  company: null,
  // the deal's line items, [{ sku, name, quantity }]: [] when it has none,
  // null when unknown (tickets, or the lookup couldn't read them)
  lineItems: null,
  // the record's HubSpot owner, { name, email }, shown on the PDF cover as
  // the customer's California Mobility contact; null when it has none or the
  // lookup didn't return one (older lookup workflow, or the owner read failed)
  owner: null,
  formType: null,

  // the form
  values: {},
  errors: {},
  // unsigned PDF preview on the review page, see buildPreview()
  preview: null,

  // per note kind, see NOTE_KINDS
  notes: emptyNotes(),
  voices: emptyVoices(),
  notesTab: "tech",

  // picked CompanyCam photos per "photos" field:
  // { [key]: [{ id, thumb, dataUrl, status: loading|done|error, error }] }.
  // The draft keeps only the ids and thumbnails; the images are fetched
  // again on restore (too big for the localStorage draft).
  photos: {},
  photoNotice: null,
  // the deal's CompanyCam project photos to pick from, see companyCamProject()
  companyCam: emptyCompanyCam(),
  // "Review and sign" is waiting for picked photos still downloading
  preparingPhotos: false,
  // true while the PDF preview builds; the form stays up until it's done
  preparingPreview: false,
  // the payment link call in flight and the deal's Amount Outstanding, see
  // paymentLinkRequest(); the link itself is in the payment field's value
  payLink: emptyPayLink(),
  // the payment link's QR code modal is open (for the customer's phone
  // camera), see syncPayQrModal()
  payQrOpen: false,

  // review and sign
  signerName: "",
  signerRelationship: "",
  signatureDataUrl: null,
  // The customer email, set up in the send screen (emailModalFormHtml()); it
  // goes out with "Confirm and save". customerEmail is only the first address.
  emailCustomer: false,
  customerEmail: "",
  emailChips: [],
  emailDraft: "",
  emailSubject: "",
  emailNote: "",
  emailModalOpen: false,
  emailModalError: null,
  reviewErrors: {},

  // submit
  submitting: false,
  submitError: null,
  result: null,
  pdfBlob: null,
  pdfFileName: null,
  // The signed PDF's link from the deal's install_completed_pdf: set when the
  // install was already completed, so the form opens on the done screen.
  completedPdfUrl: null,
};

function emptyVoice() {
  return {
    status: "idle", // idle | recording | transcribing | done | error
    seconds: 0,
    blob: null,
    url: null,
    mime: null,
    transcript: "",
    summary: "",
    // The previous recording's summary, so a re-record can swap it in place
    // in the notes instead of adding a second one.
    replacesSummary: "",
    error: null,
  };
}

// --- small helpers ---

function escapeHtml(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function todayInput() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDateValue(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return value || "";
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function formatSignedAt(iso) {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function formatSeconds(total) {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((value || "").trim());
}

function currentForm() {
  return state.formType ? window.FORM_DEFS[state.formType] : null;
}

function allFields(form = currentForm()) {
  return form ? form.sections.flatMap((s) => s.fields) : [];
}

function recordDisplayName() {
  const p = state.record?.properties || {};
  if (state.record?.type === "ticket") return p.subject || `Ticket ${state.record.id}`;
  return p.dealname || `Deal ${state.record?.id || ""}`;
}

// --- API ---

function apiError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function api(path, { method = "GET", query = {}, body, idToken = state.idToken } = {}) {
  const url = new URL(`${FORMS_API}/${path}`);
  Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
  // On the local dev bypass the n8n google_auth nodes accept ?p= instead of a
  // Google token, see "local dev auth bypass" below.
  if (state.devPassword) url.searchParams.set("p", state.devPassword);
  const headers = state.devPassword ? {} : { Authorization: `Bearer ${idToken}` };
  let res;
  try {
    res = await fetch(url, { method, headers, body });
  } catch {
    throw apiError("network", "Could not reach the forms service. Check your connection and try again.");
  }
  if (res.status === 401 || res.status === 403) {
    throw apiError("unauthorized", "Your Google account isn't authorized to use the completion forms. Email chris.becher@profitpad.com for help.");
  }
  if (!res.ok) throw apiError("unavailable", "The forms service had a problem. Please try again.");
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw apiError("unavailable", "The forms service sent an unexpected answer. Please try again.");
  }
}

// Any call after sign-in can hit an expired token (Google ID tokens last
// about an hour). sessionWatch (bottom of this file) normally swaps in a
// fresh one before that, but if a call still gets a 401, instead of throwing
// the tech's work away, show an inline "sign in again" card and try one
// silent refresh right away; either way the new token is swapped in and
// everything else is kept, then they retry.
function handleApiError(e, setMessage) {
  if (e.code === "unauthorized" && state.authed) {
    state.sessionExpired = true;
    sessionStore.clear();
    setMessage("Your sign-in expired. Sign in again above, then try again.");
    sessionWatch.refresh(state.userEmail);
  } else {
    setMessage(e.message);
  }
}

// --- sign-in ---

async function authenticate(idToken, isReplay) {
  const wasAuthed = state.authed;
  state.authLoading = !wasAuthed;
  state.authError = null;
  render();
  try {
    // ping doubles as the allowlist check, same idea as the CPQ's products sheet.
    await api("lookup", { query: { fetch: "ping" }, idToken });
    const claims = CamoAuth.decodeIdTokenPayload(idToken);
    state.idToken = idToken;
    state.userEmail = claims?.email || null;
    state.userName = claims?.name || null;
    state.authed = true;
    state.sessionExpired = false;
    sessionStore.store(idToken, state.userEmail, state.userName);
    if (!wasAuthed && initialRecordId && !state.record) {
      loadRecord(initialRecordType, initialRecordId);
    }
  } catch (e) {
    if (e.code === "unauthorized" && isReplay && !CamoAuth.isTokenExpired(idToken)) {
      // The shared session holds an in-date token the CPQ accepted but the
      // forms allowlist rejects. Leave it alone so the CPQ stays signed in,
      // and just show the sign-in screen here.
      state.authError = e.message;
      return;
    }
    if (e.code === "unauthorized") {
      sessionStore.clear();
      if (isReplay) {
        // A stored token is only ever from an allowed account, so this is
        // almost always plain expiry: reload into a clean sign-in, where
        // one-tap can sign the tech back in without a click.
        CamoAuth.reloadForReSignIn();
        return;
      }
      CamoAuth.disableAutoSelect();
    }
    state.authError = e.message;
  } finally {
    state.authLoading = false;
    state.checkingSession = false;
    render();
  }
}

// --- local dev auth bypass ---
// Same as the CPQ's (see "local dev auth bypass" in ../cpq/app.js): skips the
// Google Sign-In click on localhost or a private LAN address, and only when
// the gitignored ../cpq/dev-auth.local.js exists and defines
// window.__CPQ_DEV_AUTH__.password. The forms reuse the CPQ's file so there's
// one password to keep. Every API call then sends ?p=<password> instead of a
// Google token; the three camo-forms n8n workflows accept it only from a
// localhost or 10.88.111 Origin, same gate as "fetch pricing data".
function isLocalDevHost(hostname) {
  if (hostname === "localhost" || hostname === "127.0.0.1") return true;
  return /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(hostname);
}

const DEV_BYPASS_CANDIDATE = isLocalDevHost(window.location.hostname);

function loadDevAuthConfig() {
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "../cpq/dev-auth.local.js";
    script.onload = () => resolve(window.__CPQ_DEV_AUTH__ || null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
}

async function authenticateWithDevBypass(password) {
  state.authLoading = true;
  state.authError = null;
  state.devPassword = password;
  render();
  try {
    const data = await api("lookup", { query: { fetch: "ping" } });
    state.authed = true;
    state.devBypass = true;
    state.userEmail = data.email || null;
    state.userName = "Local dev";
    console.warn("[dev-auth] Google sign-in bypassed via ../cpq/dev-auth.local.js; not a verified session.");
    if (initialRecordId && !state.record) loadRecord(initialRecordType, initialRecordId);
  } catch (e) {
    state.devPassword = null;
    state.authError =
      e.code === "unauthorized"
        ? "Dev bypass password was rejected by the forms service. Check the password in ../cpq/dev-auth.local.js."
        : e.message;
  } finally {
    state.authLoading = false;
    state.checkingSession = false;
    render();
  }
}

function signOut() {
  if (state.devBypass) {
    // Google was never initialized on this boot path; reloading re-runs the
    // same dev bypass check from scratch.
    window.location.reload();
    return;
  }
  CamoAuth.disableAutoSelect();
  sessionStore.clear();
  window.location.href = window.location.pathname;
}

// --- record picker ---

let searchTimer = null;
let searchSeq = 0;

function setPickType(type) {
  if (state.pickType === type) return;
  state.pickType = type;
  state.searchResults = [];
  state.searchError = null;
  render();
  if (state.searchQuery.trim().length >= 2) runSearch();
}

function setSearchQuery(value) {
  state.searchQuery = value;
  clearTimeout(searchTimer);
  if (value.trim().length < 2) {
    state.searchResults = [];
    state.searchLoading = false;
    state.searchError = null;
    render();
    return;
  }
  searchTimer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
}

async function runSearch() {
  const seq = ++searchSeq;
  const searchKey = `${state.pickType}:${state.searchQuery.trim()}`;
  state.searchLoading = true;
  state.searchError = null;
  render();
  try {
    const data = await api("lookup", {
      query: { fetch: "search", type: state.pickType, search: state.searchQuery.trim() },
    });
    if (seq !== searchSeq) return;
    state.searchResults = Array.isArray(data.results) ? data.results : [];
    state.searchedFor = searchKey;
  } catch (e) {
    if (seq !== searchSeq) return;
    state.searchResults = [];
    handleApiError(e, (m) => (state.searchError = m));
  } finally {
    if (seq === searchSeq) {
      state.searchLoading = false;
      render();
    }
  }
}

async function loadRecord(type, id) {
  state.recordLoading = true;
  state.recordError = null;
  render();
  try {
    const data = await api("lookup", { query: { fetch: "record", type, id } });
    if (!data.record) throw apiError("not_found", `No ${RECORD_TYPE_LABEL[type].toLowerCase()} found with ID ${id}.`);
    openRecord(data);
  } catch (e) {
    handleApiError(e, (m) => (state.recordError = m));
  } finally {
    state.recordLoading = false;
    render();
  }
}

function openRecord(data) {
  state.record = data.record;
  state.contact = data.contact || null;
  state.company = data.company || null;
  state.lineItems = Array.isArray(data.line_items) ? data.line_items : null;
  state.owner = data.owner && (data.owner.name || data.owner.email) ? data.owner : null;
  state.formType = FORM_FOR_RECORD_TYPE[data.record.type];
  state.values = prefillValues();
  state.errors = {};
  state.notes = emptyNotes();
  state.notesTab = "tech";
  resetAllVoices();
  state.photos = {};
  state.photoNotice = null;
  state.companyCam = emptyCompanyCam();
  photoEpoch++;
  state.payLink = emptyPayLink();
  state.payQrOpen = false;
  payLinkSeq++;
  state.signerName = state.values.customer_name || "";
  state.signerRelationship = "";
  state.signatureDataUrl = null;
  state.customerEmail = state.contact?.email || "";
  state.emailCustomer = false;
  state.emailChips = [];
  state.emailDraft = "";
  state.emailSubject = "";
  state.emailNote = "";
  state.emailModalOpen = false;
  state.emailModalError = null;
  state.reviewErrors = {};
  state.result = null;
  state.submitError = null;
  state.completedPdfUrl = completedPdfUrl(data.record);
  setRecordInUrl(data.record.type, data.record.id);
  window.scrollTo(0, 0);
  // Already completed (the submit saved the signed PDF's link on the deal):
  // show the done screen instead of a new form. Nothing else is loaded.
  if (state.completedPdfUrl) {
    state.step = "done";
    return;
  }
  restoreDraft();
  state.step = "fill";
  loadCompanyCamPhotos();
  // Photos picked before a reload come back from the draft as ids only.
  photosFieldKeys().forEach((key) => (state.photos[key] || []).forEach((p) => fetchPhotoData(key, p.id)));
  // The deal's Amount Outstanding, and whether a link from the draft is
  // paid or out of date.
  if (paymentField()) paymentLinkRequest("status");
}

// The deal's install_completed_pdf, written by the submit workflow after the
// signed PDF uploads. Only an http(s) link counts.
function completedPdfUrl(record) {
  if (!record || record.type !== "deal") return null;
  const url = String(record.properties?.install_completed_pdf || "").trim();
  return /^https?:\/\//i.test(url) ? url : null;
}

function changeRecord() {
  const leaveMessage = "Leave this form? What you've filled in stays saved on this device for this record.";
  if (isDirty() && !window.confirm(leaveMessage)) return;
  state.step = "pick";
  state.record = null;
  state.formType = null;
  resetAllVoices();
  clearPreview();
  setRecordInUrl(null, null);
  render();
}

function setRecordInUrl(type, id) {
  const url = new URL(window.location.href);
  url.searchParams.delete("type");
  url.searchParams.delete("id");
  if (type && id) {
    url.searchParams.set("type", type);
    url.searchParams.set("id", id);
  }
  window.history.replaceState(null, "", url);
}

// --- prefill ---

// Product names come in as dropdown values like "Bruno_Elite_CRE_2110_E";
// the forms show them as words. Only underscores change, every other
// character is kept.
function productWords(value) {
  return String(value || "").replace(/_+/g, " ").replace(/\s+/g, " ").trim();
}

function dealProductWords() {
  return productWords(state.record?.properties?.stairlift_model);
}

// First entry of a keyword list (see FORM_STAIRLIFT_TYPE_KEYWORDS) whose
// keyword matches a product name (the deal's by default), or undefined.
function productKeywordMatch(list, name = dealProductWords()) {
  const words = String(name || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const squashed = words.join("");
  return (list || []).find(({ keyword }) => {
    const k = keyword.toLowerCase().replace(/[^a-z0-9]/g, "");
    return k.length <= 3 ? words.includes(k) : squashed.includes(k);
  });
}

// Straight/Curved from keywords in the product name (FORM_STAIRLIFT_TYPE_KEYWORDS
// in fields.js), blank when nothing matches.
function stairliftTypeFromProduct(name = dealProductWords()) {
  const hit = productKeywordMatch(window.FORM_STAIRLIFT_TYPE_KEYWORDS, name);
  return hit ? hit.type : "";
}

// A line item's SKU names the maker ("bruno--sre-2010e--outdoor-straight"),
// even when its name doesn't ("SRE 2010E - Elite - ..."). See
// FORM_MANUFACTURER_SKU_PREFIXES in fields.js; blank when none match.
function manufacturerFromSku(sku) {
  const s = String(sku || "").toLowerCase();
  const hit = (window.FORM_MANUFACTURER_SKU_PREFIXES || []).find(({ prefix }) => s.startsWith(prefix.toLowerCase()));
  return hit ? hit.manufacturer : "";
}

function manufacturerFromProduct(name = dealProductWords(), sku = "") {
  const fromSku = manufacturerFromSku(sku);
  if (fromSku) return fromSku;
  const hit = productKeywordMatch(window.FORM_MANUFACTURER_KEYWORDS, name);
  return hit ? hit.manufacturer : String(name || "").trim().split(/\s+/)[0] || "";
}

// --- stairlift units (the install form's "units" field) ---
// One entry per stairlift installed. The deal's stairlift line items win
// (quantity 2 = two entries); the stairlift_model dropdown is only used when
// the deal has none, since it can name just one product.

function isStairliftLine(li) {
  return ((window.FORM_REMOTES || {}).stairliftSku || []).some((re) => re.test(li.sku || ""));
}

function emptyUnit() {
  return { product: "", manufacturer: "", serial_numbers: "", stairlift_type: "" };
}

function unitFromName(name, sku = "") {
  const product = productWords(name);
  return { product, manufacturer: manufacturerFromProduct(product, sku), serial_numbers: "", stairlift_type: stairliftTypeFromProduct(product) };
}

function unitsPrefill() {
  const lines = [];
  (state.lineItems || []).filter(isStairliftLine).forEach((li) => {
    const n = Math.max(1, Math.round(Number(li.quantity) || 1));
    for (let i = 0; i < n; i++) lines.push({ name: String(li.name || li.sku || "").trim(), sku: li.sku || "" });
  });
  const units = (lines.length ? lines : [{ name: dealProductWords(), sku: "" }]).map((l) => unitFromName(l.name, l.sku));
  // The deal's serial numbers (one per line in HubSpot) go one per unit when
  // the counts match; otherwise all of them stay on the first unit.
  const serials = String(state.record?.properties?.serial_numbers || "").split(/\s*[\n,;]+\s*/).map((s) => s.trim()).filter(Boolean);
  if (serials.length && serials.length === units.length) serials.forEach((s, i) => (units[i].serial_numbers = s));
  else if (serials.length) units[0].serial_numbers = serials.join(", ");
  return units;
}

// The units as the form holds them, always at least one, each with every key.
function normalizeUnits(value) {
  const list = Array.isArray(value) ? value.filter((u) => u && typeof u === "object") : [];
  const units = list.map((u) => {
    const unit = emptyUnit();
    Object.keys(unit).forEach((k) => (unit[k] = u[k] == null ? "" : String(u[k])));
    return unit;
  });
  return units.length ? units : [emptyUnit()];
}

function unitsField() {
  return allFields().find((f) => f.type === "units") || null;
}

// The open form's stairlifts, or null when it has no units field (service).
function formUnits() {
  const f = unitsField();
  return f ? normalizeUnits(state.values[f.key]) : null;
}

function setUnitValue(key, index, prop, value) {
  const units = normalizeUnits(state.values[key]);
  if (!units[index] || !(prop in units[index])) return;
  units[index][prop] = value;
  setFieldValue(key, units);
}

function addUnit(key) {
  const units = normalizeUnits(state.values[key]);
  // A new unit starts as a copy of the last one minus its serial number,
  // since a second stairlift on a deal is usually the same model.
  const last = units[units.length - 1];
  setFieldValue(key, [...units, { ...last, serial_numbers: "" }]);
  render();
  document.getElementById(`field-${key}-${units.length}-product`)?.focus();
}

function removeUnit(key, index) {
  const units = normalizeUnits(state.values[key]);
  if (units.length <= 1) return;
  units.splice(index, 1);
  setFieldValue(key, units);
  render();
}

// One line per unit: "Bruno Elan SRE 3050, Bruno, Straight, serial 123".
function unitsText(units) {
  return units.map((u, i) => {
    const line = [u.product, u.manufacturer, u.stairlift_type, u.serial_numbers && `serial ${u.serial_numbers}`].map((s) => (s || "").trim()).filter(Boolean).join(", ");
    return units.length > 1 ? `${i + 1}. ${line}` : line;
  }).join("\n");
}

// The values pdf.js reads: the units list as `units`, plus product,
// manufacturer, serial_numbers and stairlift_type joined across units, for
// any place that shows one value.
function pdfValues() {
  const units = formUnits();
  if (!units) return state.values;
  const join = (k) => [...new Set(units.map((u) => u[k].trim()).filter(Boolean))].join(", ");
  return {
    ...state.values,
    units,
    product: unitsSummary(units),
    manufacturer: join("manufacturer"),
    serial_numbers: units.map((u) => u.serial_numbers.trim()).filter(Boolean).join(", "),
    stairlift_type: join("stairlift_type"),
  };
}

// Products for one-line summaries (banner, payload): "A" or "A, B (x2)".
function unitsSummary(units) {
  const counts = new Map();
  units.map((u) => u.product.trim()).filter(Boolean).forEach((p) => counts.set(p, (counts.get(p) || 0) + 1));
  return [...counts].map(([p, n]) => (n > 1 ? `${p} (x${n})` : p)).join(", ");
}

// Every stairlift (Bruno and Access BDD) comes with FORM_REMOTES_INCLUDED
// remotes, and add-on remote lines come on top, each worth the number its
// name starts with ("2 Keyed Remote Controls") times its quantity. See
// FORM_REMOTES in fields.js. With no line items, or none recognized as a
// stairlift, it counts one stairlift.
function remotesFromLineItems() {
  const cfg = window.FORM_REMOTES || {};
  const included = Number(window.FORM_REMOTES_INCLUDED) || 0;
  const lines = state.lineItems || [];
  const qty = (li) => Number(li.quantity) || 0;
  const stairlifts = lines
    .filter(isStairliftLine)
    .reduce((sum, li) => sum + qty(li), 0) || 1;
  const addOns = lines
    .filter((li) => cfg.remote && cfg.remote.test(li.name || "") && !(cfg.notRemote && cfg.notRemote.test(li.name || "")))
    .reduce((sum, li) => {
      const pack = Number((String(li.name).trim().match(/^(\d+)\s/) || [])[1]) || 1;
      return sum + pack * qty(li);
    }, 0);
  return String(stairlifts * included + addOns);
}

function resolvePrefillPart(path) {
  if (path === "$today") return todayInput();
  if (path === "$user") return state.userName || state.userEmail || "";
  if (path === "$product") return dealProductWords();
  if (path === "$manufacturer") return manufacturerFromProduct();
  if (path === "$stairliftType") return stairliftTypeFromProduct();
  if (path === "$remotes") return remotesFromLineItems();
  if (path.startsWith("$warrantyTerm:")) {
    // With several stairlifts, the first one's manufacturer.
    const maker = unitsField() ? unitsPrefill()[0].manufacturer : manufacturerFromProduct();
    const terms = window.FORM_WARRANTY.termsByManufacturer[maker] || {};
    return terms[path.slice("$warrantyTerm:".length)] || "";
  }
  const [source, ...rest] = path.split(".");
  const key = rest.join(".");
  const obj =
    source === "record" ? state.record?.properties :
    source === "contact" ? state.contact :
    source === "company" ? state.company : null;
  const value = obj ? obj[key] : null;
  return value == null ? "" : String(value).trim();
}

function prefillValue(field) {
  if (field.type === "checklist") return [];
  if (field.type === "photos") return "";
  if (field.type === "units") return field.prefill === "$units" ? unitsPrefill() : [emptyUnit()];
  if (field.type === "payment") return emptyPayment();
  if (!field.prefill) return "";
  const parts = Array.isArray(field.prefill) ? field.prefill : [field.prefill];
  const value = parts.map(resolvePrefillPart).filter(Boolean).join(" ");
  // A one-line input can't hold line breaks (HubSpot's multi-line properties,
  // e.g. the deal's serial_numbers), so they become ", ".
  return field.type === "textarea" ? value : value.replace(/\s*\n+\s*/g, ", ");
}

function prefillValues() {
  const values = {};
  allFields().forEach((f) => {
    values[f.key] = prefillValue(f);
  });
  return values;
}

// --- drafts (kept on this device per record, so a reload or a dead battery
// doesn't lose a half-filled form; cleared once submitted) ---

function draftKey() {
  return state.record ? `${DRAFT_STORAGE_PREFIX}${state.record.type}:${state.record.id}` : null;
}

let draftTimer = null;
function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 400);
}

function saveDraft() {
  const key = draftKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({
      values: state.values,
      // What the prefill was at save time, so a restore can tell a value the
      // tech left alone (refreshed from the current prefill) from one they
      // typed (kept).
      prefill: prefillValues(),
      notes: state.notes,
      // picked CompanyCam photos, ids and thumbnails only
      photos: Object.fromEntries(photosFieldKeys().map((k) => [k, (state.photos[k] || []).map((p) => ({ id: p.id, thumb: p.thumb || "" }))])),
      voices: Object.fromEntries(NOTE_KIND_KEYS.map((k) => [k, { transcript: state.voices[k].transcript, summary: state.voices[k].summary }])),
      savedAt: Date.now(),
    }));
  } catch {
    // storage full or unavailable; drafts are a convenience only
  }
}

function restoreDraft() {
  const key = draftKey();
  if (!key) return;
  try {
    const draft = JSON.parse(localStorage.getItem(key) || "null");
    if (!draft) return;
    const { values: draftValues, extraNotes } = migrateDraftValues(draft.values || {});
    // A blank in the draft doesn't wipe out a prefill: the draft may predate
    // that prefill (or the HubSpot value was added since), and a field the
    // tech cleared on purpose is rare enough to just clear again.
    // A value still equal to the prefill it was saved with was never edited,
    // so the current prefill wins (e.g. "Remotes provided" after the deal's
    // line items or the counting rule changed). Drafts saved before
    // 2026-12-16 have no `prefill` and keep every value.
    const isBlank = (v) => v == null || v === "";
    const savedPrefill = draft.prefill && typeof draft.prefill === "object" ? draft.prefill : null;
    Object.keys(state.values).forEach((k) => {
      if (!(k in draftValues)) return;
      if (isBlank(draftValues[k]) && !isBlank(state.values[k])) return;
      if (savedPrefill && k in savedPrefill && JSON.stringify(savedPrefill[k]) === JSON.stringify(draftValues[k])) return;
      state.values[k] = draftValues[k];
    });
    // Drafts saved before the product prefill dropped underscores still
    // hold the raw dropdown value.
    if (typeof state.values.product === "string") state.values.product = productWords(state.values.product);
    migrateDraftUnits(draftValues, savedPrefill);
    // Drafts from before the notes were split had one notes string and one
    // voice note; those went on the customer's copy, so they become "For
    // customer". A short-lived "customer" (Customer comments) note is folded
    // into "For customer" too, so nothing typed is lost.
    const legacy = typeof draft.notes === "string";
    const notes = legacy ? { tech: draft.notes } : { ...(draft.notes || {}) };
    if (!legacy && typeof notes.customer === "string" && notes.customer.trim()) {
      notes.tech = [notes.customer.trim(), (notes.tech || "").trim()].filter(Boolean).join("\n\n");
    }
    if (extraNotes) notes.tech = [(notes.tech || "").trim(), extraNotes].filter(Boolean).join("\n\n");
    const voices = legacy ? { tech: { transcript: draft.transcript, summary: draft.summary } } : draft.voices || {};
    NOTE_KIND_KEYS.forEach((k) => {
      state.notes[k] = typeof notes[k] === "string" ? notes[k] : "";
      const v = voices[k];
      if (v && (v.transcript || v.summary)) {
        // The recording itself isn't kept (too big for storage), only its text.
        state.voices[k] = { ...emptyVoice(), status: "done", transcript: v.transcript || "", summary: v.summary || "" };
      }
    });
    // Picked CompanyCam photos (drafts from before 2026-12-16 have none);
    // openRecord() fetches their images again.
    const draftPhotos = draft.photos && typeof draft.photos === "object" ? draft.photos : {};
    photosFieldKeys().forEach((k) => {
      const field = photoField(k);
      const list = Array.isArray(draftPhotos[k]) ? draftPhotos[k] : [];
      state.photos[k] = list
        .filter((p) => p && /^[0-9]+$/.test(String(p.id)))
        .slice(0, field?.max || 4)
        .map((p) => ({ id: String(p.id), thumb: typeof p.thumb === "string" ? p.thumb : "", dataUrl: null, status: "loading", error: null }));
    });
    state.signerName = state.values.customer_name || state.signerName;
  } catch {
    // corrupt draft, ignore
  }
}

// Drafts saved before the 2026-12-10 field rewrite used other keys. Renamed
// fields carry over; values with no field any more go into the technician
// notes so nothing typed is lost. Old checklists don't carry over (their
// items changed). Returns { values, extraNotes }.
const DRAFT_KEY_RENAMES = {
  install_street: "street", install_city: "city", install_zip: "zip",
  service_street: "street", service_city: "city", service_zip: "zip",
  install_date: "job_date", service_date: "job_date",
  installer: "technician", stairlift_model: "product", issue_reported: "reported_issue",
  serial_number: "serial_numbers",
};
const DRAFT_KEYS_TO_NOTES = {
  customer_comments: "Customer comments", rail_length: "Rail length", parts_used: "Parts used", outcome: "Outcome",
};

function migrateDraftValues(old) {
  const values = { ...old };
  Object.entries(DRAFT_KEY_RENAMES).forEach(([from, to]) => {
    if (from in old && !(to in old)) values[to] = old[from];
  });
  const extraNotes = Object.entries(DRAFT_KEYS_TO_NOTES)
    .filter(([k]) => typeof old[k] === "string" && old[k].trim())
    .map(([k, label]) => `${label}: ${old[k].trim()}`)
    .join("\n");
  return { values, extraNotes };
}

// Install drafts saved before 2026-12-16 hold one product in product /
// manufacturer / serial_numbers / stairlift_type instead of the "units"
// list. Those become the first unit, unless the tech never changed them
// (equal to the prefill they were saved with) or the deal's line items now
// list more than one stairlift, where the fresh list is the better start.
function migrateDraftUnits(draftValues, savedPrefill) {
  const field = unitsField();
  if (!field || field.key in draftValues) return;
  const props = Object.keys(emptyUnit());
  if (!props.some((k) => typeof draftValues[k] === "string" && draftValues[k].trim())) return;
  if (savedPrefill && props.every((k) => (savedPrefill[k] ?? "") === (draftValues[k] ?? ""))) return;
  const current = normalizeUnits(state.values[field.key]);
  if (current.length > 1) return;
  const unit = { ...current[0] };
  props.forEach((k) => {
    const v = draftValues[k];
    if (typeof v === "string" && v.trim()) unit[k] = k === "product" ? productWords(v) : v;
  });
  state.values[field.key] = [unit];
}

function clearDraft() {
  const key = draftKey();
  if (key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }
}

function isDirty() {
  if (!state.record || state.step === "done") return false;
  const fresh = prefillValues();
  const changed = Object.keys(state.values).some((k) => JSON.stringify(state.values[k]) !== JSON.stringify(fresh[k]));
  return changed || hasPhotos() || NOTE_KIND_KEYS.some((k) => state.notes[k].trim() || state.voices[k].status === "done");
}

function anyVoice(test) {
  return NOTE_KIND_KEYS.some((k) => test(state.voices[k], k));
}

window.addEventListener("beforeunload", (e) => {
  // Recordings live only in memory; typed text and picked photos are in the draft.
  if (anyVoice((v) => v.status === "recording") || (isDirty() && anyVoice((v) => v.blob))) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// --- form values and validation ---

function setFieldValue(key, value) {
  state.values[key] = value;
  if (state.errors[key]) delete state.errors[key];
  saveDraftSoon();
}

function toggleChecklistItem(key, item) {
  const list = Array.isArray(state.values[key]) ? [...state.values[key]] : [];
  const i = list.indexOf(item);
  if (i === -1) list.push(item);
  else list.splice(i, 1);
  setFieldValue(key, list);
  render();
}

// Checklist options are strings or { label, detail, pdfLabel }.
function optionLabel(option) {
  return typeof option === "string" ? option : option.label;
}

// Fills the placeholders fields.js text may use, for the form and review
// pages (pdf.js fills them with page numbers instead).
function fillFormText(text) {
  const phone = (window.FORM_COMPANY.servicePhone || "").trim();
  return String(text || "")
    .replace(/\{atServicePhone\}/g, phone ? ` at ${phone}` : "")
    .replace(/(page )?\{warrantyPage\}/g, "the warranty page")
    .replace(/(page )?\{signoffPage\}/g, "the sign-off page");
}

function fieldError(field, value) {
  if (field.type === "checklist") {
    const ticked = Array.isArray(value) ? value : [];
    // Each box gets an id so render() puts focus back on it after a toggle,
    // which lets Tab / Space work through the list from the keyboard.
    if (field.required && field.options.some((o) => !ticked.includes(optionLabel(o)))) return "Tick every item, or note in the comments why one wasn't done.";
    return null;
  }
  if (field.type === "photos") {
    const picked = state.photos[field.key] || [];
    if (field.required && !picked.length) return "Pick at least one photo.";
    if (picked.some((p) => p.status === "error")) return "A picked photo couldn't be loaded. Tap Retry on it, or unpick it.";
    return null;
  }
  if (field.type === "payment") {
    const pay = normalizePayment(value);
    if (!pay.method) return field.required ? "Choose how the customer is paying." : null;
    if (paymentMethod(pay.method).online) {
      if (state.payLink.busy) return "Wait for the payment link.";
      if (!pay.link) return "There's no payment link yet. Tap Try again, or choose another payment type.";
    }
    if (pay.method === "check" && !isFinite(parseMoney(pay.check_amount))) return "Enter the check amount.";
    return null;
  }
  if (field.type === "units") {
    const units = normalizeUnits(value);
    if (field.required && units.some((u) => Object.values(u).some((x) => !x.trim()))) {
      return units.length > 1 ? "Fill in the product, manufacturer, serial number and type for every stairlift." : "Fill in the product, manufacturer, serial number and type.";
    }
    return null;
  }
  const v = (value || "").trim();
  if (field.required && !v) return "Required.";
  if (field.type === "email" && v && !isValidEmail(v)) return "Enter a valid email.";
  return null;
}

// --- photos ---
// Picked from the deal's CompanyCam project (the HubSpot deal property
// "Eval Photos Link", eval_photos_link), not uploaded here: the techs upload
// to CompanyCam first, then tick the ones the PDF should show. The lookup
// workflow lists the project's photos (fetch=photos) and hands back one
// photo's full-size image as a data URL (fetch=photo); both take the deal id,
// and the workflow reads the project and the CompanyCam account (by the
// deal's pipeline) from the deal itself. Each picked photo is shrunk on the
// device before it's kept: the PDF needs about 1600px at most.
const PHOTO_MAX_EDGE = 1600;

// The CompanyCam project from the deal's eval_photos_link, or null. Only a
// companycam.com link counts, so the page never links somewhere else.
function companyCamProject() {
  const link = String(state.record?.properties?.eval_photos_link || "").trim();
  const m = link.match(/^https:\/\/(?:app\.)?companycam\.com\/projects\/(\d+)/i);
  return m ? { id: m[1], url: link } : null;
}

function emptyCompanyCam() {
  return { status: "idle", photos: [], error: null }; // idle | loading | done | error
}

function hasPhotos() {
  return Object.values(state.photos).some((list) => list.length);
}

function photoField(key) {
  return allFields().find((f) => f.key === key && f.type === "photos");
}

function photosFieldKeys() {
  return allFields().filter((f) => f.type === "photos").map((f) => f.key);
}

// The picked photos that are ready for the PDF.
function readyPhotos(key) {
  return (state.photos[key] || []).filter((p) => p.status === "done" && p.dataUrl);
}

function shrinkPhoto(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) {
        reject(new Error("empty image"));
        return;
      }
      const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
      if (!/^data:image\/jpeg;base64,./.test(dataUrl)) reject(new Error("could not encode image"));
      else resolve(dataUrl);
    };
    img.onerror = () => reject(new Error("unreadable image"));
    img.src = src;
  });
}

// Bumped whenever the open record changes, so a list or a photo still
// loading for the previous record is dropped instead of landing on the new one.
let photoEpoch = 0;

async function loadCompanyCamPhotos() {
  const project = companyCamProject();
  if (!project || !photosFieldKeys().length) return;
  const epoch = photoEpoch;
  state.companyCam = { ...state.companyCam, status: "loading", error: null };
  render();
  try {
    const data = await api("lookup", { query: { fetch: "photos", id: state.record.id } });
    if (epoch !== photoEpoch) return;
    if (data.error) throw apiError("unavailable", data.error);
    const photos = (Array.isArray(data.photos) ? data.photos : []).filter((p) => p && p.id && p.thumb);
    state.companyCam = { status: "done", photos, error: null };
    // Picked photos keep a fresh thumbnail link.
    const byId = new Map(photos.map((p) => [String(p.id), p]));
    photosFieldKeys().forEach((key) => {
      state.photos[key] = (state.photos[key] || []).map((p) => (byId.has(p.id) ? { ...p, thumb: byId.get(p.id).thumb } : p));
    });
  } catch (e) {
    if (epoch !== photoEpoch) return;
    let message = "";
    handleApiError(e, (m) => (message = m));
    state.companyCam = { ...state.companyCam, status: "error", error: message };
  }
  render();
}

// Downloads run in the background: a picked photo shows as picked at once,
// and only "Review and sign" waits for any still downloading (goToReview()).
// key:id -> promise of the download in flight.
const photoLoads = new Map();

function fetchPhotoData(key, id) {
  const loadKey = `${key}:${id}`;
  if (photoLoads.has(loadKey)) return photoLoads.get(loadKey);
  const promise = downloadPhoto(key, id).finally(() => photoLoads.delete(loadKey));
  photoLoads.set(loadKey, promise);
  return promise;
}

async function downloadPhoto(key, id) {
  const project = companyCamProject();
  const epoch = photoEpoch;
  const update = (patch) => {
    if (epoch !== photoEpoch) return false;
    state.photos[key] = (state.photos[key] || []).map((p) => (p.id === id ? { ...p, ...patch } : p));
    return true;
  };
  if (!project) {
    update({ status: "error", error: "This deal has no CompanyCam project." });
    render();
    return;
  }
  if (!update({ status: "loading", error: null })) return;
  render();
  try {
    const data = await api("lookup", { query: { fetch: "photo", id: state.record.id, photo: id } });
    if (!data.dataUrl || !/^data:image\//.test(data.dataUrl)) throw apiError("unavailable", data.error || "Could not load that photo from CompanyCam.");
    const dataUrl = await shrinkPhoto(data.dataUrl).catch(() => {
      throw apiError("unavailable", "That photo couldn't be read.");
    });
    if (!update({ status: "done", dataUrl, error: null })) return;
  } catch (e) {
    let message = "";
    handleApiError(e, (m) => (message = m));
    if (!update({ status: "error", error: message })) return;
  }
  invalidatePdf();
  render();
}

// Picks or unpicks a CompanyCam photo. The PDF shows them in the order
// they were picked.
function togglePhoto(key, id) {
  const field = photoField(key);
  if (!field) return;
  const max = field.max || 4;
  const list = state.photos[key] || [];
  if (list.some((p) => p.id === id)) {
    state.photos[key] = list.filter((p) => p.id !== id);
    state.photoNotice = null;
    invalidatePdf();
    saveDraftSoon();
    render();
    return;
  }
  if (list.length >= max) {
    state.photoNotice = `${max} photos at most. Unpick one to pick another.`;
    render();
    return;
  }
  const photo = state.companyCam.photos.find((p) => String(p.id) === id);
  state.photos[key] = [...list, { id, thumb: photo?.thumb || "", dataUrl: null, status: "loading", error: null }];
  state.photoNotice = null;
  if (state.errors[key]) delete state.errors[key];
  saveDraftSoon();
  fetchPhotoData(key, id);
}

// --- payment (install form) ---
// The "payment" field's value is { method, check_amount, check_number, link }.
// Picking card or ACH asks n8n (camo-forms/payment-link) for a one-time
// HubSpot payment link for the deal's Amount Outstanding; one link takes
// both, the customer picks at checkout. The link the form holds ({ id, url,
// amount, paid }) is kept in the draft (saved at once when it changes) and
// sent back with each call, so n8n reuses it while the amount is unchanged
// and replaces it when it changed. n8n also keeps the link on the deal
// (a "bal:<id>|<amount>" entry in payment_link_ids), so a lost draft or
// another device still finds it.
// Submit deletes an unpaid link if the final choice is check or "coming
// later". A paid link is never touched. The check itself is recorded on
// submit.
const PAYMENT_METHODS = [
  { value: "card", label: "Credit card", online: true, note: "Adds a 3% processing fee. ACH has no fee." },
  { value: "ach", label: "ACH (bank transfer)", online: true },
  { value: "check", label: "Check" },
  { value: "later", label: "Payment coming later" },
];
const paymentMethod = (value) => PAYMENT_METHODS.find((m) => m.value === value) || null;

function emptyPayment() {
  return { method: "", check_amount: "", check_number: "", link: null };
}

function normalizePayment(value) {
  const v = value && typeof value === "object" ? value : {};
  const link = v.link && typeof v.link === "object" && /^[0-9]+$/.test(String(v.link.id || "")) && v.link.url
    ? { id: String(v.link.id), url: String(v.link.url), amount: Number(v.link.amount) || 0, paid: !!v.link.paid }
    : null;
  return {
    method: paymentMethod(v.method) ? v.method : "",
    check_amount: typeof v.check_amount === "string" ? v.check_amount : "",
    check_number: typeof v.check_number === "string" ? v.check_number : "",
    link,
  };
}

function paymentField() {
  return allFields().find((f) => f.type === "payment") || null;
}

function emptyPayLink() {
  // busy: "status" | "create" | null (n8n also takes "cancel"; the form no
  // longer sends it, submit deletes an unused link instead)
  return { busy: null, error: null, outstanding: null, message: null };
}

function formatMoney(n) {
  return Number(n).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

// "1,234.50" or "$1234.5" -> 1234.5; NaN when it isn't a positive amount.
function parseMoney(text) {
  const n = Number(String(text || "").replace(/[$,\s]/g, ""));
  return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : NaN;
}

let payLinkSeq = 0;

// quiet: the background paid check (see payLinkPoll). No spinner, no error
// shown, and the form re-renders only if the link changed.
async function paymentLinkRequest(action, { quiet = false } = {}) {
  const field = paymentField();
  if (!field || !state.record || state.record.type !== "deal") return;
  const seq = ++payLinkSeq;
  const recordKey = draftKey();
  const pay = normalizePayment(state.values[field.key]);
  if (!quiet) {
    state.payLink = { ...state.payLink, busy: action, error: null, message: null };
    render();
  }
  const body = new FormData();
  body.append("action", action);
  body.append("record_id", state.record.id);
  body.append("link_id", pay.link ? pay.link.id : "");
  body.append("link_amount", pay.link ? String(pay.link.amount) : "");
  try {
    const r = await api("payment-link", { method: "POST", body });
    // The tech moved on (another record, or a newer click): drop this answer.
    if (seq !== payLinkSeq || draftKey() !== recordKey) return;
    const current = normalizePayment(state.values[field.key]);
    const outstanding = r.outstanding == null || !isFinite(Number(r.outstanding)) ? null : Number(r.outstanding);
    let link = current.link;
    if (r.status === "ready" && r.link) link = { id: String(r.link.id), url: r.link.url, amount: Number(r.link.amount) || 0, paid: false };
    else if (r.status === "paid" && r.link) link = { id: String(r.link.id), url: r.link.url, amount: Number(r.link.amount) || current.link?.amount || 0, paid: true };
    else if (["none", "cancelled", "no_balance", "too_small"].includes(r.status) || (r.status === "error" && action === "create")) link = null;
    if (quiet) {
      if (r.status === "error") return;
      const changed = JSON.stringify(link) !== JSON.stringify(current.link);
      if (changed) {
        setFieldValue(field.key, { ...current, link });
        // Saved now, not 400 ms later: a page closed right after must not
        // lose which link this deal has.
        saveDraft();
      }
      if (outstanding != null) state.payLink.outstanding = outstanding;
      if (changed) render();
      return;
    }
    setFieldValue(field.key, { ...current, link });
    saveDraft();
    state.payLink = {
      busy: null,
      error: r.status === "error" ? r.message || "Could not make the payment link." : null,
      message: ["no_balance", "too_small"].includes(r.status) ? r.message || null : null,
      outstanding,
    };
  } catch (e) {
    if (quiet || seq !== payLinkSeq) return;
    state.payLink = { ...state.payLink, busy: null };
    handleApiError(e, (m) => (state.payLink.error = m));
  }
  render();
}

// While an unpaid card/ACH link is on screen, ask HubSpot every few seconds
// whether it has been paid, so the card turns green on its own. Only on the
// fill and review steps, with the tab visible and online, and never while
// another payment-link call is running (a tech's click bumps payLinkSeq, so
// it wins over a poll in flight).
const PAY_POLL_MS = 5000;
let payPollInFlight = false;
setInterval(async () => {
  if (payPollInFlight || document.hidden || !navigator.onLine) return;
  if (state.step !== "fill" && state.step !== "review") return;
  const field = paymentField();
  if (!field || state.payLink.busy) return;
  const pay = normalizePayment(state.values[field.key]);
  if (!paymentMethod(pay.method)?.online || !pay.link || pay.link.paid) return;
  payPollInFlight = true;
  try {
    await paymentLinkRequest("status", { quiet: true });
  } finally {
    payPollInFlight = false;
  }
}, PAY_POLL_MS);

function setPaymentMethod(key, method) {
  const current = normalizePayment(state.values[key]);
  if (current.method === method) return;
  setFieldValue(key, { ...current, method });
  // The link stays in the value whatever the method (card and ACH share it),
  // so switching to check or "later" and back brings back the same link and
  // URL. If the final choice isn't card or ACH, submit deletes the unpaid
  // link (n8n camo forms submit, hs_delete_link). Until then it still works.
  if (paymentMethod(method)?.online && !current.link) paymentLinkRequest("create");
  else render();
}

function setPaymentCheck(key, prop, value) {
  if (prop !== "check_amount" && prop !== "check_number") return;
  setFieldValue(key, { ...normalizePayment(state.values[key]), [prop]: value });
}

// For the HubSpot note and the done screen.
// The payment page with the customer's email filled in. HubSpot's checkout
// reads ?email= only on the link's own URL (/payments/<slug>), when it starts
// a checkout session; the /payments/purchase/<session> page it redirects to
// ignores it. The customer can still change the email there (no lockEmail).
function paymentPageUrl(url) {
  const email = String(state.values.customer_email || state.contact?.email || state.customerEmail || "").trim();
  if (!url || !isValidEmail(email)) return url;
  try {
    const u = new URL(url);
    if (!/^\/payments\/[^/]+$/.test(u.pathname)) return url;
    u.searchParams.set("email", email);
    return u.toString();
  } catch (e) {
    return url;
  }
}

function paymentSummary(pay) {
  const m = paymentMethod(pay.method);
  if (!m) return "";
  if (m.online) {
    if (!pay.link) return `${m.label}, no payment link`;
    return `${m.label}, payment link for ${formatMoney(pay.link.amount)}${pay.link.paid ? " (paid)" : " (not paid yet)"}`;
  }
  if (pay.method === "check") {
    const amount = parseMoney(pay.check_amount);
    return `Check${pay.check_number.trim() ? ` #${pay.check_number.trim()}` : ""}${isFinite(amount) ? ` for ${formatMoney(amount)}` : ""}, in hand`;
  }
  return m.label;
}

function validateForm() {
  const errors = {};
  allFields().forEach((f) => {
    const err = fieldError(f, state.values[f.key]);
    if (err) errors[f.key] = err;
  });
  state.errors = errors;
  return Object.keys(errors).length === 0;
}

async function goToReview() {
  if (recordingKind) stopRecording();
  if (state.preparingPhotos || state.preparingPreview) return;
  // Photos still downloading in the background: wait for them here, so the
  // tech only ever waits if they reach review before the downloads finish.
  if (photoLoads.size) {
    const epoch = photoEpoch;
    state.preparingPhotos = true;
    render();
    await Promise.allSettled([...photoLoads.values()]);
    state.preparingPhotos = false;
    if (epoch !== photoEpoch || state.step !== "fill") {
      render();
      return;
    }
  }
  if (!validateForm()) {
    render();
    const first = document.querySelector(".field--error");
    if (first) first.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (!state.signerName) state.signerName = state.values.customer_name || "";
  if (!state.customerEmail) state.customerEmail = state.values.customer_email || state.contact?.email || "";
  // Stay on the form until the preview is fully drawn, so the review page
  // never shows up half built (notes and payment jumping as pages arrive).
  state.preparingPreview = true;
  render();
  const current = await buildPreview();
  state.preparingPreview = false;
  if (!current || state.step !== "fill") {
    render();
    return;
  }
  state.step = "review";
  window.scrollTo(0, 0);
  render();
}

function backToForm() {
  clearPreview();
  state.step = "fill";
  render();
  window.scrollTo(0, 0);
}

// --- voice notes ---
// Each note kind (NOTE_KINDS) has its own voice note in state.voices[kind].
// There's one mic, so only one kind records at a time (recordingKind); the
// others can still be transcribing.

let mediaRecorder = null;
let recordingStream = null;
let recordedChunks = [];
let recordTimer = null;
let recordingKind = null;
// The finished voice note that was there before "Record again", kept until
// the new recording is stopped so Cancel can put it back.
let voiceBeforeRecording = null;

function pickAudioMime() {
  if (!window.MediaRecorder) return null;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}

// Stops the recorder, mic and meter without keeping what was recorded.
function discardRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.onstop = null;
    mediaRecorder.stop();
  }
  mediaRecorder = null;
  recordedChunks = [];
  clearInterval(recordTimer);
  stopLevelMeter();
  if (recordingStream) recordingStream.getTracks().forEach((t) => t.stop());
  recordingStream = null;
}

function dropVoiceBeforeRecording() {
  if (voiceBeforeRecording?.url) URL.revokeObjectURL(voiceBeforeRecording.url);
  voiceBeforeRecording = null;
}

function resetVoice(kind) {
  if (recordingKind === kind) {
    discardRecording();
    dropVoiceBeforeRecording();
    recordingKind = null;
  }
  if (state.voices[kind].url) URL.revokeObjectURL(state.voices[kind].url);
  state.voices[kind] = emptyVoice();
}

function resetAllVoices() {
  NOTE_KIND_KEYS.forEach(resetVoice);
}

async function startRecording(kind) {
  if (recordingKind && recordingKind !== kind) return;
  const mime = pickAudioMime();
  if (mime === null || !navigator.mediaDevices?.getUserMedia) {
    if (recordingKind === kind) recordingKind = null;
    state.voices[kind] = { ...emptyVoice(), status: "error", error: "This browser can't record audio. Type the note instead." };
    render();
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    if (recordingKind === kind) recordingKind = null;
    state.voices[kind] = { ...emptyVoice(), status: "error", error: "Microphone access was blocked. Allow it in the browser settings, or type the note instead." };
    render();
    return;
  }
  const current = state.voices[kind];
  // A restart arrives here with status "recording" and the earlier voice
  // note already set aside; otherwise set aside the current one (if done).
  if (current.status !== "recording") {
    dropVoiceBeforeRecording();
    if (current.status === "done") voiceBeforeRecording = current;
    else if (current.url) URL.revokeObjectURL(current.url);
  }
  const previous = voiceBeforeRecording || current;
  const replacesSummary = previous.summary || previous.replacesSummary || "";
  discardRecording();
  const voice = { ...emptyVoice(), replacesSummary };
  state.voices[kind] = voice;
  recordingKind = kind;

  recordingStream = stream;
  recordedChunks = [];
  // 32 kbps is plenty for speech and keeps the upload to transcribe small on a
  // phone connection (the browser default is several times that). Browsers
  // that ignore audioBitsPerSecond just record at their own rate.
  const recorderOptions = { audioBitsPerSecond: 32000 };
  if (mime) recorderOptions.mimeType = mime;
  const recorder = new MediaRecorder(stream, recorderOptions);
  mediaRecorder = recorder;
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) recordedChunks.push(e.data);
  };
  recorder.onstop = () => {
    const type = recorder.mimeType || mime || "audio/webm";
    const blob = new Blob(recordedChunks, { type });
    discardRecording();
    dropVoiceBeforeRecording();
    recordingKind = null;
    voice.blob = blob;
    voice.mime = type;
    voice.url = URL.createObjectURL(blob);
    transcribe(kind);
  };
  recorder.start(1000);
  voice.status = "recording";
  voice.seconds = 0;
  recordTimer = setInterval(() => {
    voice.seconds += 1;
    if (voice.seconds >= MAX_RECORDING_SECONDS) stopRecording();
    const el = document.getElementById("voice-timer");
    if (el) el.textContent = formatSeconds(voice.seconds);
  }, 1000);
  startLevelMeter(stream);
  render();
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
}

// Throws away the recording in progress and puts back the earlier voice note,
// if there was one.
function cancelRecording() {
  const kind = recordingKind;
  if (!kind) return;
  discardRecording();
  recordingKind = null;
  const previous = voiceBeforeRecording;
  voiceBeforeRecording = null;
  state.voices[kind] = previous || emptyVoice();
  render();
}

// Throws away the recording in progress and starts a new one straight away.
function restartRecording() {
  const kind = recordingKind;
  if (!kind) return;
  discardRecording();
  startRecording(kind);
}

// --- live mic level while recording ---
// Bars that move with the voice, so the tech can see the mic is picking them
// up. Drawn from an AnalyserNode on the same stream. The canvas is looked up
// every frame because render() replaces it.

let meterAudioContext = null;
let meterFrame = null;
const METER_BARS = 32;

function startLevelMeter(stream) {
  stopLevelMeter();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  const ctx = new AudioCtx();
  meterAudioContext = ctx;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.6;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  const levels = new Array(METER_BARS).fill(0);
  let lastPush = 0;

  const draw = (now) => {
    meterFrame = requestAnimationFrame(draw);
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = (samples[i] - 128) / 128;
      sum += v * v;
    }
    // RMS, boosted so normal speech fills most of the height.
    const level = Math.min(1, Math.sqrt(sum / samples.length) * 4);
    if (now - lastPush > 70) {
      levels.shift();
      levels.push(level);
      lastPush = now;
    } else {
      levels[levels.length - 1] = Math.max(levels[levels.length - 1], level);
    }

    const canvas = document.getElementById("voice-meter");
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = getComputedStyle(canvas).color;
    const slot = w / METER_BARS;
    const barW = Math.max(2, slot * 0.55);
    levels.forEach((l, i) => {
      const barH = Math.max(3, l * h);
      const x = i * slot + (slot - barW) / 2;
      const y = (h - barH) / 2;
      g.beginPath();
      if (g.roundRect) g.roundRect(x, y, barW, barH, barW / 2);
      else g.rect(x, y, barW, barH);
      g.fill();
    });
  };
  meterFrame = requestAnimationFrame(draw);
}

function stopLevelMeter() {
  if (meterFrame) cancelAnimationFrame(meterFrame);
  meterFrame = null;
  if (meterAudioContext) meterAudioContext.close().catch(() => {});
  meterAudioContext = null;
}

function audioFileName(mime, kind) {
  const ext = /mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm";
  return kind ? `voice-note-${kind}.${ext}` : `voice-note.${ext}`;
}

async function transcribe(kind) {
  const voice = state.voices[kind];
  if (!voice.blob) return;
  voice.status = "transcribing";
  voice.error = null;
  render();
  const body = new FormData();
  body.append("audio", voice.blob, audioFileName(voice.mime, kind));
  body.append("form_type", state.formType || "");
  body.append("note_type", kind);
  // Spelling hints for the transcriber: the customer's name and the deal's
  // line item names, so they come out right on the first try.
  body.append("contact_first_name", state.contact?.firstname || "");
  body.append("contact_last_name", state.contact?.lastname || "");
  const itemNames = [...new Set((state.lineItems || []).map((li) => String(li.name || "").trim()).filter(Boolean))];
  body.append("line_item_names", JSON.stringify(itemNames));
  try {
    const data = await api("transcribe", { method: "POST", body });
    // The note may have been deleted or re-recorded while this was running.
    if (state.voices[kind] !== voice) return;
    voice.transcript = (data.transcript || "").trim();
    voice.summary = (data.summary || "").trim();
    voice.status = "done";
    placeSummaryInNotes(kind, voice.summary, voice.replacesSummary);
    voice.replacesSummary = "";
    saveDraft();
  } catch (e) {
    if (state.voices[kind] !== voice) return;
    voice.status = "error";
    handleApiError(e, (m) => (voice.error = m));
  }
  render();
}

function deleteVoiceNote(kind) {
  if (!window.confirm("Delete this voice note?")) return;
  placeSummaryInNotes(kind, "", state.voices[kind].summary);
  resetVoice(kind);
  saveDraft();
  render();
}

// A voice note's summary lives in its note's text box, where the tech can
// edit it. A new summary goes underneath anything already typed. If the
// previous summary is still there word for word, it's replaced (re-record) or
// removed (delete); once the tech has edited it, it's left alone.
function placeSummaryInNotes(kind, summary, previous) {
  const notes = state.notes[kind];
  if (previous && notes.includes(previous)) {
    state.notes[kind] = notes.replace(previous, summary).replace(/\n{3,}/g, "\n\n").trim();
    return;
  }
  if (!summary) return;
  const typed = notes.trimEnd();
  state.notes[kind] = typed ? `${typed}\n\n${summary}` : summary;
}

// --- signature pad ---
// The canvas is rebuilt on every render (render() replaces #app), so the
// drawing is kept as a PNG data URL in state and painted back after each
// render. Strokes themselves never trigger a render, only pointerup saves.

function mountSignaturePad() {
  const canvas = document.getElementById("signature-pad");
  if (!canvas) return;
  const ratio = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.lineWidth = 2.2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#111827";

  if (state.signatureDataUrl) {
    const img = new Image();
    img.onload = () => ctx.drawImage(img, 0, 0, rect.width, rect.height);
    img.src = state.signatureDataUrl;
  }

  let drawing = false;
  let last = null;
  const point = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drawing = true;
    last = point(e);
    ctx.beginPath();
    ctx.arc(last.x, last.y, 1.1, 0, Math.PI * 2);
    ctx.fillStyle = "#111827";
    ctx.fill();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drawing) return;
    const p = point(e);
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last = p;
  });
  const end = () => {
    if (!drawing) return;
    drawing = false;
    state.signatureDataUrl = canvas.toDataURL("image/png");
    if (state.reviewErrors.signature) {
      delete state.reviewErrors.signature;
      const err = document.getElementById("signature-error");
      if (err) err.remove();
    }
    const placeholder = document.getElementById("signature-placeholder");
    if (placeholder) placeholder.remove();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
}

function clearSignature() {
  state.signatureDataUrl = null;
  render();
}

// --- confirm: build PDF, download, submit ---

function validateReview() {
  const errors = {};
  if (!state.signatureDataUrl) errors.signature = "The customer needs to sign.";
  if (!state.signerName.trim()) errors.signerName = "Enter the name of the person signing.";
  if (state.emailCustomer) {
    const bad = emailRecipientsError(state.emailChips);
    if (bad) errors.customerEmail = bad;
  }
  state.reviewErrors = errors;
  return Object.keys(errors).length === 0;
}

function pdfFileName(signedAt) {
  const form = currentForm();
  const who = (state.values.customer_name || recordDisplayName()).replace(/[^\w\- ]+/g, "").trim();
  return `${form.title} - ${who} - ${signedAt.slice(0, 10)}.pdf`;
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// The notes in NOTE_KINDS order, with their trimmed text and voice note.
function noteSections() {
  return NOTE_KINDS.map((kind) => ({ kind, text: state.notes[kind.key].trim(), voice: state.voices[kind.key] }));
}

function paymentPayload() {
  const field = paymentField();
  if (!field) return null;
  const pay = normalizePayment(state.values[field.key]);
  const amount = parseMoney(pay.check_amount);
  return {
    method: pay.method,
    method_label: paymentMethod(pay.method)?.label || "",
    summary: paymentSummary(pay),
    check_amount: pay.method === "check" && isFinite(amount) ? amount : null,
    check_number: pay.method === "check" ? pay.check_number.trim() : "",
    link_id: pay.link ? pay.link.id : null,
    link_url: pay.link ? pay.link.url : null,
    link_amount: pay.link ? pay.link.amount : null,
    link_paid: pay.link ? pay.link.paid : null,
    outstanding: state.payLink.outstanding,
  };
}

function buildPayload(signedAt) {
  const form = currentForm();
  return {
    form_type: state.formType,
    form_title: form.title,
    record_type: state.record.type,
    record_id: state.record.id,
    record_name: recordDisplayName(),
    contact_id: state.contact?.hs_contact_id || null,
    fields: allFields().map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      // photos travel inside the PDF; the payload only says how many
      value: f.type === "photos" ? readyPhotos(f.key).length : f.type === "units" ? normalizeUnits(state.values[f.key]) : state.values[f.key],
      // units: the same as readable lines, for the HubSpot note
      ...(f.type === "units" ? { text: unitsText(normalizeUnits(state.values[f.key])) } : {}),
      // payment: the same as one readable line
      ...(f.type === "payment" ? { text: paymentSummary(normalizePayment(state.values[f.key])) } : {}),
    })),
    // The install form's payment, for n8n to record (null on the service form).
    payment: paymentPayload(),
    // One entry per note kind, in NOTE_KINDS order. Each recording is sent
    // as its own file part, named by audio_field.
    notes_sections: noteSections().map(({ kind, text, voice }) => ({
      key: kind.key,
      label: kind.label,
      customer_facing: kind.customerFacing,
      text,
      voice_summary: voice.summary || "",
      voice_transcript: voice.transcript || "",
      has_recording: !!voice.blob,
      audio_field: voice.blob ? `audio_${kind.key}` : null,
    })),
    // Older single-note fields, kept so the payload still reads on its own.
    notes: noteSections().filter((n) => n.text).map((n) => `${n.kind.label}:\n${n.text}`).join("\n\n"),
    has_recording: anyVoice((v) => v.blob),
    signer_name: state.signerName.trim(),
    signer_relationship: state.signerRelationship.trim(),
    signed_at: signedAt,
    signed_at_display: formatSignedAt(signedAt),
    tech_name: state.userName || "",
    tech_email: state.userEmail || "",
    email_customer: state.emailCustomer,
    customer_email: state.emailCustomer ? state.emailChips.join(", ") : null,
    email_subject: state.emailCustomer ? state.emailSubject.trim() : null,
    email_note: state.emailCustomer ? state.emailNote.trim() : null,
    pdf_file_name: state.pdfFileName,
  };
}

async function confirmAndSubmit() {
  if (state.submitting) return;
  if (!validateReview()) {
    render();
    return;
  }
  state.submitting = true;
  state.submitError = null;
  render();

  // The PDF is built and downloaded before anything is sent, so the signed
  // copy is safe on the device even if the upload fails.
  if (!state.pdfBlob) {
    const signedAt = new Date().toISOString();
    try {
      state.signedAt = signedAt;
      state.pdfFileName = pdfFileName(signedAt);
      state.pdfBlob = await buildPdf(signedAt);
    } catch (e) {
      console.error(e);
      state.submitting = false;
      state.submitError = "Could not build the PDF. Please try again.";
      render();
      return;
    }
    downloadBlob(state.pdfBlob, state.pdfFileName);
  }

  const body = new FormData();
  body.append("pdf", state.pdfBlob, state.pdfFileName);
  NOTE_KIND_KEYS.forEach((k) => {
    const v = state.voices[k];
    if (v.blob) body.append(`audio_${k}`, v.blob, audioFileName(v.mime, k));
  });
  body.append("payload", JSON.stringify(buildPayload(state.signedAt)));

  try {
    state.result = await api("submit", { method: "POST", body });
    clearDraft();
    state.step = "done";
    window.scrollTo(0, 0);
  } catch (e) {
    handleApiError(e, (m) => (state.submitError = `The PDF downloaded, but saving it didn't go through. ${m}`));
  } finally {
    state.submitting = false;
    render();
  }
}

// Editing after a failed submit invalidates the built PDF.
function invalidatePdf() {
  state.pdfBlob = null;
  state.pdfFileName = null;
  state.signedAt = null;
}

function startAnother() {
  resetAllVoices();
  clearPreview();
  invalidatePdf();
  state.step = "pick";
  state.record = null;
  state.formType = null;
  state.photos = {};
  state.photoNotice = null;
  state.companyCam = emptyCompanyCam();
  photoEpoch++;
  state.payLink = emptyPayLink();
  state.payQrOpen = false;
  payLinkSeq++;
  state.result = null;
  state.completedPdfUrl = null;
  state.searchQuery = "";
  state.searchResults = [];
  setRecordInUrl(null, null);
  render();
}

// --- PDF ---
// Laid out by pdf.js (window.CamoPdf) like California Mobility's package
// templates. Only customer-facing notes go on it: it's the customer's copy.

function displayValue(field, value) {
  if (field.type === "date") return formatDateValue(value);
  return String(value ?? "").trim();
}

// Fetched once at load (so a tech who loses signal later still gets it) and
// again at PDF time if that failed. A missing logo only means a text header,
// never a failed PDF.
let logoBytesPromise = null;
function loadLogoBytes() {
  if (!logoBytesPromise) {
    logoBytesPromise = fetch("./assets/california-mobility-logo.png")
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => null)
      .then((bytes) => {
        if (!bytes) logoBytesPromise = null;
        return bytes;
      });
  }
  return logoBytesPromise;
}
loadLogoBytes();

// The cover's "Your California Mobility contact": the deal's (or ticket's)
// owner in HubSpot, or the signed-in tech when the record has no owner.
function pdfContact() {
  if (state.owner) return { name: state.owner.name || "", email: state.owner.email || "" };
  return { name: state.userName || "", email: state.userEmail || "" };
}

// The pad's PNG is the whole canvas, so ink drawn high up would float above
// the line in the PDF. Crop to the strokes (plus a little room for the pen
// width) so the PDF can sit the signature right on the line.
function trimSignature(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, w, h).data;
      let top = h, left = w, right = -1, bottom = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (px[(y * w + x) * 4 + 3] > 0) {
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            bottom = y;
          }
        }
      }
      if (right < 0) return resolve(dataUrl);
      const pad = Math.round(2 * (window.devicePixelRatio || 1));
      left = Math.max(0, left - pad);
      top = Math.max(0, top - pad);
      right = Math.min(w - 1, right + pad);
      bottom = Math.min(h - 1, bottom + pad);
      const out = document.createElement("canvas");
      out.width = right - left + 1;
      out.height = bottom - top + 1;
      out.getContext("2d").drawImage(c, left, top, out.width, out.height, 0, 0, out.width, out.height);
      resolve(out.toDataURL("image/png"));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

// signedAt null builds the unsigned preview shown on the review page: no
// signature image and no signed date, everything else as the real copy.
async function buildPdf(signedAt) {
  const form = currentForm();
  const preview = !signedAt;
  const photoKey = allFields().find((f) => f.type === "photos")?.key;
  return window.CamoPdf.build({
    kind: state.formType,
    form,
    values: pdfValues(),
    notes: noteSections().filter((n) => n.kind.customerFacing && n.text).map((n) => ({ label: n.kind.label, text: n.text })),
    photos: photoKey ? readyPhotos(photoKey).map((p) => ({ dataUrl: p.dataUrl })) : [],
    signature: {
      pngDataUrl: preview || !state.signatureDataUrl ? null : await trimSignature(state.signatureDataUrl),
      name: preview ? "" : state.signerName.trim(),
      relationship: preview ? "" : state.signerRelationship.trim(),
      signedAtIso: preview ? null : signedAt,
      signedAtDisplay: preview ? "" : formatSignedAt(signedAt),
    },
    tech: { name: state.userName || "", email: state.userEmail || "" },
    contact: pdfContact(),
    company: window.FORM_COMPANY,
    warranty: window.FORM_WARRANTY,
    logoBytes: await loadLogoBytes(),
    docTitle: `${form.title}: ${recordDisplayName()}`,
  });
}

// --- PDF preview on the review page ---
// The review page shows the customer's copy itself: the unsigned PDF, built
// by the same buildPdf() as the real one, with each page drawn to an image
// by PDF.js (vendor/pdfjs, legacy build so older iPadOS works; loaded only
// when the review page first opens). Images rather than live canvases
// because render() replaces #app on every change. Safari can't be relied on
// to show a PDF inline, which is why this doesn't use an iframe.

// A page image is drawn at its shown width times the screen's pixel density
// (sharp on a retina iPad), capped so a page stays a modest canvas for iOS.
const PDF_PREVIEW_MAX_PX = 2000;
const PDF_PREVIEW_MAX_CSS_WIDTH = 1000; // .app-main--review in styles.css

function previewDrawWidth() {
  const shown = Math.min(PDF_PREVIEW_MAX_CSS_WIDTH, root.clientWidth || PDF_PREVIEW_MAX_CSS_WIDTH);
  return Math.min(PDF_PREVIEW_MAX_PX, Math.round(shown * (window.devicePixelRatio || 1)));
}
let pdfjsPromise = null;
let previewRun = 0;

function emptyPreview() {
  return { status: "idle", pages: [], total: 0, pdfUrl: null, error: null }; // idle | loading | ready | error
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("./vendor/pdfjs/pdf.min.mjs")
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", document.baseURI).href;
        return lib;
      })
      .catch((e) => {
        pdfjsPromise = null;
        throw e;
      });
  }
  return pdfjsPromise;
}

function clearPreview() {
  previewRun += 1;
  const old = state.preview;
  if (old) {
    old.pages.forEach((url) => URL.revokeObjectURL(url));
    if (old.pdfUrl) URL.revokeObjectURL(old.pdfUrl);
  }
  state.preview = emptyPreview();
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not draw the page"))), "image/png");
  });
}

// Resolves true once this run finished (ready or error), false if a newer
// run or clearPreview replaced it. Pages appear one by one as they're drawn. Only the preview's own slot in
// the page is updated (syncPreviewDom), not the whole review page, so a
// signature being drawn is never interrupted.
async function buildPreview() {
  clearPreview();
  const run = previewRun;
  state.preview.status = "loading";
  render();
  const pages = [];
  let pdfUrl = null;
  let loadingTask = null;
  try {
    const [blob, pdfjs] = await Promise.all([buildPdf(null), loadPdfjs()]);
    if (run !== previewRun) return false;
    pdfUrl = URL.createObjectURL(blob);
    loadingTask = pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) });
    const pdfDoc = await loadingTask.promise;
    const drawWidth = previewDrawWidth();
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: drawWidth / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
      pages.push(URL.createObjectURL(await canvasToBlob(canvas)));
      canvas.width = canvas.height = 0; // let iOS free the canvas memory now
      page.cleanup();
      if (run !== previewRun) break;
      state.preview = { status: "loading", pages: pages.slice(), total: pdfDoc.numPages, pdfUrl, error: null };
      syncPreviewDom();
    }
    if (run !== previewRun) throw new Error("stale");
    state.preview = { status: "ready", pages, total: pages.length, pdfUrl, error: null };
  } catch (e) {
    pages.forEach((url) => URL.revokeObjectURL(url));
    if (run !== previewRun) {
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      return false;
    }
    console.error(e);
    // Keep the PDF itself if it built, so "Open full size" still works.
    state.preview = { status: "error", pages: [], total: 0, pdfUrl, error: "Couldn't show the preview here." };
  } finally {
    // PDF.js 6 frees the document and its worker through the loading task.
    if (loadingTask) loadingTask.destroy().catch(() => {});
  }
  syncPreviewDom();
  return true;
}

// Brings #pdf-preview-slot up to date with state.preview. While pages are
// arriving it only adds the new page images, so the ones already shown
// aren't reloaded.
function syncPreviewDom() {
  const slot = document.getElementById("pdf-preview-slot");
  if (!slot) {
    if (state.step === "review") render();
    return;
  }
  const p = state.preview || emptyPreview();
  const box = slot.querySelector(".pdf-preview");
  if (!box || !p.pages.length || p.status === "error") {
    slot.innerHTML = previewHtml();
    return;
  }
  const shown = box.querySelectorAll(".pdf-preview__page").length;
  const more = box.querySelector(".pdf-preview__more");
  p.pages.slice(shown).forEach((url, j) => {
    const img = document.createElement("img");
    img.className = "pdf-preview__page";
    img.src = url;
    img.alt = `Page ${shown + j + 1} of ${p.total}`;
    if (more) box.insertBefore(img, more);
    else box.appendChild(img);
  });
  if (p.status === "loading") {
    if (more) more.innerHTML = previewMoreHtml(p);
  } else {
    if (more) more.remove();
    if (!slot.querySelector(".pdf-preview__actions")) slot.insertAdjacentHTML("beforeend", previewActionsHtml(p));
  }
}

function openPreviewPdf() {
  if (state.preview.pdfUrl) window.open(state.preview.pdfUrl, "_blank");
}

// --- views ---

function loginHtml() {
  const busy = state.authLoading || state.checkingSession;
  return `
    <div class="login-card">
      <h2 class="login-card__title">Sign in required</h2>
      <p class="login-card__subtitle">Sign in with your Google account to open the completion forms.</p>
      <div class="stack-3">
        ${busy
          ? `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Signing you in…</div>`
          : `<div id="google-signin-button"></div>`}
        ${state.authError ? `<p class="form-error">${escapeHtml(state.authError)}</p>` : ""}
      </div>
    </div>
  `;
}

function sessionExpiredHtml() {
  if (!state.sessionExpired) return "";
  return `
    <div class="forms-notice forms-notice--warn">
      <div>
        <strong>Your sign-in expired.</strong> Sign in again to keep going. Nothing you've filled in is lost.
        ${state.sessionExpiredMessage ? `<p class="form-error">${escapeHtml(state.sessionExpiredMessage)}</p>` : ""}
        ${state.authLoading ? `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Signing you in…</div>` : ""}
      </div>
      <div id="google-signin-button"></div>
    </div>
  `;
}

function searchResultHtml(r) {
  return `
    <button type="button" class="option-card" data-action="choose-record" data-id="${escapeHtml(r.id)}" ${state.recordLoading ? "disabled" : ""}>
      <div class="option-card__row">
        <div class="option-card__body">
          <div class="option-card__title">${escapeHtml(r.name || `Record ${r.id}`)}</div>
          <div class="option-card__description">${escapeHtml([`ID ${r.id}`, r.subtitle].filter(Boolean).join(" · "))}</div>
        </div>
      </div>
    </button>
  `;
}

function pickHtml() {
  // While a picked record loads, the picker stays exactly as it was (same
  // box, same results), locked, with "Loading form…" and a spinner below.
  const locked = state.recordLoading ? "disabled" : "";
  const trimmed = state.searchQuery.trim();
  let results = "";
  if (state.searchLoading) {
    results = `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Searching…</div>`;
  } else if (state.searchError) {
    results = `<p class="form-error">${escapeHtml(state.searchError)}</p>`;
  } else if (trimmed.length >= 2 && state.searchResults.length === 0 && state.searchedFor === `${state.pickType}:${trimmed}`) {
    results = `<p class="muted-text search-empty">Nothing found for "${escapeHtml(trimmed)}".</p>`;
  } else if (state.searchResults.length) {
    results = `<div class="stack-2 deal-results">${state.searchResults.map(searchResultHtml).join("")}</div>`;
  }
  const formTitle = window.FORM_DEFS[FORM_FOR_RECORD_TYPE[state.pickType]].title;
  const placeholder = state.pickType === "deal" ? "Search by deal name or record ID…" : "Search by subject, customer, contact, deal or ticket ID…";

  return `
    <div class="login-card login-card--wide">
      <h2 class="login-card__title">Completion forms</h2>
      <p class="login-card__subtitle">Pick the HubSpot record this job belongs to. Installs close out a deal, service calls close out a service ticket.</p>
      ${state.recordError ? `<p class="form-error">${escapeHtml(state.recordError)}</p>` : ""}
      <div class="stack-3">
        <div class="segmented forms-type-toggle" role="tablist">
          ${["deal", "ticket"].map((t) => `
            <button type="button" role="tab" aria-selected="${state.pickType === t}"
              class="segmented__btn ${state.pickType === t ? "segmented__btn--active" : ""}"
              data-action="set-pick-type" data-type="${t}" ${locked}>
              ${escapeHtml(window.FORM_DEFS[FORM_FOR_RECORD_TYPE[t]].title)}
            </button>`).join("")}
        </div>
        <p class="muted-text">${escapeHtml(formTitle)} opens from a ${escapeHtml(RECORD_TYPE_LABEL[state.pickType].toLowerCase())}.</p>
        <div>
          <input type="text" id="record-search" data-action="search" ${FIELD_NO_AUTOFILL_ATTRS}
            class="input input--block" placeholder="${placeholder}" value="${escapeHtml(state.searchQuery)}" ${locked} />
          ${results}
          ${state.recordLoading ? `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Loading form…</div>` : ""}
        </div>
      </div>
    </div>
  `;
}

function recordBannerHtml() {
  const form = currentForm();
  // The record name links to its HubSpot page in a new tab; the line
  // underneath shows the product (the record's, else the form's) and contact.
  const nameText = escapeHtml(recordDisplayName());
  const recordUrl = hubspotRecordUrl(state.record.type, state.record.id);
  const nameHtml = recordUrl ? `<a href="${escapeHtml(recordUrl)}" target="_blank" rel="noopener noreferrer">${nameText}</a>` : nameText;
  const units = formUnits();
  const parts = [(units && unitsSummary(units)) || dealProductWords() || productWords(state.values.product)];
  if (state.contact) parts.push([state.contact.firstname, state.contact.lastname].filter(Boolean).join(" "));
  const subline = parts.filter(Boolean).join(" · ");
  return `
    <div class="deal-banner">
      <div class="deal-banner__text">
        <strong>${escapeHtml(form.title)}</strong> for ${nameHtml}
        ${subline ? `<div class="muted-text">${escapeHtml(subline)}</div>` : ""}
      </div>
      ${state.step === "fill" ? `<button type="button" class="btn btn--muted deal-banner__change" data-action="change-record">Change</button>` : ""}
    </div>
  `;
}

// CompanyCam photo picker. Photos can't be uploaded here: the tech uploads
// them to the deal's CompanyCam project, then picks up to `max` of them.
function photosFieldHtml(field, label, error) {
  const key = escapeHtml(field.key);
  const max = field.max || 4;
  const picked = state.photos[field.key] || [];
  const project = companyCamProject();
  const cc = state.companyCam;
  const pickedIndex = (id) => picked.findIndex((p) => p.id === id);

  const tile = (photo, pickedPhoto) => {
    const id = String(photo.id);
    const n = pickedIndex(id);
    const isPicked = n !== -1;
    const status = pickedPhoto?.status;
    const thumb = photo.thumb || pickedPhoto?.thumb || "";
    const when = photo.captured_at ? new Date(photo.captured_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
    return `
      <div class="cc-photo ${isPicked ? "cc-photo--picked" : ""} ${status === "error" ? "cc-photo--error" : ""}">
        <button type="button" class="cc-photo__pick" data-action="toggle-photo" data-key="${key}" data-id="${escapeHtml(id)}" aria-pressed="${isPicked}" aria-label="${isPicked ? `Unpick photo ${n + 1}` : `Pick photo${when ? ` from ${escapeHtml(when)}` : ""}`}">
          ${thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span class="cc-photo__none">No preview</span>`}
          ${isPicked ? `<span class="cc-photo__badge" aria-hidden="true">${n + 1}</span>` : ""}
        </button>
        ${status === "error" ? `
          <p class="cc-photo__error">${escapeHtml(pickedPhoto.error || "Couldn't load.")}</p>
          <button type="button" class="btn btn--muted cc-photo__retry" data-action="retry-photo" data-key="${key}" data-id="${escapeHtml(id)}">Retry</button>` : ""}
      </div>`;
  };

  // Picked photos no longer in the list (removed from CompanyCam, or the
  // list hasn't loaded) still show first, so they can be unpicked.
  const listIds = new Set(cc.photos.map((p) => String(p.id)));
  const orphans = picked.filter((p) => !listIds.has(p.id));
  const tiles = [
    ...orphans.map((p) => tile({ id: p.id, thumb: p.thumb }, p)),
    ...cc.photos.map((p) => tile(p, picked.find((x) => x.id === String(p.id)))),
  ].join("");

  let listNote = "";
  if (!project) listNote = `<p class="muted-text">This deal has no CompanyCam project link ("Eval Photos Link" in HubSpot), so there are no photos to pick.</p>`;
  else if (cc.status === "loading" && !cc.photos.length) listNote = `<p class="muted-text cc-photos__loading"><span class="spinner" aria-hidden="true"></span> Loading photos from CompanyCam…</p>`;
  else if (cc.status === "error") listNote = `<p class="form-error">${escapeHtml(cc.error || "Could not load the CompanyCam photos.")}</p>`;
  else if (cc.status === "done" && !cc.photos.length) listNote = `<p class="muted-text">No photos in this CompanyCam project yet. Upload them in CompanyCam, then tap Refresh photos.</p>`;

  return `
    <div class="field field--full ${error ? "field--error" : ""}">
      <span class="field__label">${label}</span>
      <div class="cc-notice">
        <p><strong>Photos can't be uploaded here.</strong> Upload them to the CompanyCam project first, then pick up to ${max} below for the PDF.</p>
        ${project ? `
          <div class="cc-notice__actions">
            <a class="btn btn--muted" href="${escapeHtml(project.url)}" target="_blank" rel="noopener noreferrer">Open the CompanyCam project</a>
            <button type="button" class="btn btn--muted" data-action="refresh-cc-photos" ${cc.status === "loading" ? "disabled" : ""}>${cc.status === "loading" ? "Refreshing…" : "Refresh photos"}</button>
          </div>` : ""}
      </div>
      ${listNote}
      ${tiles ? `<div class="photo-grid cc-photos">${tiles}</div>` : ""}
      ${project || picked.length ? `<p class="muted-text">${picked.length} of ${max} picked. Don't see a photo? Upload it in CompanyCam, then tap Refresh photos.</p>` : ""}
      ${state.photoNotice ? `<p class="form-error">${escapeHtml(state.photoNotice)}</p>` : ""}
      ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
    </div>
  `;
}

function fieldHtml(field) {
  const id = `field-${field.key}`;
  const value = state.values[field.key];
  const error = state.errors[field.key];
  const label = `${escapeHtml(field.label)}${field.required ? ' <span class="field__req" aria-hidden="true">*</span>' : ""}`;
  let control;

  if (field.type === "photos") return photosFieldHtml(field, label, error);
  if (field.type === "units") return unitsFieldHtml(field, label, error);
  if (field.type === "payment") return paymentFieldHtml(field, label, error);

  if (field.type === "checklist") {
    const ticked = Array.isArray(value) ? value : [];
    control = `<div class="checklist">${field.options.map((option, i) => `
      <label class="checklist__item">
        <input type="checkbox" id="${id}-${i}" data-action="toggle-check" data-key="${escapeHtml(field.key)}" data-index="${i}"
          ${ticked.includes(optionLabel(option)) ? "checked" : ""} />
        <span>${escapeHtml(optionLabel(option))}${option.detail ? `<span class="checklist__detail">${escapeHtml(fillFormText(option.detail))}</span>` : ""}</span>
      </label>`).join("")}</div>`;
    return `
      <fieldset class="field field--full ${error ? "field--error" : ""}">
        <legend class="field__label">${label}</legend>
        ${control}
        ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
      </fieldset>
    `;
  }

  const common = `id="${id}" data-field="${escapeHtml(field.key)}" ${FIELD_NO_AUTOFILL_ATTRS}`;
  if (field.type === "textarea") {
    control = `<textarea ${common} class="input input--block field__textarea" rows="3">${escapeHtml(value)}</textarea>`;
  } else if (field.type === "select") {
    control = `<select ${common} class="input input--block">
      <option value="">Choose…</option>
      ${field.options.map((o) => `<option value="${escapeHtml(o)}" ${o === value ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}
    </select>`;
  } else {
    // Dates use the CPQ's Flatpickr calendar (see mountDatePickers), so the
    // input stays a readonly text box holding the Y-m-d value.
    if (field.type === "date") {
      control = `<input type="text" readonly ${common} data-date-picker class="input input--block" value="${escapeHtml(value)}" />`;
      return fieldWrapHtml(field, id, label, control, error);
    }
    const type = ["tel", "email", "number"].includes(field.type) ? field.type : "text";
    const extra = [
      field.placeholder ? `placeholder="${escapeHtml(field.placeholder)}"` : "",
      field.type === "number" ? 'min="0" step="1" inputmode="numeric"' : "",
    ].join(" ");
    control = `<input type="${type}" ${common} ${extra} class="input input--block" value="${escapeHtml(value)}" />`;
  }
  return fieldWrapHtml(field, id, label, control, error);
}

// The install form's stairlifts: one card per unit, prefilled from the
// deal's stairlift line items (see unitsPrefill()).
function unitsFieldHtml(field, label, error) {
  const key = escapeHtml(field.key);
  const units = normalizeUnits(state.values[field.key]);
  const many = units.length > 1;
  const req = field.required ? ' <span class="field__req" aria-hidden="true">*</span>' : "";
  const input = (u, i, prop, text, half) => {
    const id = `field-${field.key}-${i}-${prop}`;
    const missing = error && !u[prop].trim();
    const attrs = `id="${id}" data-action="set-unit" data-key="${key}" data-index="${i}" data-prop="${prop}" ${FIELD_NO_AUTOFILL_ATTRS}`;
    const control = prop === "stairlift_type"
      ? `<select ${attrs} class="input input--block">
          <option value="">Choose…</option>
          ${(field.typeOptions || []).map((o) => `<option value="${escapeHtml(o)}" ${o === u[prop] ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}
        </select>`
      : `<input type="text" ${attrs} class="input input--block" value="${escapeHtml(u[prop])}" />`;
    return `
      <div class="field ${half ? "field--half" : "field--full"} ${missing ? "field--error" : ""}">
        <label class="field__label" for="${id}">${text}${req}</label>
        ${control}
      </div>`;
  };
  const cards = units.map((u, i) => `
    <div class="unit-card">
      ${many ? `
        <div class="unit-card__head">
          <strong>Stairlift ${i + 1}</strong>
          <button type="button" class="btn btn--muted unit-card__remove" data-action="remove-unit" data-key="${key}" data-index="${i}">Remove</button>
        </div>` : ""}
      <div class="unit-card__fields">
        ${input(u, i, "product", "Product", false)}
        ${input(u, i, "manufacturer", "Manufacturer", true)}
        ${input(u, i, "serial_numbers", "Serial number", true)}
        ${input(u, i, "stairlift_type", "Stairlift type", true)}
      </div>
    </div>`).join("");
  return `
    <fieldset class="field field--full units">
      <legend class="field__label">${escapeHtml(field.label)}${many ? ` (${units.length})` : ""}</legend>
      ${cards}
      <button type="button" class="btn btn--muted units__add" data-action="add-unit" data-key="${key}">Add another stairlift</button>
      ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
    </fieldset>
  `;
}

// The install form's payment type, see "payment" above.
function paymentFieldHtml(field, label, error) {
  const key = escapeHtml(field.key);
  const pay = normalizePayment(state.values[field.key]);
  const p = state.payLink;
  const method = paymentMethod(pay.method);
  const outstandingText = p.outstanding != null ? `Amount outstanding on the deal: ${formatMoney(p.outstanding)}` : "";
  const radios = PAYMENT_METHODS.map((m, i) => `
    <label class="checklist__item">
      <input type="radio" name="payment-method-${key}" id="field-${key}-method-${i}" data-action="set-payment-method"
        data-key="${key}" value="${m.value}" ${pay.method === m.value ? "checked" : ""} />
      <span>${escapeHtml(m.label)}${m.note ? `<span class="checklist__detail">${escapeHtml(m.note)}</span>` : ""}</span>
    </label>`).join("");

  let detail = "";
  if (method?.online) {
    if (p.busy === "create" || (p.busy === "status" && !pay.link)) {
      detail = `<div class="panel__loading payment__status"><span class="spinner" aria-hidden="true"></span>${p.busy === "create" ? "Making the payment link…" : "Checking the deal…"}</div>`;
    } else if (pay.link) {
      detail = `
        <div class="payment__link ${pay.link.paid ? "payment__link--paid" : ""}">
          <div class="payment__link-head">
            <strong>${pay.link.paid ? "Paid" : "Payment link ready"}</strong>
            <span>${escapeHtml(formatMoney(pay.link.amount))}</span>
          </div>
          <p class="checklist__detail">${pay.link.paid
            ? "The customer has paid through this link."
            : "Open it for the customer to pay by card (adds a 3% processing fee) or bank account (ACH, no fee). One payment only. This turns green by itself once they've paid."}</p>
          <div class="voice__row">
            <a href="${escapeHtml(paymentPageUrl(pay.link.url))}" target="_blank" rel="noopener noreferrer" class="btn ${pay.link.paid ? "btn--muted" : "btn--primary"}">Open the payment page</a>
            ${pay.link.paid ? "" : `<button type="button" class="btn btn--muted" data-action="open-payment-qr" aria-haspopup="dialog">Show QR code</button>`}
          </div>
        </div>`;
    } else if (p.message) {
      detail = `<p class="muted-text payment__status">${escapeHtml(p.message)}</p>`;
    } else if (!p.error && !p.busy) {
      // e.g. the draft's link was for an amount that has since changed
      detail = `
        <p class="muted-text payment__status">${escapeHtml(outstandingText || "No payment link yet.")}</p>
        <div class="voice__row"><button type="button" class="btn btn--primary" data-action="retry-payment-link">Make the payment link</button></div>`;
    }
    if (p.error) {
      detail += `
        <p class="form-error">${escapeHtml(p.error)}</p>
        <div class="voice__row"><button type="button" class="btn btn--muted" data-action="retry-payment-link" ${p.busy ? "disabled" : ""}>Try again</button></div>`;
    }
  } else if (pay.method === "check") {
    const idA = `field-${key}-check_amount`;
    const idN = `field-${key}-check_number`;
    const amountMissing = error && !isFinite(parseMoney(pay.check_amount));
    detail = `
      <div class="forms-notice payment__notice">
        <span><strong>Only if you have the check in hand.</strong> If the customer will mail or drop off a check later, choose
        <button type="button" class="payment__link-button" data-action="pick-payment-later" data-key="${key}">Payment coming later</button> instead.</span>
      </div>
      <div class="field-grid">
        <div class="field field--half ${amountMissing ? "field--error" : ""}">
          <label class="field__label" for="${idA}">Check amount <span class="field__req" aria-hidden="true">*</span></label>
          <input type="text" inputmode="decimal" id="${idA}" data-action="set-payment-check" data-key="${key}" data-prop="check_amount"
            ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block" placeholder="0.00" value="${escapeHtml(pay.check_amount)}" />
          ${outstandingText ? `<p class="checklist__detail">${escapeHtml(outstandingText)}</p>` : ""}
        </div>
        <div class="field field--half">
          <label class="field__label" for="${idN}">Check number</label>
          <input type="text" id="${idN}" data-action="set-payment-check" data-key="${key}" data-prop="check_number"
            ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block" value="${escapeHtml(pay.check_number)}" />
        </div>
      </div>`;
  } else if (pay.method === "later") {
    detail = `<p class="muted-text payment__status">Nothing is collected now. The office follows up on the final payment.</p>`;
  }

  return `
    <fieldset class="field field--full payment">
      <legend class="field__label">${label}</legend>
      <div class="checklist">${radios}</div>
      ${detail}
      ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
    </fieldset>
  `;
}

// The payment page as a QR code in a full-screen modal, for the customer to
// scan with their phone's camera and pay on their own phone (same URL as
// "Open the payment page", email filled in). vendor/qrcode.js draws it as an
// inline SVG. The modal lives on <body>, outside #app, so render() doesn't
// rebuild it (no flicker from the payment poll); syncPayQrModal() runs after
// every render and only redraws when the URL changes. It's a white card over
// a dimmed page (a click on the backdrop closes it). A web page can't set the
// screen's brightness; the modal holds a screen wake lock so the screen
// doesn't dim or sleep while the customer scans.
let payQrModalEl = null;
let payQrUrl = null;
let payQrWakeLock = null;
let payQrReturnFocus = null;

function payQrCurrentUrl() {
  if (!state.payQrOpen || !state.authed || !["fill", "review"].includes(state.step)) return null;
  const field = paymentField();
  if (!field) return null;
  const pay = normalizePayment(state.values[field.key]);
  if (!paymentMethod(pay.method)?.online || !pay.link || pay.link.paid || !pay.link.url) return null;
  return paymentPageUrl(pay.link.url);
}

// index.html loads vendor/qrcode.js, but a page cached from before it was
// added (seen 2026-12-16: a stale index.html with the new app.js) won't
// have it, so the modal loads it itself when it's missing.
let qrLibPromise = null;
let qrLibFailed = false; // this open's load failed; shows the error, retried on the next open

function ensureQrLib() {
  if (window.qrSvg) return Promise.resolve(true);
  if (!qrLibPromise) {
    qrLibPromise = new Promise((resolve) => {
      const el = document.createElement("script");
      el.src = new URL("./vendor/qrcode.js", document.baseURI).href;
      el.onload = () => resolve(!!window.qrSvg);
      el.onerror = () => {
        qrLibPromise = null; // let a later open try again
        resolve(false);
      };
      document.head.appendChild(el);
    });
  }
  return qrLibPromise;
}

function payQrModalHtml(url) {
  if (!window.qrSvg && qrLibPromise) {
    return `
    <div class="pay-qr__sheet" role="dialog" aria-modal="true" aria-label="Payment QR code">
      <div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Drawing the QR code…</div>
      <button type="button" class="btn btn--muted pay-qr__close" data-action="close-payment-qr">Close</button>
    </div>`;
  }
  let svg = "";
  try {
    svg = window.qrSvg ? window.qrSvg(url) : "";
  } catch (e) {
    console.error("Payment QR code failed", e);
    svg = "";
  }
  const field = paymentField();
  const pay = field ? normalizePayment(state.values[field.key]) : null;
  const amount = pay?.link ? formatMoney(pay.link.amount) : "";
  return `
    <div class="pay-qr__sheet" role="dialog" aria-modal="true" aria-labelledby="pay-qr-title">
      <h2 id="pay-qr-title" class="pay-qr__title">Scan to pay${amount ? ` ${escapeHtml(amount)}` : ""}</h2>
      ${svg
        ? `<div class="pay-qr__code" role="img" aria-label="QR code for the payment page">${svg}</div>
           <p class="pay-qr__hint">Point your phone's camera at the code, then tap the link that pops up to pay by card or bank account.</p>`
        : `<p class="form-error">Couldn't draw the QR code. Close this and use "Open the payment page" instead.</p>`}
      <button type="button" class="btn btn--primary pay-qr__close" data-action="close-payment-qr">Close</button>
    </div>`;
}

async function payQrRequestWakeLock() {
  if (!payQrModalEl || payQrWakeLock || document.visibilityState !== "visible" || !navigator.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!payQrModalEl) {
      lock.release().catch(() => {});
      return;
    }
    payQrWakeLock = lock;
    lock.addEventListener("release", () => {
      if (payQrWakeLock === lock) payQrWakeLock = null;
    });
  } catch (e) {
    // not allowed (battery saver, unsupported): the modal still works
  }
}

function syncPayQrModal() {
  const url = payQrCurrentUrl();
  if (!url) {
    // closed, or the link went away / got paid: drop the modal
    if (state.payQrOpen && !payQrModalEl) state.payQrOpen = false;
    if (payQrModalEl) closePayQrModal();
    return;
  }
  if (!payQrModalEl) {
    payQrReturnFocus = document.activeElement;
    payQrModalEl = document.createElement("div");
    payQrModalEl.className = "pay-qr";
    // a click on the dimmed backdrop (not the card) closes it
    payQrModalEl.addEventListener("click", (e) => {
      if (e.target === payQrModalEl) closePayQrModal();
    });
    document.body.appendChild(payQrModalEl);
    document.body.classList.add("pay-qr-open");
    const shell = document.querySelector(".app-shell");
    if (shell) shell.inert = true;
    payQrUrl = null;
    payQrRequestWakeLock();
  }
  if (!window.qrSvg && !qrLibPromise && !qrLibFailed) {
    // start loading, show the spinner, then draw once it's in
    ensureQrLib().then((ok) => {
      qrLibFailed = !ok;
      payQrUrl = null;
      if (payQrModalEl) syncPayQrModal();
    });
    payQrUrl = null;
  }
  const drawn = window.qrSvg ? url : `${qrLibPromise ? "loading" : "failed"}:${url}`;
  if (payQrUrl !== drawn) {
    payQrUrl = drawn;
    payQrModalEl.innerHTML = payQrModalHtml(url);
    payQrModalEl.querySelector(".pay-qr__close")?.focus({ preventScroll: true });
  }
}

function closePayQrModal() {
  state.payQrOpen = false;
  if (payQrModalEl) {
    payQrModalEl.remove();
    payQrModalEl = null;
  }
  payQrUrl = null;
  qrLibFailed = false;
  document.body.classList.remove("pay-qr-open");
  const shell = document.querySelector(".app-shell");
  if (shell) shell.inert = false;
  if (payQrWakeLock) {
    payQrWakeLock.release().catch(() => {});
    payQrWakeLock = null;
  }
  // back to the "Show QR code" button (render() may have replaced it)
  const back = payQrReturnFocus?.isConnected ? payQrReturnFocus : root.querySelector('[data-action="open-payment-qr"]');
  payQrReturnFocus = null;
  back?.focus?.({ preventScroll: true });
}

// The browser drops a wake lock when the tab is hidden; take it back on return.
document.addEventListener("visibilitychange", () => {
  if (payQrModalEl && document.visibilityState === "visible") payQrRequestWakeLock();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && payQrModalEl) {
    e.preventDefault();
    closePayQrModal();
  }
});

function fieldWrapHtml(field, id, label, control, error) {
  return `
    <div class="field ${field.half ? "field--half" : "field--full"} ${error ? "field--error" : ""}">
      <label class="field__label" for="${id}">${label}</label>
      ${control}
      ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
    </div>
  `;
}

// Same Flatpickr setup as the CPQ's expiration date (renderExpirationDatePicker
// in ../cpq/app.js, vendored under ../cpq/vendor/, styled by the flatpickr
// overrides in ../cpq/styles.css): an on-brand calendar instead of the
// unstyleable native date popup. render() replaces #app's innerHTML, so the
// old instances are destroyed and fresh ones attached after every render.
let datePickers = [];

function mountDatePickers() {
  datePickers.forEach((p) => p.destroy());
  datePickers = [];
  if (!window.flatpickr) return;
  root.querySelectorAll("input[data-date-picker]").forEach((el) => {
    const key = el.dataset.field;
    const id = el.id;
    const picker = window.flatpickr(el, {
      dateFormat: "Y-m-d",
      altInput: true,
      altFormat: "M j, Y",
      altInputClass: "input input--block",
      defaultDate: el.value || undefined,
      disableMobile: true,
      onChange: (_dates, dateStr) => {
        setFieldValue(key, dateStr);
        const wrap = picker.altInput?.closest(".field--error");
        if (wrap && !fieldError(allFields().find((f) => f.key === key), dateStr)) {
          wrap.classList.remove("field--error");
          wrap.querySelector(".field__error")?.remove();
        }
      },
    });
    // Keep the <label for> and focus restore pointing at the visible input.
    if (picker.altInput) {
      picker.input.removeAttribute("id");
      picker.altInput.id = id;
    }
    datePickers.push(picker);
  });
}

function voiceHtml(kind) {
  const v = state.voices[kind];
  const otherRecording = recordingKind && recordingKind !== kind ? noteKind(recordingKind) : null;
  let body = "";
  if (v.status === "recording") {
    body = `
      <div class="voice__recording">
        <span class="voice__dot" aria-hidden="true"></span>
        <span class="voice__status">Recording <span id="voice-timer">${formatSeconds(v.seconds)}</span></span>
        <canvas id="voice-meter" class="voice__meter" aria-hidden="true"></canvas>
      </div>
      <div class="voice__row">
        <button type="button" class="btn btn--primary" data-action="stop-recording">Done</button>
        <button type="button" class="btn btn--muted" data-action="restart-recording">Restart</button>
        <button type="button" class="btn btn--muted" data-action="cancel-recording">Cancel</button>
      </div>`;
  } else if (v.status === "transcribing") {
    body = `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Transcribing and summarizing…</div>`;
  } else if (v.status === "done") {
    body = `
      ${v.url ? `<audio class="voice__audio" controls src="${v.url}"></audio>` : `<p class="muted-text">Recording not kept on this device after a reload; its transcript is below.</p>`}
      ${v.transcript ? `<details class="voice__block"><summary class="field__label">Full transcript</summary><p>${escapeHtml(v.transcript)}</p></details>` : ""}
      <div class="voice__row">
        <button type="button" class="btn btn--muted" data-action="start-recording" data-kind="${kind}" ${otherRecording ? "disabled" : ""}>Record again</button>
        <button type="button" class="btn btn--muted" data-action="delete-voice" data-kind="${kind}">Delete</button>
      </div>`;
  } else {
    body = `
      ${v.error ? `<p class="form-error">${escapeHtml(v.error)}</p>` : ""}
      <div class="voice__row">
        <button type="button" class="btn btn--gold" data-action="start-recording" data-kind="${kind}" ${otherRecording ? "disabled" : ""}>${micIcon()} Record a voice note</button>
        ${v.status === "error" && v.blob ? `<button type="button" class="btn btn--muted" data-action="retry-transcribe" data-kind="${kind}">Try transcribing again</button>` : ""}
      </div>`;
  }
  const busy = otherRecording && v.status !== "recording"
    ? `<p class="muted-text">Recording in ${escapeHtml(otherRecording.tab)}. Stop it to record here.</p>`
    : "";
  return `<div class="voice">${body}${busy}</div>`;
}

// What a tab shows next to its label: a pulsing dot while recording, a
// spinner while transcribing, a small dot once it has anything in it.
function noteTabMarkHtml(key) {
  const v = state.voices[key];
  if (v.status === "recording") return `<span class="notes-tab__mark notes-tab__mark--rec" aria-label="recording"></span>`;
  if (v.status === "transcribing") return `<span class="spinner notes-tab__spinner" aria-label="transcribing"></span>`;
  if (v.status === "error") return `<span class="notes-tab__mark notes-tab__mark--error" aria-label="voice note failed"></span>`;
  if (state.notes[key].trim() || v.status === "done") return `<span class="notes-tab__mark" aria-label="has notes"></span>`;
  return "";
}

function eyeIcon() {
  return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
}

function lockIcon() {
  return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
}

// The notes share one panel: a tab strip, then the open note's text
// box and voice note. One box at a time keeps the form short on a phone;
// the marks on the tabs show which notes have something in them.
function notesHtml() {
  const kind = noteKind(state.notesTab);
  return `
    <section class="panel forms-section">
      <h2 class="section-title">Notes</h2>
      <div class="segmented notes-tabs" role="tablist" aria-label="Notes">
        ${NOTE_KINDS.map((k) => `
          <button type="button" role="tab" id="notes-tab-${k.key}" aria-controls="notes-panel" aria-selected="${k.key === kind.key}"
            class="segmented__btn notes-tab ${k.key === kind.key ? "segmented__btn--active" : ""}"
            data-action="set-notes-tab" data-kind="${k.key}">
            ${k.customerFacing ? "" : lockIcon()}<span>${escapeHtml(k.tab)}</span>${noteTabMarkHtml(k.key)}
          </button>`).join("")}
      </div>
      <div id="notes-panel" class="notes-panel" role="tabpanel" aria-labelledby="notes-tab-${kind.key}">
        <div class="field field--full">
          <div class="notes-panel__head">
            <label class="field__label" for="field-notes-${kind.key}">${escapeHtml(kind.label)}</label>
            <span class="notes-badge ${kind.customerFacing ? "" : "notes-badge--internal"}">
              ${kind.customerFacing ? `${eyeIcon()} On customer's copy` : `${lockIcon()} Team only`}
            </span>
          </div>
          <textarea id="field-notes-${kind.key}" data-action="set-notes" data-kind="${kind.key}" ${FIELD_NO_AUTOFILL_ATTRS}
            class="input input--block field__textarea" rows="4" placeholder="${escapeHtml(kind.hint)}">${escapeHtml(state.notes[kind.key])}</textarea>
        </div>
        ${voiceHtml(kind.key)}
      </div>
    </section>
  `;
}

function micIcon() {
  return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/></svg>`;
}

// A form section's panel. Sections marked afterNotes (Payment) go after
// the Notes panel; the rest go before it, in fields.js order.
function sectionHtml(section) {
  return `
      <section class="panel forms-section">
        <h2 class="section-title">${escapeHtml(section.title)}</h2>
        <div class="field-grid">${section.fields.map(fieldHtml).join("")}</div>
      </section>`;
}

function fillHtml() {
  const form = currentForm();
  const errorCount = Object.keys(state.errors).length;
  return `
    ${recordBannerHtml()}
    ${form.sections.filter((s) => !s.afterNotes).map(sectionHtml).join("")}
    ${notesHtml()}
    ${form.sections.filter((s) => s.afterNotes).map(sectionHtml).join("")}
    <div class="forms-actions">
      ${errorCount ? `<p class="form-error">${errorCount === 1 ? "1 field needs" : `${errorCount} fields need`} attention.</p>` : ""}
      <button type="button" class="btn btn--primary forms-actions__main" data-action="go-review"
        ${anyVoice((v) => v.status === "transcribing") ? 'disabled title="Waiting for the voice note"' : state.preparingPhotos || state.preparingPreview ? "disabled" : ""}>${state.preparingPhotos ? '<span class="spinner" aria-hidden="true"></span> Getting the photos ready…' : state.preparingPreview ? '<span class="spinner" aria-hidden="true"></span> Building the preview…' : "Review and sign"}</button>
    </div>
  `;
}

function previewMoreHtml(p) {
  return `<span class="spinner" aria-hidden="true"></span>Loading page ${p.pages.length + 1} of ${p.total}…`;
}

function previewActionsHtml(p) {
  return p.pdfUrl
    ? `<div class="voice__row pdf-preview__actions"><button type="button" class="btn btn--muted" data-action="open-preview-pdf">Open full size</button></div>`
    : "";
}

// The inside of #pdf-preview-slot; see syncPreviewDom for live updates.
function previewHtml() {
  const p = state.preview || emptyPreview();
  if (p.pages.length) {
    return `
      <div class="pdf-preview">${p.pages.map((url, i) => `
        <img class="pdf-preview__page" src="${url}" alt="Page ${i + 1} of ${p.total}" />`).join("")}
        ${p.status === "loading" ? `<div class="panel__loading pdf-preview__more">${previewMoreHtml(p)}</div>` : ""}
      </div>
      ${p.status === "loading" ? "" : previewActionsHtml(p)}`;
  }
  if (p.status === "error") {
    return `
      <p class="form-error">${escapeHtml(p.error)}</p>
      ${p.pdfUrl ? previewActionsHtml(p) : `<button type="button" class="btn btn--muted" data-action="retry-preview">Try again</button>`}`;
  }
  return `<div class="panel__loading pdf-preview__loading"><span class="spinner" aria-hidden="true"></span>Building the preview…</div>`;
}

function reviewHtml() {
  const form = currentForm();
  const e = state.reviewErrors;
  const internalNotes = noteSections().filter((n) => !n.kind.customerFacing && n.text);
  const locked = state.submitting || !!state.pdfBlob;
  return `
    ${recordBannerHtml()}
    <section class="panel forms-section review">
      <h2 class="section-title">${escapeHtml(form.title)}</h2>
      <p class="muted-text">This is the customer's copy. The signature and the date are added when you confirm.</p>
      <div id="pdf-preview-slot" class="pdf-preview-slot">${previewHtml()}</div>
      ${internalNotes.length ? `
        <div class="review__internal">
          ${internalNotes.map((n) => `
            <div class="review__internal-head">
              <span class="field__label">${escapeHtml(n.kind.label)}</span>
              <span class="notes-badge notes-badge--internal">${lockIcon()} Team only, not on the PDF</span>
            </div>
            <div class="review__value">${escapeHtml(n.text)}</div>`).join("")}
        </div>` : ""}
      ${paymentField() ? `
        <div class="review__internal">
          <div class="review__internal-head">
            <span class="field__label">Payment</span>
            <span class="notes-badge notes-badge--internal">${lockIcon()} Not on the PDF</span>
          </div>
          <div class="review__value">${escapeHtml(paymentSummary(normalizePayment(state.values[paymentField().key])))}</div>
        </div>` : ""}
      <div class="voice__row">
        <button type="button" class="btn btn--muted" data-action="back-to-form" ${locked ? "disabled" : ""}>Edit the form</button>
      </div>
    </section>

    <section class="panel forms-section">
      <h2 class="section-title">Customer signature</h2>
      <p class="muted-text">Hand the device to the customer. By signing they confirm the work above was completed.</p>
      <div class="signature ${e.signature ? "field--error" : ""}">
        <canvas id="signature-pad" class="signature__pad ${locked ? "is-locked" : ""}" aria-label="Signature area"></canvas>
        ${state.signatureDataUrl ? "" : `<span id="signature-placeholder" class="signature__placeholder">Sign here</span>`}
        <div class="signature__line" aria-hidden="true"></div>
      </div>
      ${e.signature ? `<p class="field__error" id="signature-error">${escapeHtml(e.signature)}</p>` : ""}
      <div class="voice__row">
        <button type="button" class="btn btn--muted" data-action="clear-signature" ${locked ? "disabled" : ""}>Clear signature</button>
      </div>
      <div class="field-grid">
        <div class="field field--half ${e.signerName ? "field--error" : ""}">
          <label class="field__label" for="signer-name">Name of person signing</label>
          <input type="text" id="signer-name" data-action="set-signer" ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block"
            value="${escapeHtml(state.signerName)}" ${locked ? "disabled" : ""} />
          ${e.signerName ? `<p class="field__error">${escapeHtml(e.signerName)}</p>` : ""}
        </div>
        <div class="field field--half">
          <label class="field__label" for="signer-relationship">Relationship to customer (if not the customer)</label>
          <input type="text" id="signer-relationship" data-action="set-relationship" ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block"
            value="${escapeHtml(state.signerRelationship)}" ${locked ? "disabled" : ""} />
        </div>
        <div class="field field--half">
          <span class="field__label">Date and time</span>
          <div class="review__value review__value--empty">Stamped when you confirm</div>
        </div>
      </div>
    </section>

    <section class="panel forms-section">
      <h2 class="section-title">Copy to the customer</h2>
      ${state.emailCustomer ? `
        <p class="muted-text">The signed copy will be emailed to ${escapeHtml(state.emailChips.join(", "))} when you confirm.</p>
        ${e.customerEmail ? `<p class="field__error">${escapeHtml(e.customerEmail)}</p>` : ""}
        <div class="voice__row">
          <button type="button" class="btn btn--muted" data-action="open-email-modal" aria-haspopup="dialog" ${locked ? "disabled" : ""}>Edit the email</button>
          <button type="button" class="btn btn--muted" data-action="skip-email" ${locked ? "disabled" : ""}>Don't email</button>
        </div>` : `
        <p class="muted-text">No email will be sent.</p>
        <div class="voice__row">
          <button type="button" class="btn btn--muted" data-action="open-email-modal" aria-haspopup="dialog" ${locked ? "disabled" : ""}>Email the signed copy</button>
        </div>`}
    </section>

    <div class="forms-actions">
      ${state.submitError ? `<p class="form-error">${escapeHtml(state.submitError)}</p>` : ""}
      ${state.pdfBlob && !state.submitting ? `<button type="button" class="btn btn--muted" data-action="download-again">Download the PDF again</button>` : ""}
      <button type="button" class="btn btn--primary forms-actions__main" data-action="confirm" ${state.submitting ? "disabled" : ""}>
        ${state.submitting ? `<span class="spinner" aria-hidden="true"></span> Saving…` : state.pdfBlob ? "Try saving again" : "Confirm and save"}
      </button>
    </div>
  `;
}

// --- customer email send screen ---
// Same screen as the CPQ's Send Quote (recipient chips, subject, note, a
// preview of the email, the document on the right); it reuses that modal's
// classes from ../cpq/styles.css. The email itself still goes out with
// "Confirm and save": camo forms submit sends it through "camo gmail send"
// as the signed-in tech when they're on the camobility.com Workspace,
// otherwise as CUSTOMER_EMAIL_FALLBACK_FROM with Reply-To set to them. This
// mirrors that rule, and n8n's email body (its `prepare` node), for the
// preview only; n8n decides the sender from the verified Google token.
const CUSTOMER_EMAIL_SENDER_DOMAIN = "camobility.com";
const CUSTOMER_EMAIL_FALLBACK_FROM = "dominic@camobility.com";

function customerEmailFrom() {
  const email = (state.userEmail || "").toLowerCase();
  if (email.endsWith("@" + CUSTOMER_EMAIL_SENDER_DOMAIN)) return { from: email, replyTo: null };
  return { from: CUSTOMER_EMAIL_FALLBACK_FROM, replyTo: email || null };
}

function defaultEmailSubject() {
  return `Your signed ${currentForm().title} form, California Mobility`;
}

function emailRecipientsError(list) {
  if (!list.length) return "Add at least one email address to send the copy to.";
  const bad = list.find((a) => !isValidEmail(a));
  return bad ? `"${bad}" isn't a valid email address.` : null;
}

// Every chip plus whatever is still typed in the draft.
function emailRecipients() {
  const draft = state.emailDraft.trim();
  return draft ? [...state.emailChips, draft] : state.emailChips.slice();
}

function emailBodyHtml() {
  const firstName = (state.signerName.trim() || state.values.customer_name || "").split(" ")[0];
  const note = state.emailNote.trim();
  return `
    <p>Hi ${escapeHtml(firstName)},</p>
    <p>Thank you for choosing California Mobility. Attached is a copy of your signed ${escapeHtml(currentForm().title.toLowerCase())} form from ${escapeHtml(formatSignedAt(new Date().toISOString()))}.</p>
    ${note ? `<p>${escapeHtml(note).replace(/\n/g, "<br>")}</p>` : ""}
    <p>If you have any questions, just reply to this email.</p>
    <p>California Mobility</p>`;
}

function emailChipInputHtml() {
  return `
    <div class="chip-input" data-action="focus-email-draft">
      ${state.emailChips.map((email, i) => `
        <span class="chip">
          ${escapeHtml(email)}
          <button type="button" class="chip__remove" data-action="remove-email-chip" data-index="${i}"
            aria-label="Remove ${escapeHtml(email)}">&times;</button>
        </span>`).join("")}
      <input type="text" id="form-email-draft" data-email="draft" class="chip-input__field" ${FIELD_NO_AUTOFILL_ATTRS}
        placeholder="${state.emailChips.length ? "" : "name@example.com, other@example.com"}"
        value="${escapeHtml(state.emailDraft)}" />
    </div>`;
}

function emailModalFormHtml() {
  const { from, replyTo } = customerEmailFrom();
  const to = emailRecipients();
  const row = (label, value) => `
    <div class="email-preview__row">
      <span class="email-preview__label">${label}</span>
      <span class="email-preview__value">${value}</span>
    </div>`;
  return `
    <h2 class="section-title" id="form-email-title">Email the signed copy</h2>

    <div class="stack-3">
      <div>
        <label class="field-label" for="form-email-draft">Recipient email address(es)</label>
        ${emailChipInputHtml()}
      </div>
      <div>
        <label class="field-label" for="form-email-subject">Subject</label>
        <input type="text" id="form-email-subject" data-email="subject" class="input input--block" ${FIELD_NO_AUTOFILL_ATTRS}
          value="${escapeHtml(state.emailSubject)}" />
      </div>
      <div>
        <label class="field-label" for="form-email-note">Note</label>
        <textarea id="form-email-note" data-email="note" class="input input--block textarea" rows="3" ${FIELD_NO_AUTOFILL_ATTRS}
          placeholder="Anything else you'd like to tell them">${escapeHtml(state.emailNote)}</textarea>
      </div>
    </div>

    <div class="email-preview">
      ${row("From", escapeHtml(from))}
      ${replyTo ? row("Reply-To", escapeHtml(replyTo)) : ""}
      ${row("To", to.length ? escapeHtml(to.join(", ")) : `<span class="muted-text">None yet</span>`)}
      ${row("Subject", escapeHtml(state.emailSubject))}
      ${row("Attached", escapeHtml(pdfFileName(new Date().toISOString())))}
      <div class="email-preview__body">${emailBodyHtml()}</div>
    </div>

    ${state.emailModalError ? `<p class="form-error">${escapeHtml(state.emailModalError)}</p>` : ""}
    <p class="muted-text">It goes out with the signed PDF when you tap Confirm and save.</p>

    <button type="button" data-action="save-email" class="btn btn--primary btn--block" ${to.length ? "" : "disabled"}>
      Email it when I confirm
    </button>`;
}

// Built once on <body>, outside #app, like the CPQ's modal: only the form
// side re-renders as the tech types, the document pages are redrawn only
// when the preview changes.
let emailModalEl = null;
let emailFormEl = null;
let emailPagesEl = null;
let emailPagesKey = null;
let emailReturnFocus = null;

function ensureEmailModal() {
  if (emailModalEl) return;
  emailModalEl = document.createElement("div");
  emailModalEl.className = "quote-email-modal send-form";
  emailModalEl.style.display = "none";
  emailModalEl.innerHTML = `
    <div class="quote-email-modal__panel" role="dialog" aria-modal="true" aria-labelledby="form-email-title">
      <div class="quote-email-modal__header">
        <button type="button" data-action="close-email-modal" class="quote-email-modal__close" aria-label="Close">&times;</button>
      </div>
      <div class="send-quote">
        <div class="send-quote__form" id="form-email-form"></div>
        <div class="send-quote__preview send-form__pages" id="form-email-pages"></div>
      </div>
    </div>`;
  // a click on the dimmed backdrop (not the panel) closes it
  emailModalEl.addEventListener("click", (e) => {
    if (e.target === emailModalEl) closeEmailModal();
  });
  emailModalEl.addEventListener("input", (e) => {
    const kind = e.target.dataset.email;
    if (kind === "draft") setEmailDraft(e.target.value);
    else if (kind === "subject") state.emailSubject = e.target.value;
    else if (kind === "note") state.emailNote = e.target.value;
    else return;
    state.emailModalError = null;
    renderEmailModal();
  });
  emailModalEl.addEventListener("keydown", (e) => {
    if (e.target.dataset.email !== "draft") return;
    if (e.key === "Enter") {
      e.preventDefault();
      commitEmailDraft();
    } else if (e.key === "Backspace" && state.emailDraft === "" && state.emailChips.length) {
      // un-tile the last chip back into editable text, like the CPQ
      e.preventDefault();
      state.emailDraft = state.emailChips.pop();
      renderEmailModal();
    }
  });
  // Each keystroke re-renders the form, which fires focusout on the old
  // input; only tile the draft once focus has really left it.
  emailModalEl.addEventListener("focusout", (e) => {
    if (e.target.dataset.email !== "draft") return;
    setTimeout(() => {
      if (emailModalEl && document.activeElement?.id !== "form-email-draft" && state.emailDraft.trim()) commitEmailDraft();
    }, 0);
  });
  document.body.appendChild(emailModalEl);
  emailFormEl = emailModalEl.querySelector("#form-email-form");
  emailPagesEl = emailModalEl.querySelector("#form-email-pages");
}

// Splits on comma or whitespace as they type, turning each finished address
// into a chip.
function setEmailDraft(value) {
  const parts = value.split(/[,;\s]+/);
  if (parts.length > 1) {
    state.emailChips.push(...parts.slice(0, -1).map((x) => x.trim()).filter(Boolean));
    state.emailDraft = parts[parts.length - 1];
  } else {
    state.emailDraft = value;
  }
}

function commitEmailDraft() {
  const email = state.emailDraft.trim();
  if (email) state.emailChips.push(email);
  state.emailDraft = "";
  renderEmailModal();
}

function emailPagesHtml() {
  const p = state.preview || emptyPreview();
  if (!p.pages || !p.pages.length) {
    return `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Building the preview…</div>`;
  }
  return p.pages.map((url, i) => `<img class="pdf-preview__page" src="${url}" alt="Page ${i + 1} of ${p.total}" />`).join("");
}

function renderEmailModal() {
  const open = state.emailModalOpen && state.authed && state.step === "review";
  if (!open) {
    if (emailModalEl && emailModalEl.style.display !== "none") {
      emailModalEl.style.display = "none";
      document.body.classList.remove("pay-qr-open");
      const shell = document.querySelector(".app-shell");
      if (shell) shell.inert = false;
      const back = emailReturnFocus?.isConnected ? emailReturnFocus : root.querySelector('[data-action="open-email-modal"]');
      emailReturnFocus = null;
      back?.focus?.({ preventScroll: true });
    }
    state.emailModalOpen = false;
    return;
  }
  ensureEmailModal();
  if (emailModalEl.style.display === "none") {
    emailModalEl.style.display = "flex";
    document.body.classList.add("pay-qr-open"); // locks the page scroll
    const shell = document.querySelector(".app-shell");
    if (shell) shell.inert = true;
  }
  const active = document.activeElement;
  const saved = active && active.id && emailModalEl.contains(active)
    ? { id: active.id, start: active.selectionStart, end: active.selectionEnd }
    : null;
  emailFormEl.innerHTML = emailModalFormHtml();
  if (saved) {
    const el = document.getElementById(saved.id);
    el?.focus({ preventScroll: true });
    try {
      if (saved.start != null) el.setSelectionRange(saved.start, saved.end);
    } catch {
      // not a text input
    }
  }
  const p = state.preview || emptyPreview();
  const key = `${p.status}:${(p.pages || []).length}:${p.pdfUrl || ""}`;
  if (key !== emailPagesKey) {
    emailPagesKey = key;
    emailPagesEl.innerHTML = emailPagesHtml();
  }
}

function openEmailModal() {
  if (state.submitting || state.pdfBlob) return;
  if (!state.emailChips.length && !state.emailDraft) {
    const start = state.customerEmail || state.values.customer_email || state.contact?.email || "";
    if (isValidEmail(start)) state.emailChips = [start.trim()];
  }
  if (!state.emailSubject.trim()) state.emailSubject = defaultEmailSubject();
  state.emailModalError = null;
  emailReturnFocus = document.activeElement;
  state.emailModalOpen = true;
  renderEmailModal();
  const first = state.emailChips.length ? "form-email-subject" : "form-email-draft";
  document.getElementById(first)?.focus({ preventScroll: true });
}

function closeEmailModal() {
  // anything left in the draft is kept as a chip for next time
  if (state.emailDraft.trim()) {
    state.emailChips.push(state.emailDraft.trim());
    state.emailDraft = "";
  }
  state.emailModalOpen = false;
  renderEmailModal();
}

function saveEmailModal() {
  const list = emailRecipients();
  const bad = emailRecipientsError(list);
  if (bad) {
    state.emailModalError = bad;
    renderEmailModal();
    return;
  }
  state.emailChips = list;
  state.emailDraft = "";
  if (!state.emailSubject.trim()) state.emailSubject = defaultEmailSubject();
  state.emailCustomer = true;
  delete state.reviewErrors.customerEmail;
  state.emailModalOpen = false;
  render();
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.emailModalOpen && !payQrModalEl) {
    e.preventDefault();
    closeEmailModal();
  }
});

function doneHtml() {
  if (!state.result && state.completedPdfUrl) return alreadyDoneHtml();
  const r = state.result || {};
  const recordUrl = hubspotRecordUrl(state.record.type, state.record.id);
  const dryRun = r.dry_run !== false;
  const files = Array.isArray(r.files) ? r.files : [];
  const recordLabel = RECORD_TYPE_LABEL[state.record.type].toLowerCase();
  // What the live submit saved; anything that failed is listed so the tech
  // can tell the office (the PDF is on the device either way).
  const problems = dryRun ? [] : [
    r.pdf_saved === false && "The PDF could not be uploaded to HubSpot. Send the downloaded copy to the office.",
    r.note_saved === false && `The note could not be added to the ${recordLabel} in HubSpot.`,
    r.recordings_failed > 0 && "A voice note recording could not be saved to HubSpot.",
    r.deal_updated === false && "The serial numbers could not be saved on the deal.",
    r.pdf_link_saved === false && "The link to the signed PDF could not be saved on the deal, so the form won't show this install as completed. Tell the office.",
    r.payment && r.payment.recorded === false && `The check payment could not be recorded in HubSpot${r.payment.message ? ` (${r.payment.message})` : ""}. Tell the office.`,
    r.email && r.email.sent === false && `The copy could not be emailed to ${r.email.to || "the customer"}${r.email.error ? ` (${r.email.error})` : ""}. Give them the downloaded PDF another way, and tell the office.`,
  ].filter(Boolean);
  const pay = paymentField() ? normalizePayment(state.values[paymentField().key]) : null;
  const unpaidLink = pay && paymentMethod(pay.method)?.online && pay.link && !pay.link.paid ? pay.link : null;
  return `
    <div class="login-card login-card--wide">
      <h2 class="login-card__title">${escapeHtml(currentForm().title)} signed</h2>
      <p class="login-card__subtitle">The signed PDF downloaded to this device${dryRun ? "." : problems.length ? ", but not everything saved to HubSpot." : " and was saved to HubSpot."}</p>
      ${problems.length ? `<div class="forms-notice forms-notice--warn"><ul class="review__files">${problems.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul></div>` : ""}
      ${!dryRun && r.email_held ? `<p class="muted-text">Emailing the customer isn't turned on yet, so no email was sent. Give them the downloaded PDF another way.</p>` : ""}
      ${!dryRun && r.email && r.email.sent ? `<p class="muted-text">Emailed a copy to ${escapeHtml(r.email.to || "the customer")}${r.email.from ? ` from ${escapeHtml(r.email.from)}` : ""}.</p>` : ""}
      ${!dryRun && r.payment && r.payment.recorded ? `<p class="muted-text">${escapeHtml(r.payment.message || "The check payment was recorded on the deal.")}</p>` : ""}
      ${unpaidLink ? `
        <div class="payment__link">
          <div class="payment__link-head"><strong>Payment link, not paid yet</strong><span>${escapeHtml(formatMoney(unpaidLink.amount))}</span></div>
          <div class="voice__row"><a href="${escapeHtml(paymentPageUrl(unpaidLink.url))}" target="_blank" rel="noopener noreferrer" class="btn btn--primary">Open the payment page</a></div>
        </div>` : ""}
      ${dryRun ? `
        <div class="forms-notice">
          <strong>Test mode:</strong> saving to HubSpot is turned off for now, so nothing was written to the
          ${escapeHtml(RECORD_TYPE_LABEL[state.record.type].toLowerCase())}${r.would_email ? " and no email was sent" : ""}. Here's what would have been saved.
        </div>
        ${files.length ? `<div class="field__label">Files</div><ul class="review__files">${files.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : ""}
        ${r.would_email ? `<p class="muted-text">Would email a copy to ${escapeHtml(r.would_email)}.</p>` : ""}
        ${r.note_preview ? `<div class="field__label">HubSpot note</div><div class="note-preview">${r.note_preview}</div>` : ""}
      ` : ""}
      <div class="stack-3 forms-done-actions">
        ${recordUrl ? `<a href="${escapeHtml(recordUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--muted btn--block">Open the ${escapeHtml(RECORD_TYPE_LABEL[state.record.type].toLowerCase())} in HubSpot</a>` : ""}
        <button type="button" class="btn btn--muted btn--block" data-action="download-again">Download the PDF again</button>
        <button type="button" class="btn btn--primary btn--block" data-action="start-another">Start another form</button>
      </div>
    </div>
  `;
}

// The done screen for a deal that was completed earlier (its
// install_completed_pdf is set): same card, with the saved PDF's link in
// place of "Download the PDF again", since this device may not have it.
function alreadyDoneHtml() {
  const recordUrl = hubspotRecordUrl(state.record.type, state.record.id);
  const recordLabel = RECORD_TYPE_LABEL[state.record.type].toLowerCase();
  return `
    <div class="login-card login-card--wide">
      <h2 class="login-card__title">${escapeHtml(currentForm().title)} signed</h2>
      <p class="login-card__subtitle">This form was already completed and signed. The signed PDF is saved on the ${escapeHtml(recordLabel)} in HubSpot.</p>
      <div class="stack-3 forms-done-actions">
        <a href="${escapeHtml(state.completedPdfUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--muted btn--block">Open the signed PDF</a>
        ${recordUrl ? `<a href="${escapeHtml(recordUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--muted btn--block">Open the ${escapeHtml(recordLabel)} in HubSpot</a>` : ""}
        <button type="button" class="btn btn--primary btn--block" data-action="start-another">Start another form</button>
      </div>
    </div>
  `;
}

function appHtml() {
  if (!state.authed) return loginHtml();
  const expired = sessionExpiredHtml();
  if (state.step === "fill") return expired + fillHtml();
  if (state.step === "review") return expired + reviewHtml();
  if (state.step === "done") return doneHtml();
  return expired + pickHtml();
}

function userInitials() {
  const name = (state.userName || "").trim();
  if (name) return name.split(/\s+/).slice(0, 2).map((p) => p[0]).join("").toUpperCase();
  return (state.userEmail || "?").slice(0, 2).toUpperCase();
}

function headerUserMenuHtml() {
  if (!state.authed) return "";
  return `
    <div class="user-menu">
      <button type="button" data-action="toggle-user-menu" class="user-menu__avatar" aria-haspopup="true"
        aria-expanded="${state.userMenuOpen}" aria-label="Account menu">${escapeHtml(userInitials())}</button>
      ${state.userMenuOpen ? `
        <div class="user-menu__panel" role="menu">
          <div class="user-menu__email">${escapeHtml(state.userEmail || state.userName || "")}</div>
          <button type="button" data-action="sign-out" class="btn btn--muted btn--block">Sign out</button>
        </div>` : ""}
    </div>
  `;
}

// --- render ---

const root = document.getElementById("app");
const headerUserMenuEl = document.getElementById("header-user-menu");
const devBypassBannerEl = document.getElementById("dev-bypass-banner");

function captureFocus() {
  const el = document.activeElement;
  if (!el || !el.id || !root.contains(el)) return null;
  return {
    id: el.id,
    start: "selectionStart" in el ? el.selectionStart : null,
    end: "selectionEnd" in el ? el.selectionEnd : null,
  };
}

function restoreFocus(saved) {
  if (!saved) return;
  const el = document.getElementById(saved.id);
  if (!el) return;
  el.focus({ preventScroll: true });
  if (saved.start != null && "setSelectionRange" in el) {
    try {
      el.setSelectionRange(saved.start, saved.end);
    } catch {
      // not a text input
    }
  }
}

function render() {
  const focus = captureFocus();
  root.innerHTML = appHtml();
  root.classList.toggle("app-main--review", state.authed && state.step === "review");
  headerUserMenuEl.innerHTML = headerUserMenuHtml();
  devBypassBannerEl.style.display = state.devBypass ? "block" : "none";
  devBypassBannerEl.textContent = state.devBypass ? "Local dev: Google SSO bypassed via ../cpq/dev-auth.local.js." : "";
  restoreFocus(focus);
  CamoAuth.renderButton(document.getElementById("google-signin-button"));
  mountSignaturePad();
  mountDatePickers();
  syncPayQrModal();
  renderEmailModal();
}

// --- events ---

root.addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.field) {
    setFieldValue(t.dataset.field, t.value);
    if (t.closest(".field--error") && !fieldError(allFields().find((f) => f.key === t.dataset.field), t.value)) {
      t.closest(".field--error").classList.remove("field--error");
      t.parentElement.querySelector(".field__error")?.remove();
    }
    return;
  }
  switch (t.dataset.action) {
    case "search":
      setSearchQuery(t.value);
      break;
    case "set-notes":
      state.notes[t.dataset.kind] = t.value;
      saveDraftSoon();
      break;
    case "set-payment-check":
      setPaymentCheck(t.dataset.key, t.dataset.prop, t.value);
      if (t.dataset.prop === "check_amount" && isFinite(parseMoney(t.value))) {
        const wrap = t.closest(".payment");
        wrap?.querySelector(".field--error")?.classList.remove("field--error");
        wrap?.querySelector(":scope > .field__error")?.remove();
      }
      break;
    case "set-unit":
      setUnitValue(t.dataset.key, Number(t.dataset.index), t.dataset.prop, t.value);
      if (t.value.trim()) t.closest(".unit-card .field")?.classList.remove("field--error");
      break;
    case "set-signer":
      state.signerName = t.value;
      break;
    case "set-relationship":
      state.signerRelationship = t.value;
      break;
  }
});

root.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.action === "toggle-check") {
    const field = allFields().find((f) => f.key === t.dataset.key);
    if (field) toggleChecklistItem(field.key, optionLabel(field.options[Number(t.dataset.index)]));
    // Safari doesn't focus a checkbox on click, so render() has nothing to
    // restore; focus the new copy of it so Tab carries on to the next box.
    document.getElementById(t.id)?.focus({ preventScroll: true });
  } else if (t.dataset.action === "set-payment-method") {
    setPaymentMethod(t.dataset.key, t.value);
    document.getElementById(t.id)?.focus({ preventScroll: true });
  }
});

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) {
    if (state.userMenuOpen && !e.target.closest(".user-menu")) {
      state.userMenuOpen = false;
      headerUserMenuEl.innerHTML = headerUserMenuHtml();
    }
    return;
  }
  switch (el.dataset.action) {
    case "toggle-user-menu":
      state.userMenuOpen = !state.userMenuOpen;
      headerUserMenuEl.innerHTML = headerUserMenuHtml();
      break;
    case "sign-out":
      signOut();
      break;
    case "set-pick-type":
      setPickType(el.dataset.type);
      break;
    case "choose-record":
      loadRecord(state.pickType, el.dataset.id);
      break;
    case "change-record":
      changeRecord();
      break;
    case "set-notes-tab":
      state.notesTab = el.dataset.kind;
      render();
      break;
    case "start-recording":
      startRecording(el.dataset.kind);
      break;
    case "stop-recording":
      stopRecording();
      break;
    case "restart-recording":
      restartRecording();
      break;
    case "cancel-recording":
      cancelRecording();
      break;
    case "retry-transcribe":
      transcribe(el.dataset.kind);
      break;
    case "delete-voice":
      deleteVoiceNote(el.dataset.kind);
      break;
    case "go-review":
      goToReview();
      break;
    case "retry-preview":
      buildPreview();
      break;
    case "open-preview-pdf":
      openPreviewPdf();
      break;
    case "back-to-form":
      backToForm();
      break;
    case "toggle-photo":
      togglePhoto(el.dataset.key, el.dataset.id);
      break;
    case "add-unit":
      addUnit(el.dataset.key);
      break;
    case "retry-payment-link":
      paymentLinkRequest("create");
      break;
    case "open-payment-qr":
      state.payQrOpen = true;
      syncPayQrModal();
      break;
    case "close-payment-qr":
      closePayQrModal();
      break;
    case "pick-payment-later":
      setPaymentMethod(el.dataset.key, "later");
      document.getElementById(`field-${el.dataset.key}-method-${PAYMENT_METHODS.findIndex((m) => m.value === "later")}`)?.focus({ preventScroll: true });
      break;
    case "remove-unit":
      removeUnit(el.dataset.key, Number(el.dataset.index));
      break;
    case "retry-photo":
      fetchPhotoData(el.dataset.key, el.dataset.id);
      break;
    case "refresh-cc-photos":
      loadCompanyCamPhotos();
      break;
    case "clear-signature":
      clearSignature();
      break;
    case "confirm":
      confirmAndSubmit();
      break;
    case "open-email-modal":
      openEmailModal();
      break;
    case "close-email-modal":
      closeEmailModal();
      break;
    case "skip-email":
      state.emailCustomer = false;
      delete state.reviewErrors.customerEmail;
      render();
      break;
    case "save-email":
      saveEmailModal();
      break;
    case "remove-email-chip":
      state.emailChips.splice(Number(el.dataset.index), 1);
      state.emailModalError = null;
      renderEmailModal();
      break;
    case "focus-email-draft":
      document.getElementById("form-email-draft")?.focus();
      break;
    case "download-again":
      if (state.pdfBlob) downloadBlob(state.pdfBlob, state.pdfFileName);
      break;
    case "start-another":
      startAnother();
      break;
  }
});

// --- boot ---

render();

function bootGoogleAuth() {
  CamoAuth.boot({
    sessionStore,
    onCredential: (idToken, isReplay) => {
      if (isReplay) {
        state.checkingSession = true;
        render();
      }
      authenticate(idToken, isReplay);
    },
    onLoadError: (message) => {
      state.authError = message;
      render();
    },
    onReady: () => render(),
    // Keeps the button behind the "Signing you in" spinner while a silent
    // re-sign-in is expected, see CamoAuth.boot.
    onSilentSignIn: (waiting) => {
      state.checkingSession = waiting;
      render();
    },
  });
}

// See "local dev auth bypass" above: on a candidate host, try the local dev
// config before ever touching Google. Without it (or without a password),
// fall straight back to the normal Google boot.
if (DEV_BYPASS_CANDIDATE) {
  state.checkingSession = true;
  render();
  loadDevAuthConfig().then((config) => {
    if (config && config.password) {
      authenticateWithDevBypass(config.password);
    } else {
      state.checkingSession = false;
      render();
      bootGoogleAuth();
    }
  });
} else {
  bootGoogleAuth();
}

// Keeps the Google token fresh while the tech works (a silent refresh a few
// minutes before it expires, and a re-check whenever the app is resumed),
// see CamoAuth.watchSession in ../globals/google-auth.js. Skipped for the
// local dev bypass, which has no Google token.
const sessionWatch = CamoAuth.watchSession({
  isActive: () => state.authed && !state.devBypass,
  sessionStore,
  check: (idToken) => api("lookup", { query: { fetch: "ping" }, idToken }),
  onToken: (idToken) => {
    const claims = CamoAuth.decodeIdTokenPayload(idToken);
    state.idToken = idToken;
    state.userEmail = claims?.email || null;
    state.userName = claims?.name || null;
    state.sessionExpired = false;
    state.sessionExpiredMessage = null;
    render();
  },
  onExpired: (message) => {
    state.sessionExpired = true;
    state.sessionExpiredMessage = message || null;
    render();
  },
});
