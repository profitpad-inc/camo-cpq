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

// Same opt-out the CPQ uses, so password managers don't offer to fill these.
const FIELD_NO_AUTOFILL_ATTRS =
  'autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-dashlane-ignore="true" data-form-type="other"';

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
  idToken: null,
  userEmail: null,
  userName: null,
  userMenuOpen: false,

  step: "pick", // pick | fill | review | done

  // record picker
  pickType: initialRecordType || "deal",
  searchQuery: "",
  searchLoading: false,
  searchError: null,
  searchResults: [],
  recordLoading: false,
  recordError: null,

  // the open record
  record: null, // { id, type, properties }
  contact: null,
  company: null,
  formType: null,

  // the form
  values: {},
  errors: {},
  notes: "",
  voice: emptyVoice(),

  // review and sign
  signerName: "",
  signatureDataUrl: null,
  emailCustomer: false,
  customerEmail: "",
  reviewErrors: {},

  // submit
  submitting: false,
  submitError: null,
  result: null,
  pdfBlob: null,
  pdfFileName: null,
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
  let res;
  try {
    res = await fetch(url, { method, headers: { Authorization: `Bearer ${idToken}` }, body });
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
// about an hour, a long job can outlast that). Instead of throwing the
// tech's work away, show an inline "sign in again" card; a fresh sign-in
// swaps the token and keeps everything else, then they retry.
function handleApiError(e, setMessage) {
  if (e.code === "unauthorized" && state.authed) {
    state.sessionExpired = true;
    sessionStore.clear();
    setMessage("Your sign-in expired. Sign in again above, then try again.");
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
    if (e.code === "unauthorized") {
      sessionStore.clear();
      if (isReplay) {
        // A stored token is only ever from an allowed account, so this is
        // almost always plain expiry: reload into a clean sign-in, where
        // one-tap can sign the tech back in without a click.
        window.location.reload();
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

function signOut() {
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
  state.searchLoading = true;
  state.searchError = null;
  render();
  try {
    const data = await api("lookup", {
      query: { fetch: "search", type: state.pickType, search: state.searchQuery.trim() },
    });
    if (seq !== searchSeq) return;
    state.searchResults = Array.isArray(data.results) ? data.results : [];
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
  state.formType = FORM_FOR_RECORD_TYPE[data.record.type];
  state.values = prefillValues();
  state.errors = {};
  state.notes = "";
  resetVoice();
  state.signerName = state.values.customer_name || "";
  state.signatureDataUrl = null;
  state.customerEmail = state.contact?.email || "";
  state.emailCustomer = false;
  state.reviewErrors = {};
  state.result = null;
  state.submitError = null;
  restoreDraft();
  state.step = "fill";
  setRecordInUrl(data.record.type, data.record.id);
  window.scrollTo(0, 0);
}

function changeRecord() {
  if (isDirty() && !window.confirm("Leave this form? What you've filled in stays saved on this device for this record.")) return;
  state.step = "pick";
  state.record = null;
  state.formType = null;
  resetVoice();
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

function resolvePrefillPart(path) {
  if (path === "$today") return todayInput();
  if (path === "$user") return state.userName || state.userEmail || "";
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
  if (!field.prefill) return "";
  const parts = Array.isArray(field.prefill) ? field.prefill : [field.prefill];
  return parts.map(resolvePrefillPart).filter(Boolean).join(" ");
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
      notes: state.notes,
      transcript: state.voice.transcript,
      summary: state.voice.summary,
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
    Object.keys(state.values).forEach((k) => {
      if (draft.values && k in draft.values) state.values[k] = draft.values[k];
    });
    state.notes = draft.notes || "";
    if (draft.transcript || draft.summary) {
      // The recording itself isn't kept (too big for storage), only its text.
      state.voice = { ...emptyVoice(), status: "done", transcript: draft.transcript || "", summary: draft.summary || "" };
    }
    state.signerName = state.values.customer_name || state.signerName;
  } catch {
    // corrupt draft, ignore
  }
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
  return changed || !!state.notes.trim() || state.voice.status === "done";
}

window.addEventListener("beforeunload", (e) => {
  if (state.voice.status === "recording" || (isDirty() && state.voice.blob)) {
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

function fieldError(field, value) {
  if (field.type === "checklist") {
    const ticked = Array.isArray(value) ? value : [];
    if (field.required && field.options.some((o) => !ticked.includes(o))) return "Tick every item, or note in the comments why one wasn't done.";
    return null;
  }
  const v = (value || "").trim();
  if (field.required && !v) return "Required.";
  if (field.type === "email" && v && !isValidEmail(v)) return "Enter a valid email.";
  return null;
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

function goToReview() {
  if (state.voice.status === "recording") stopRecording();
  if (!validateForm()) {
    render();
    const first = document.querySelector(".field--error");
    if (first) first.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (!state.signerName) state.signerName = state.values.customer_name || "";
  if (!state.customerEmail) state.customerEmail = state.values.customer_email || state.contact?.email || "";
  state.step = "review";
  render();
  window.scrollTo(0, 0);
}

function backToForm() {
  state.step = "fill";
  render();
  window.scrollTo(0, 0);
}

// --- voice notes ---

let mediaRecorder = null;
let recordingStream = null;
let recordedChunks = [];
let recordTimer = null;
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

function resetVoice() {
  discardRecording();
  dropVoiceBeforeRecording();
  if (state.voice.url) URL.revokeObjectURL(state.voice.url);
  state.voice = emptyVoice();
}

async function startRecording() {
  const mime = pickAudioMime();
  if (mime === null || !navigator.mediaDevices?.getUserMedia) {
    state.voice = { ...emptyVoice(), status: "error", error: "This browser can't record audio. Type the note instead." };
    render();
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    state.voice = { ...emptyVoice(), status: "error", error: "Microphone access was blocked. Allow it in the browser settings, or type the note instead." };
    render();
    return;
  }
  // A restart arrives here with status "recording" and the earlier voice
  // note already set aside; otherwise set aside the current one (if done).
  if (state.voice.status !== "recording") {
    dropVoiceBeforeRecording();
    if (state.voice.status === "done") voiceBeforeRecording = state.voice;
    else if (state.voice.url) URL.revokeObjectURL(state.voice.url);
  }
  const previous = voiceBeforeRecording || state.voice;
  const replacesSummary = previous.summary || previous.replacesSummary || "";
  discardRecording();
  state.voice = { ...emptyVoice(), replacesSummary };

  recordingStream = stream;
  recordedChunks = [];
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  mediaRecorder = recorder;
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) recordedChunks.push(e.data);
  };
  recorder.onstop = () => {
    const type = recorder.mimeType || mime || "audio/webm";
    const blob = new Blob(recordedChunks, { type });
    discardRecording();
    dropVoiceBeforeRecording();
    state.voice.blob = blob;
    state.voice.mime = type;
    state.voice.url = URL.createObjectURL(blob);
    transcribe();
  };
  recorder.start(1000);
  state.voice.status = "recording";
  state.voice.seconds = 0;
  recordTimer = setInterval(() => {
    state.voice.seconds += 1;
    if (state.voice.seconds >= MAX_RECORDING_SECONDS) stopRecording();
    const el = document.getElementById("voice-timer");
    if (el) el.textContent = formatSeconds(state.voice.seconds);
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
  discardRecording();
  const previous = voiceBeforeRecording;
  voiceBeforeRecording = null;
  state.voice = previous || emptyVoice();
  render();
}

// Throws away the recording in progress and starts a new one straight away.
function restartRecording() {
  discardRecording();
  startRecording();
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

function audioFileName(mime) {
  const ext = /mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm";
  return `voice-note.${ext}`;
}

async function transcribe() {
  if (!state.voice.blob) return;
  state.voice.status = "transcribing";
  state.voice.error = null;
  render();
  const body = new FormData();
  body.append("audio", state.voice.blob, audioFileName(state.voice.mime));
  body.append("form_type", state.formType || "");
  try {
    const data = await api("transcribe", { method: "POST", body });
    state.voice.transcript = (data.transcript || "").trim();
    state.voice.summary = (data.summary || "").trim();
    state.voice.status = "done";
    placeSummaryInNotes(state.voice.summary, state.voice.replacesSummary);
    state.voice.replacesSummary = "";
    saveDraft();
  } catch (e) {
    state.voice.status = "error";
    handleApiError(e, (m) => (state.voice.error = m));
  }
  render();
}

function deleteVoiceNote() {
  if (!window.confirm("Delete this voice note?")) return;
  placeSummaryInNotes("", state.voice.summary);
  resetVoice();
  saveDraft();
  render();
}

// The voice note's summary lives in the technician notes, where the tech can
// edit it. A new summary goes underneath anything already typed. If the
// previous summary is still there word for word, it's replaced (re-record) or
// removed (delete); once the tech has edited it, it's left alone.
function placeSummaryInNotes(summary, previous) {
  const notes = state.notes;
  if (previous && notes.includes(previous)) {
    state.notes = notes.replace(previous, summary).replace(/\n{3,}/g, "\n\n").trim();
    return;
  }
  if (!summary) return;
  const typed = notes.trimEnd();
  state.notes = typed ? `${typed}\n\n${summary}` : summary;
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
  if (state.emailCustomer && !isValidEmail(state.customerEmail)) errors.customerEmail = "Enter a valid email to send the copy to.";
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
      value: state.values[f.key],
    })),
    notes: state.notes.trim(),
    voice_summary: state.voice.summary,
    voice_transcript: state.voice.transcript,
    has_recording: !!state.voice.blob,
    signer_name: state.signerName.trim(),
    signed_at: signedAt,
    signed_at_display: formatSignedAt(signedAt),
    tech_name: state.userName || "",
    tech_email: state.userEmail || "",
    email_customer: state.emailCustomer,
    customer_email: state.emailCustomer ? state.customerEmail.trim() : null,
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
  if (state.voice.blob) body.append("audio", state.voice.blob, audioFileName(state.voice.mime));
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
  resetVoice();
  invalidatePdf();
  state.step = "pick";
  state.record = null;
  state.formType = null;
  state.result = null;
  state.searchQuery = "";
  state.searchResults = [];
  setRecordInUrl(null, null);
  render();
}

// --- PDF (pdf-lib, US Letter) ---

// pdf-lib's standard fonts only encode WinAnsi; anything else (emoji, most
// non-Latin scripts) would throw, so it's swapped for "?" on the PDF only.
function pdfSafe(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/\t/g, "  ")
    .replace(/[^\n\x20-\x7E\xA0-\xFF]/g, "?");
}

function wrapText(text, font, size, maxWidth) {
  const lines = [];
  pdfSafe(text).split("\n").forEach((para) => {
    const words = para.split(/ +/);
    let line = "";
    words.forEach((word) => {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        return;
      }
      if (line) lines.push(line);
      // a single word wider than the line gets hard-broken
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > maxWidth) {
        let i = rest.length;
        while (i > 1 && font.widthOfTextAtSize(rest.slice(0, i), size) > maxWidth) i--;
        lines.push(rest.slice(0, i));
        rest = rest.slice(i);
      }
      line = rest;
    });
    lines.push(line);
  });
  return lines;
}

function displayValue(field, value) {
  if (field.type === "date") return formatDateValue(value);
  return (value || "").trim();
}

async function buildPdf(signedAt) {
  const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
  const form = currentForm();
  const doc = await PDFDocument.create();
  doc.setTitle(`${form.title}: ${recordDisplayName()}`);
  doc.setAuthor("California Mobility");
  doc.setCreator("Camo completion forms");

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.07, 0.09, 0.15);
  const muted = rgb(0.42, 0.45, 0.5);
  const brand = rgb(0.337, 0.69, 0.796);
  const rule = rgb(0.85, 0.86, 0.88);

  const W = 612;
  const H = 792;
  const M = 50;
  const CW = W - M * 2;
  let page;
  let y;

  const newPage = () => {
    page = doc.addPage([W, H]);
    y = H - M;
  };
  const ensure = (needed) => {
    if (y - needed < M + 20) newPage();
  };
  const text = (str, { x = M, size = 10, f = font, color = ink } = {}) => {
    page.drawText(pdfSafe(str), { x, y, size, font: f, color });
  };
  const paragraph = (str, { x = M, size = 10, f = font, color = ink, width = CW, leading = 1.35 } = {}) => {
    wrapText(str, f, size, width).forEach((line) => {
      ensure(size * leading);
      y -= size * leading;
      text(line, { x, size, f, color });
    });
  };

  newPage();

  // header
  y -= 14;
  text("CALIFORNIA MOBILITY", { size: 9, f: bold, color: brand });
  y -= 24;
  text(form.title, { size: 20, f: bold });
  y -= 18;
  text(`${RECORD_TYPE_LABEL[state.record.type]}: ${recordDisplayName()}  (ID ${state.record.id})`, { size: 10, color: muted });
  y -= 12;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: rule });

  // sections
  form.sections.forEach((section) => {
    ensure(40);
    y -= 26;
    text(section.title.toUpperCase(), { size: 9, f: bold, color: brand });
    y -= 4;

    section.fields.forEach((field) => {
      const value = state.values[field.key];
      if (field.type === "checklist") {
        ensure(22);
        y -= 16;
        text(field.label, { size: 8.5, f: bold, color: muted });
        field.options.forEach((option) => {
          const ticked = Array.isArray(value) && value.includes(option);
          ensure(16);
          y -= 15;
          page.drawRectangle({ x: M, y: y - 1.5, width: 9, height: 9, borderColor: ink, borderWidth: 0.8 });
          if (ticked) {
            page.drawLine({ start: { x: M + 1.8, y: y + 3 }, end: { x: M + 3.8, y: y + 0.5 }, thickness: 1.3, color: ink });
            page.drawLine({ start: { x: M + 3.8, y: y + 0.5 }, end: { x: M + 7.6, y: y + 6.2 }, thickness: 1.3, color: ink });
          }
          text(option, { x: M + 15, size: 10, color: ticked ? ink : muted });
        });
        return;
      }
      const shown = displayValue(field, value);
      ensure(30);
      y -= 16;
      text(field.label, { size: 8.5, f: bold, color: muted });
      paragraph(shown || "-", { size: 10.5, color: shown ? ink : muted });
    });
  });

  // notes
  const notes = state.notes.trim();
  // The voice note summary is already part of the notes text.
  if (notes) {
    ensure(40);
    y -= 26;
    text("NOTES", { size: 9, f: bold, color: brand });
    y -= 4;
    ensure(30);
    y -= 16;
    text("Technician notes", { size: 8.5, f: bold, color: muted });
    paragraph(notes, { size: 10.5 });
  }

  // signature block, kept together on one page
  const sigImage = await doc.embedPng(state.signatureDataUrl);
  const sigW = 240;
  const sigH = Math.min(90, (sigImage.height / sigImage.width) * sigW);
  ensure(sigH + 110);
  y -= 30;
  text("CUSTOMER SIGNATURE", { size: 9, f: bold, color: brand });
  y -= 10 + sigH;
  page.drawImage(sigImage, { x: M, y, width: sigW, height: sigH });
  y -= 6;
  page.drawLine({ start: { x: M, y }, end: { x: M + 300, y }, thickness: 0.8, color: ink });
  y -= 14;
  text(state.signerName.trim(), { size: 10.5, f: bold });
  y -= 14;
  text(`Signed ${formatSignedAt(signedAt)}`, { size: 9.5, color: muted });
  y -= 13;
  text(`Completed by ${state.userName || state.userEmail || ""}`, { size: 9.5, color: muted });

  // page numbers
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const label = `${form.title}  |  ${recordDisplayName()}  |  Page ${i + 1} of ${pages.length}`;
    p.drawText(pdfSafe(label), { x: M, y: 28, size: 8, font, color: muted });
  });

  const bytes = await doc.save();
  return new Blob([bytes], { type: "application/pdf" });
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
        ${state.authLoading ? `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Signing you in…</div>` : ""}
      </div>
      <div id="google-signin-button"></div>
    </div>
  `;
}

function searchResultHtml(r) {
  return `
    <button type="button" class="option-card" data-action="choose-record" data-id="${escapeHtml(r.id)}">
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
  if (state.recordLoading) {
    return `
      <div class="login-card login-card--wide">
        <h2 class="login-card__title">Completion forms</h2>
        <div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Loading the record…</div>
      </div>
    `;
  }
  const trimmed = state.searchQuery.trim();
  let results = "";
  if (state.searchLoading) {
    results = `<div class="panel__loading"><span class="spinner" aria-hidden="true"></span>Searching…</div>`;
  } else if (state.searchError) {
    results = `<p class="form-error">${escapeHtml(state.searchError)}</p>`;
  } else if (trimmed.length >= 2 && state.searchResults.length === 0) {
    results = `<p class="muted-text">Nothing found for "${escapeHtml(trimmed)}".</p>`;
  } else if (state.searchResults.length) {
    results = `<div class="stack-2 deal-results">${state.searchResults.map(searchResultHtml).join("")}</div>`;
  }
  const formTitle = window.FORM_DEFS[FORM_FOR_RECORD_TYPE[state.pickType]].title;
  const placeholder = state.pickType === "deal" ? "Search by deal name or record ID…" : "Search by ticket subject or ticket ID…";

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
              data-action="set-pick-type" data-type="${t}">
              ${escapeHtml(window.FORM_DEFS[FORM_FOR_RECORD_TYPE[t]].title)}
            </button>`).join("")}
        </div>
        <p class="muted-text">${escapeHtml(formTitle)} opens from a ${escapeHtml(RECORD_TYPE_LABEL[state.pickType].toLowerCase())}.</p>
        <div>
          <input type="text" id="record-search" data-action="search" ${FIELD_NO_AUTOFILL_ATTRS}
            class="input input--block" placeholder="${placeholder}" value="${escapeHtml(state.searchQuery)}" />
          ${results}
        </div>
      </div>
    </div>
  `;
}

function recordBannerHtml() {
  const form = currentForm();
  const parts = [`${RECORD_TYPE_LABEL[state.record.type]} ID ${state.record.id}`];
  if (state.contact) parts.push([state.contact.firstname, state.contact.lastname].filter(Boolean).join(" "));
  return `
    <div class="deal-banner">
      <div class="deal-banner__text">
        <strong>${escapeHtml(form.title)}</strong> for ${escapeHtml(recordDisplayName())}
        <div class="muted-text">${escapeHtml(parts.filter(Boolean).join(" · "))}</div>
      </div>
      ${state.step === "fill" ? `<button type="button" class="btn btn--muted deal-banner__change" data-action="change-record">Change</button>` : ""}
    </div>
  `;
}

function fieldHtml(field) {
  const id = `field-${field.key}`;
  const value = state.values[field.key];
  const error = state.errors[field.key];
  const label = `${escapeHtml(field.label)}${field.required ? ' <span class="field__req" aria-hidden="true">*</span>' : ""}`;
  let control;

  if (field.type === "checklist") {
    const ticked = Array.isArray(value) ? value : [];
    control = `<div class="checklist">${field.options.map((option, i) => `
      <label class="checklist__item">
        <input type="checkbox" data-action="toggle-check" data-key="${escapeHtml(field.key)}" data-index="${i}"
          ${ticked.includes(option) ? "checked" : ""} />
        <span>${escapeHtml(option)}</span>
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
    const type = ["date", "tel", "email"].includes(field.type) ? field.type : "text";
    control = `<input type="${type}" ${common} class="input input--block" value="${escapeHtml(value)}" />`;
  }
  return `
    <div class="field ${field.half ? "field--half" : "field--full"} ${error ? "field--error" : ""}">
      <label class="field__label" for="${id}">${label}</label>
      ${control}
      ${error ? `<p class="field__error">${escapeHtml(error)}</p>` : ""}
    </div>
  `;
}

function voiceHtml() {
  const v = state.voice;
  let body = "";
  if (v.status === "recording") {
    body = `
      <div class="voice__recording">
        <span class="voice__dot" aria-hidden="true"></span>
        <span class="voice__status">Recording <span id="voice-timer">${formatSeconds(v.seconds)}</span></span>
        <canvas id="voice-meter" class="voice__meter" aria-hidden="true"></canvas>
      </div>
      <div class="voice__row">
        <button type="button" class="btn btn--primary" data-action="stop-recording">Stop</button>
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
        <button type="button" class="btn btn--muted" data-action="start-recording">Record again</button>
        <button type="button" class="btn btn--muted" data-action="delete-voice">Delete</button>
      </div>`;
  } else {
    body = `
      ${v.error ? `<p class="form-error">${escapeHtml(v.error)}</p>` : ""}
      <div class="voice__row">
        <button type="button" class="btn btn--gold" data-action="start-recording">${micIcon()} Record a voice note</button>
        ${v.status === "error" && v.blob ? `<button type="button" class="btn btn--muted" data-action="retry-transcribe">Try transcribing again</button>` : ""}
      </div>`;
  }
  return `<div class="voice">${body}</div>`;
}

function micIcon() {
  return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/></svg>`;
}

function fillHtml() {
  const form = currentForm();
  const errorCount = Object.keys(state.errors).length;
  return `
    ${recordBannerHtml()}
    ${form.sections.map((section) => `
      <section class="panel forms-section">
        <h2 class="section-title">${escapeHtml(section.title)}</h2>
        <div class="field-grid">${section.fields.map(fieldHtml).join("")}</div>
      </section>`).join("")}
    <section class="panel forms-section">
      <h2 class="section-title">Notes</h2>
      <p class="muted-text">Type a note, record one, or both. A recording's summary is added to the notes below anything already typed, and you can edit it. Notes go on the HubSpot record with the transcript attached.</p>
      <div class="field field--full">
        <label class="field__label" for="field-notes">Technician notes</label>
        <textarea id="field-notes" data-action="set-notes" ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block field__textarea" rows="4">${escapeHtml(state.notes)}</textarea>
      </div>
      ${voiceHtml()}
    </section>
    <div class="forms-actions">
      ${errorCount ? `<p class="form-error">${errorCount === 1 ? "1 field needs" : `${errorCount} fields need`} attention.</p>` : ""}
      <button type="button" class="btn btn--primary forms-actions__main" data-action="go-review"
        ${state.voice.status === "transcribing" ? 'disabled title="Waiting for the voice note"' : ""}>Review and sign</button>
    </div>
  `;
}

function reviewValueHtml(field) {
  const value = state.values[field.key];
  if (field.type === "checklist") {
    const ticked = Array.isArray(value) ? value : [];
    return `<ul class="review__checklist">${field.options.map((o) => `
      <li class="${ticked.includes(o) ? "is-done" : ""}">${ticked.includes(o) ? "&#10003;" : "&#9744;"} ${escapeHtml(o)}</li>`).join("")}</ul>`;
  }
  const shown = displayValue(field, value);
  return shown ? `<div class="review__value">${escapeHtml(shown)}</div>` : `<div class="review__value review__value--empty">Not filled in</div>`;
}

function reviewHtml() {
  const form = currentForm();
  const e = state.reviewErrors;
  const locked = state.submitting || !!state.pdfBlob;
  return `
    ${recordBannerHtml()}
    <section class="panel forms-section review">
      <h2 class="section-title">${escapeHtml(form.title)}</h2>
      ${form.sections.map((section) => `
        <h3 class="review__section">${escapeHtml(section.title)}</h3>
        <dl class="review__grid">${section.fields.map((f) => `
          <div class="review__item ${f.type === "checklist" || f.type === "textarea" ? "review__item--full" : ""}">
            <dt>${escapeHtml(f.label)}</dt><dd>${reviewValueHtml(f)}</dd>
          </div>`).join("")}</dl>`).join("")}
      ${state.notes.trim() ? `
        <h3 class="review__section">Notes</h3>
        <dl class="review__grid">
          <div class="review__item review__item--full"><dt>Technician notes</dt><dd><div class="review__value">${escapeHtml(state.notes.trim())}</div></dd></div>
        </dl>` : ""}
      <button type="button" class="btn btn--muted" data-action="back-to-form" ${locked ? "disabled" : ""}>Edit the form</button>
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
          <span class="field__label">Date and time</span>
          <div class="review__value review__value--empty">Stamped when you confirm</div>
        </div>
      </div>
    </section>

    <section class="panel forms-section">
      <h2 class="section-title">Copy to the customer</h2>
      <label class="checklist__item">
        <input type="checkbox" data-action="toggle-email" ${state.emailCustomer ? "checked" : ""} ${locked ? "disabled" : ""} />
        <span>Email the signed copy to the customer</span>
      </label>
      ${state.emailCustomer ? `
        <div class="field ${e.customerEmail ? "field--error" : ""}">
          <label class="field__label" for="customer-email">Send to</label>
          <input type="email" id="customer-email" data-action="set-customer-email" ${FIELD_NO_AUTOFILL_ATTRS} class="input input--block"
            value="${escapeHtml(state.customerEmail)}" ${locked ? "disabled" : ""} />
          ${e.customerEmail ? `<p class="field__error">${escapeHtml(e.customerEmail)}</p>` : ""}
        </div>` : ""}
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

function doneHtml() {
  const r = state.result || {};
  const dryRun = r.dry_run !== false;
  const files = Array.isArray(r.files) ? r.files : [];
  return `
    <div class="login-card login-card--wide">
      <h2 class="login-card__title">${escapeHtml(currentForm().title)} signed</h2>
      <p class="login-card__subtitle">The signed PDF downloaded to this device${dryRun ? "." : " and was saved to HubSpot."}</p>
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
        <button type="button" class="btn btn--muted btn--block" data-action="download-again">Download the PDF again</button>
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
  headerUserMenuEl.innerHTML = headerUserMenuHtml();
  restoreFocus(focus);
  CamoAuth.renderButton(document.getElementById("google-signin-button"));
  mountSignaturePad();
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
      state.notes = t.value;
      saveDraftSoon();
      break;
    case "set-signer":
      state.signerName = t.value;
      break;
    case "set-customer-email":
      state.customerEmail = t.value;
      break;
  }
});

root.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.action === "toggle-check") {
    const field = allFields().find((f) => f.key === t.dataset.key);
    if (field) toggleChecklistItem(field.key, field.options[Number(t.dataset.index)]);
  } else if (t.dataset.action === "toggle-email") {
    state.emailCustomer = t.checked;
    if (t.checked && !state.customerEmail) state.customerEmail = state.values.customer_email || "";
    render();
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
    case "start-recording":
      startRecording();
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
      transcribe();
      break;
    case "delete-voice":
      deleteVoiceNote();
      break;
    case "go-review":
      goToReview();
      break;
    case "back-to-form":
      backToForm();
      break;
    case "clear-signature":
      clearSignature();
      break;
    case "confirm":
      confirmAndSubmit();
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
});

CamoAuth.watchResume({
  isActive: () => state.authed,
  sessionStore,
  check: (idToken) => api("lookup", { query: { fetch: "ping" }, idToken }),
});
