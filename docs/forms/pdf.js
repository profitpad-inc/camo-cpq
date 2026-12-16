// The signed completion PDF, laid out like California Mobility's own
// "Installation Package" and "Service Package" templates (the Private
// versions; see HANDOFF.md for why the Kaiser versions aren't built yet).
//
// window.CamoPdf.build(data) returns a Promise<Blob>. It only reads the data
// it's given, never app.js state, so the form flow can change without
// touching the layout. data:
//   kind       "install" | "service"
//   form       the FORM_DEFS entry (for checklist options and their details)
//   values     field values by key, see the key list in fields.js
//   notes      [{ label, text }], non-empty notes in order
//   photos     [{ dataUrl }] JPEG or PNG data URLs, at most 4 are used
//   signature  { pngDataUrl, name, relationship, signedAtIso, signedAtDisplay }
//   tech       { name, email }, the signed-in tech (the "completed by" line)
//   contact    { name, email }, the cover's California Mobility contact (the
//              record's HubSpot owner, or the tech when it has none)
//   company    window.FORM_COMPANY
//   warranty   window.FORM_WARRANTY
//   logoBytes  ArrayBuffer of the logo PNG, or null for a text header
//   docTitle   PDF metadata title
//
// The invoice page of the templates is left out for now (by request).

(function () {
  const W = 612;
  const H = 792;
  const ML = 43;
  const MR = W - 43;
  const CW = MR - ML;
  const CONTENT_TOP = H - 109;
  const CONTENT_BOTTOM = 64;
  // height of the signature block, see signatureBlock()
  const SIGNATURE_H = 16 + 12 + 44 + 30 + 26 + 10;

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

  // --- dates and warranty math ---

  function parseDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
    const [y, m, d] = value.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function fmtDate(date) {
    return date ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
  }

  function fmtDateValue(value) {
    const d = parseDate(value);
    return d ? fmtDate(d) : (value || "").trim();
  }

  // A term is a number of years ("1", "5") or "Lifetime"; anything else is
  // printed as typed with no covered-through date or status.
  function coverage(term, start, asOf) {
    const t = String(term || "").trim();
    if (!t) return { term: "", through: "", status: "" };
    if (/^lifetime$/i.test(t)) return { term: "Lifetime", through: "Lifetime", status: start ? "Active" : "" };
    if (!/^\d+(\.\d+)?$/.test(t) || !start) return { term: t, through: "", status: "" };
    const years = Number(t);
    const through = new Date(start);
    through.setMonth(through.getMonth() + Math.round(years * 12));
    through.setDate(through.getDate() - 1);
    const status = asOf ? (asOf <= through ? "Active" : "Expired") : "";
    return { term: t, through: fmtDate(through), status };
  }

  function dataUrlBytes(dataUrl) {
    const base64 = String(dataUrl).split(",")[1] || "";
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  // --- one rendering pass ---
  // `pageOf` maps section ids to page numbers, used for "see page N" text.
  // A long note can push a section onto a continuation page, so build() runs
  // this again when the page numbers it assumed turn out wrong.
  //
  // Layout: California Mobility's own form templates (header band, labeled
  // fill-in boxes, label tables, check boxes). Colours, rounded corners and
  // type weights: the quote customers download from the CPQ (HubSpot quote
  // template "Camo CPQ Bold", camo-quote-bold.css), which uses Arial /
  // Helvetica, so the standard Helvetica fonts match it.

  async function render(data, pageOf) {
    const { PDFDocument, StandardFonts, rgb, setCharacterSpacing } = window.PDFLib;
    const doc = await PDFDocument.create();
    doc.setTitle(pdfSafe(data.docTitle || ""));
    doc.setAuthor(pdfSafe(data.company.legalName));
    doc.setCreator("Camo completion forms");

    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
    const logo = data.logoBytes ? await doc.embedPng(data.logoBytes).catch(() => null) : null;

    const hex = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
    // The quote's palette (camo-quote-bold.css), plus the templates' dark
    // header band.
    const C = {
      band: hex("#1f2a33"),
      brand: hex("#56b0cb"),
      brandDark: hex("#4a9ab8"),
      gold: hex("#ddb244"),
      ink: hex("#1a1a1a"),
      text: hex("#333333"),
      label: hex("#7c8a94"),
      soft: hex("#5f6f79"),
      faint: hex("#c5ced4"),
      boxBg: hex("#f4f9fb"),
      boxBorder: hex("#cfe3ea"),
      headBg: hex("#eaf6fa"),
      rule: hex("#9aa8b1"),
      white: rgb(1, 1, 1),
    };
    // the quote's uppercase grey labels (.meta-label)
    const LABEL = { size: 6.5, f: bold, color: C.label, ls: 0.35 };

    const v = data.values;
    const isInstall = data.kind === "install";
    const serviceType = isInstall ? "Install" : "Service / Repair";
    const jobDate = parseDate(v.job_date);
    const subtitle = [serviceType, fmtDateValue(v.job_date)].filter(Boolean);
    const address = [v.street, v.city, [v.state, v.zip].filter(Boolean).join(" ")].map((s) => (s || "").trim()).filter(Boolean).join(", ");
    const phone = (data.company.servicePhone || "").trim();
    // The stairlifts: the install form's units list (one per stairlift
    // installed), else the single product fields (service form).
    const units = Array.isArray(v.units) && v.units.length
      ? v.units
      : [{ product: v.product, manufacturer: v.manufacturer, serial_numbers: v.serial_numbers, stairlift_type: v.stairlift_type }];
    const multi = units.length > 1;

    // page bookkeeping: [{ page, title }] and the first page of each section
    const pages = [];
    const sectionStart = {};
    let page;
    let y;
    let currentTitle;

    const width = (str, size, f = font, ls = 0) => {
      const s = pdfSafe(str);
      return f.widthOfTextAtSize(s, size) + ls * Math.max(0, s.length - 1);
    };
    const T = (str, x, yy, { size = 10, f = font, color = C.ink, ls = 0 } = {}) => {
      if (ls) page.pushOperators(setCharacterSpacing(ls));
      page.drawText(pdfSafe(str), { x, y: yy, size, font: f, color });
      if (ls) page.pushOperators(setCharacterSpacing(0));
    };
    const TR = (str, xRight, yy, opts = {}) => T(str, xRight - width(str, opts.size || 10, opts.f || font, opts.ls || 0), yy, opts);
    // Shortens text with "..." to fit a fixed-width column.
    const clip = (str, maxW, size, f = font, ls = 0) => {
      let t = pdfSafe(str);
      if (width(t, size, f, ls) <= maxW) return t;
      while (t.length > 1 && width(`${t}...`, size, f, ls) > maxW) t = t.slice(0, -1);
      return `${t.trimEnd()}...`;
    };
    const hline = (x1, x2, yy, color = C.boxBorder, thickness = 0.75) => page.drawLine({ start: { x: x1, y: yy }, end: { x: x2, y: yy }, thickness, color });

    function rrect(x, yBottom, w, h, r, opts) {
      const rr = Math.min(r, w / 2, h / 2);
      const p = `M ${rr} 0 H ${w - rr} Q ${w} 0 ${w} ${rr} V ${h - rr} Q ${w} ${h} ${w - rr} ${h} H ${rr} Q 0 ${h} 0 ${h - rr} V ${rr} Q 0 0 ${rr} 0 Z`;
      page.drawSvgPath(p, { x, y: yBottom + h, ...opts });
    }

    // A rectangle with only its top or bottom corners rounded, for the first
    // and last rows of a table.
    function rrectEnds(x, yBottom, w, h, r, { top = false, bottom = false } = {}, opts) {
      const rt = top ? Math.min(r, h / 2) : 0;
      const rb = bottom ? Math.min(r, h / 2) : 0;
      const p = `M ${rt} 0 H ${w - rt} Q ${w} 0 ${w} ${rt} V ${h - rb} Q ${w} ${h} ${w - rb} ${h} H ${rb} Q 0 ${h} 0 ${h - rb} V ${rt} Q 0 0 ${rt} 0 Z`;
      page.drawSvgPath(p, { x, y: yBottom + h, ...opts });
    }

    // Outline box; when checked, filled with the brand colour and a white tick.
    function checkbox(x, yBottom, checked, size = 10) {
      rrect(x, yBottom, size, size, 2, checked
        ? { color: C.brand }
        : { color: C.white, borderColor: C.rule, borderWidth: 0.8 });
      if (!checked) return;
      const s = size / 10;
      page.drawLine({ start: { x: x + 2.3 * s, y: yBottom + 5.2 * s }, end: { x: x + 4.3 * s, y: yBottom + 3 * s }, thickness: 1.4, color: C.white });
      page.drawLine({ start: { x: x + 4.3 * s, y: yBottom + 3 * s }, end: { x: x + 7.9 * s, y: yBottom + 7.4 * s }, thickness: 1.4, color: C.white });
    }

    function drawHeader(title) {
      page.drawRectangle({ x: 0, y: H - 77, width: W, height: 77, color: C.band });
      // the quote's top bar: brand fading into gold, under the band
      const N = 120;
      const from = [0x56, 0xb0, 0xcb];
      const to = [0xdd, 0xb2, 0x44];
      for (let i = 0; i < N; i++) {
        const t = i / (N - 1);
        const [r, g, b] = from.map((c, k) => (c + (to[k] - c) * t) / 255);
        page.drawRectangle({ x: (W / N) * i, y: H - 81, width: W / N + 0.6, height: 4, color: rgb(r, g, b) });
      }
      if (logo) {
        const lh = 36;
        const lw = (logo.width / logo.height) * lh;
        page.drawImage(logo, { x: ML, y: H - 38.5 - lh / 2, width: lw, height: lh });
      } else {
        T("CALIFORNIA MOBILITY", ML, H - 43, { size: 13, f: bold, color: C.brand });
      }
      TR(title.toUpperCase(), MR, H - 35, { size: 12.5, f: bold, color: C.white, ls: 0.3 });
      // "Install | Dec 10, 2026", the separator in gold like the templates
      let x = MR;
      const parts = [...subtitle].reverse();
      parts.forEach((part, i) => {
        x -= width(part, 7.5);
        T(part, x, H - 50, { size: 7.5, color: C.faint });
        if (i < parts.length - 1) {
          x -= width("  |  ", 7.5);
          T("  |  ", x, H - 50, { size: 7.5, color: C.gold });
        }
      });
    }

    function newPage(title) {
      page = doc.addPage([W, H]);
      pages.push({ page, title });
      currentTitle = title;
      drawHeader(title);
      y = CONTENT_TOP;
    }

    function startSection(id, title) {
      newPage(title);
      sectionStart[id] = pages.length;
    }

    function ensure(needed) {
      if (y - needed < CONTENT_BOTTOM) newPage(`${currentTitle.replace(/ \(continued\)$/, "")} (continued)`);
    }

    function heading(title) {
      ensure(40);
      y -= 12;
      T(title.toUpperCase(), ML, y, { size: 9.5, f: bold, color: C.ink, ls: 0.3 });
      y -= 6;
      hline(ML, MR, y, C.brand, 1);
      y -= 12;
    }

    function para(str, { size = 10, f = font, color = C.text, x = ML, w = CW, leading = 1.4 } = {}) {
      wrapText(str, f, size, w).forEach((line) => {
        ensure(size * leading);
        y -= size * leading;
        T(line, x, y, { size, f, color });
      });
    }

    // A row of labeled boxes, like the templates' fill-in fields.
    // cells: [{ label, value, w }] where w is a share of the row.
    function layoutRow(cells, gap) {
      const total = cells.reduce((s, c) => s + (c.w || 1), 0);
      const usable = CW - gap * (cells.length - 1);
      const laid = cells.map((c) => {
        const w = usable * ((c.w || 1) / total);
        const lines = c.custom ? [] : wrapText(c.value || "", c.bold ? bold : font, 10, w - 16);
        return { ...c, w, lines };
      });
      const h = Math.max(34, ...laid.map((c) => (c.custom ? c.h || 34 : 22 + c.lines.length * 12)));
      return { laid, h };
    }
    // the height boxRow(cells) takes
    const boxRowHeight = (cells, gap = 10) => layoutRow(cells, gap).h + 9;

    function boxRow(cells, { gap = 10 } = {}) {
      const { laid, h } = layoutRow(cells, gap);
      ensure(h + 9);
      let x = ML;
      laid.forEach((c) => {
        const bottom = y - h;
        rrect(x, bottom, c.w, h, 6, { color: C.boxBg, borderColor: C.boxBorder, borderWidth: 0.75 });
        T(clip(c.label.toUpperCase(), c.w - 16, LABEL.size, bold, LABEL.ls), x + 8, y - 11, LABEL);
        if (c.custom) c.custom(x, bottom, c.w, h);
        else c.lines.forEach((line, i) => T(line, x + 8, y - 25 - i * 12, { size: 10, f: c.bold ? bold : font }));
        x += c.w + gap;
      });
      y -= h + 9;
    }

    // Two-column table: shaded label column, content on the right. Each row
    // is { label, text } or { label, h, draw(x, top, w) }. Rounded at the
    // start and end of the table and wherever a page break cuts it.
    function labelTable(rows) {
      const LW = 108;
      const TAIL = 10;
      const labelLines = (label) => wrapText(String(label).toUpperCase(), bold, LABEL.size, LW - 20);
      const MAX_LINES = Math.floor((CONTENT_TOP - CONTENT_BOTTOM - 40) / 12.5);
      // Follows the page breaks below so a long row's first chunk fills the
      // room left on the current page instead of jumping to the next one.
      let cursor = y;
      const place = (h, last) => {
        if (cursor - h - (last ? TAIL : 0) < CONTENT_BOTTOM) cursor = CONTENT_TOP;
        cursor -= h;
      };
      const prepared = [];
      rows.forEach((r, ri) => {
        const lastRow = ri === rows.length - 1;
        if (r.draw) {
          const row = { ...r, h: r.h || 26, labelLines: labelLines(r.label) };
          place(row.h, lastRow);
          prepared.push(row);
          return;
        }
        const lines = wrapText(r.text || "", font, 10, CW - LW - 20);
        const minH = Math.max(r.minH || 26, 14 + labelLines(r.label).length * 9);
        let i = 0;
        let n = 0;
        do {
          const room = Math.floor((cursor - CONTENT_BOTTOM - TAIL - 16) / 12.5);
          const size = lines.length - i > room && room >= 3 && cursor - CONTENT_BOTTOM >= minH ? room : MAX_LINES;
          const chunk = lines.slice(i, i + size);
          const label = n ? `${r.label} (cont.)` : r.label;
          const row = { ...r, label, labelLines: labelLines(label), lines: chunk, h: Math.max(minH, 16 + chunk.length * 12.5) };
          i += size;
          n++;
          place(row.h, lastRow && i >= lines.length);
          prepared.push(row);
        } while (i < lines.length);
      });

      // draw, closing the rounded frame at each page break
      let seg = [];
      const flush = () => {
        if (!seg.length) return;
        const top = seg[0].top;
        const bottom = seg[seg.length - 1].top - seg[seg.length - 1].h;
        rrect(ML, bottom, CW, top - bottom, 6, { color: C.white, borderColor: C.boxBorder, borderWidth: 0.75 });
        rrectEnds(ML + 0.4, bottom + 0.4, LW - 0.4, top - bottom - 0.8, 5.6, { top: true, bottom: true }, { color: C.boxBg });
        // the label column's right edge squared off
        page.drawRectangle({ x: ML + LW - 6, y: bottom + 0.4, width: 6, height: top - bottom - 0.8, color: C.boxBg });
        page.drawLine({ start: { x: ML + LW, y: top }, end: { x: ML + LW, y: bottom }, thickness: 0.75, color: C.boxBorder });
        seg.forEach((r, i) => {
          if (i) hline(ML, MR, r.top);
          r.labelLines.forEach((line, li) => T(line, ML + 10, r.top - 16 - li * 9, LABEL));
          if (r.draw) r.draw(ML + LW + 10, r.top, CW - LW - 20);
          else r.lines.forEach((line, li) => T(line, ML + LW + 10, r.top - 16 - li * 12.5, { size: 10 }));
        });
        seg = [];
      };
      prepared.forEach((r, i) => {
        const need = r.h + (i === prepared.length - 1 ? TAIL : 0);
        if (y - need < CONTENT_BOTTOM) {
          flush();
          ensure(need);
        }
        seg.push({ ...r, top: y });
        y -= r.h;
      });
      flush();
      y -= 12;
    }

    // options: [{ label, pdfLabel }]; done: the ticked labels
    function checkLines(options, done) {
      const laid = options.map((o) => wrapText(fill(o.pdfLabel || o.label), font, 10.5, CW - 30));
      // a short list stays on one page
      const total = laid.reduce((s, lines) => s + lines.length * 14 + 4, 0);
      if (total < 220) ensure(total);
      options.forEach((o, i) => {
        const lines = laid[i];
        ensure(lines.length * 14 + 4);
        y -= 14;
        checkbox(ML + 6, y - 1.5, done.includes(o.label));
        lines.forEach((line, li) => T(line, ML + 24, y - li * 14, { size: 10.5 }));
        y -= (lines.length - 1) * 14 + 4;
      });
      y -= 8;
    }

    const field = (key) => data.form.sections.flatMap((s) => s.fields).find((f) => f.key === key);
    const optionsOf = (key) => (field(key)?.options || []).map((o) => (typeof o === "string" ? { label: o, detail: "" } : o));
    const ticked = (key) => (Array.isArray(v[key]) ? v[key] : []);
    const fill = (str) => String(str || "")
      .replace(/\{atServicePhone\}/g, phone ? ` at ${phone}` : "")
      .replace(/\{warrantyPage\}/g, pageOf.warranty)
      .replace(/\{signoffPage\}/g, pageOf.signoff);

    // inline check-box choices inside a table row or box
    function choices(options, selected, x, baselineY, { gap = 26, size = 10.5 } = {}) {
      let cx = x;
      options.forEach((o) => {
        checkbox(cx, baselineY - 1.5, selected.includes(o));
        T(o, cx + 15, baselineY, { size });
        cx += 15 + width(o, size) + gap;
      });
      return cx;
    }

    // a small filled-in field inside a row, like the templates' inline inputs
    function inlineBox(x, baselineY, w, text) {
      rrect(x, baselineY - 5, w, 17, 4, { color: C.boxBg, borderColor: C.boxBorder, borderWidth: 0.75 });
      T(clip(text || "", w - 12, 10), x + 6, baselineY, { size: 10 });
    }

    // --- sections ---

    function reportPage() {
      startSection("report", isInstall ? "Installation report" : "Service report");
      heading("Job details");
      boxRow([{ label: "Customer", value: v.customer_name }, { label: "Customer phone", value: v.customer_phone }]);
      boxRow([{ label: isInstall ? "Installation address" : "Service address", value: address }]);
      boxRow([
        { label: "Service type", value: serviceType },
        { label: isInstall ? "Date of installation" : "Date of service", value: fmtDateValue(v.job_date) },
        { label: "Technician", value: v.technician },
      ]);
      if (multi) {
        units.forEach((u, i) => boxRow([
          { label: `Stairlift ${i + 1}`, value: u.product, w: 1.5 },
          { label: "Serial number", value: u.serial_numbers, w: 0.8 },
          { label: "Type", value: u.stairlift_type, w: 0.6 },
        ]));
      } else {
        boxRow([{ label: "Product", value: v.product }, { label: "Serial numbers", value: v.serial_numbers }]);
      }

      if (isInstall) {
        heading("Installation details");
        const notes = (data.notes || []).map((n) => (data.notes.length > 1 ? `${n.label}:\n${n.text}` : n.text)).join("\n\n");
        labelTable([
          { label: "Stairlift type", h: 28, draw: (x, top) => choices(["Straight", "Curved", "Outdoor"], units.map((u) => u.stairlift_type), x, top - 17) },
          {
            label: "Remotes provided",
            h: 28,
            draw: (x, top) => {
              inlineBox(x, top - 17, 40, String(v.remotes_provided || ""));
              T("remote control(s)", x + 50, top - 17, { size: 10, color: C.soft });
            },
          },
          { label: "Installation notes", text: notes, minH: 76 },
        ]);
        heading("Installation verification");
        const summary = field("install_verification")?.pdfSummary;
        const opts = optionsOf("install_verification");
        const done = [...ticked("install_verification")];
        if (summary) {
          opts.push({ label: summary.label });
          const all = optionsOf(summary.tickedWhenAll).map((o) => o.label);
          if (all.length && all.every((l) => ticked(summary.tickedWhenAll).includes(l))) done.push(summary.label);
        }
        checkLines(opts, done);
      } else {
        const coverageOpts = ["Under Warranty", "Partial Warranty", "Out of Warranty"];
        boxRow([{
          label: "Warranty coverage",
          custom: (x, bottom, w, h) => {
            choices(coverageOpts, [v.warranty_coverage], x + 9, bottom + 9, { gap: 40 });
            TR(`See Warranty Coverage, page ${pageOf.warranty}, for details`, x + w - 9, bottom + h - 11, { size: 7.5, f: italic, color: C.soft });
          },
        }]);
        heading("Work performed / service issue");
        const rows = workRows();
        (data.notes || []).forEach((n) => rows.push({ label: n.label, text: n.text, minH: 40 }));
        labelTable(rows);
        heading("Unit status at completion");
        checkLines(optionsOf("unit_status"), ticked("unit_status"));
      }
    }

    // compact: the sign-off page repeats these and must still fit the signature
    function workRows(compact) {
      const m = compact ? [26, 26, 34, 26, 26] : [26, 40, 52, 34, 40];
      return [
        { label: "Reported issue", text: v.reported_issue, minH: m[0] },
        { label: "Cause", text: v.cause, minH: m[1] },
        { label: "Work performed", text: v.work_performed, minH: m[2] },
        { label: "Result", text: v.result, minH: m[3] },
        { label: "Follow-up", text: v.follow_up, minH: m[4] },
      ];
    }

    function warrantyPage() {
      const w = data.warranty;
      const start = parseDate(isInstall ? v.job_date : v.warranty_start);
      startSection("warranty", "Warranty coverage");
      heading("Warranty summary");
      units.forEach((u, i) => boxRow([
        { label: "Manufacturer", value: u.manufacturer, w: 1 },
        { label: multi ? `Stairlift ${i + 1}` : "Product", value: u.product, w: 1.1 },
        { label: multi ? "Serial number" : "Serial numbers", value: u.serial_numbers, w: 1 },
      ]));
      boxRow(isInstall
        ? [
            { label: "Warranty start (installation date)", value: fmtDateValue(v.job_date) },
            { label: "Status as of (installation date)", value: fmtDateValue(v.job_date) },
          ]
        : [
            { label: "Warranty start (original installation date)", value: fmtDateValue(v.warranty_start) },
            { label: "Date of service", value: fmtDateValue(v.job_date) },
          ]);

      heading("Coverage status");
      const RH = 22;
      const cols = { comp: ML + 9, by: ML + 186, term: ML + 292, through: ML + 362, status: ML + 462 };
      const rowsN = w.components.length;
      ensure(RH * (rowsN + 1) + 40);
      const top = y;
      const tableH = RH * (rowsN + 1);
      rrect(ML, top - tableH, CW, tableH, 6, { color: C.white, borderColor: C.boxBorder, borderWidth: 0.75 });
      rrectEnds(ML + 0.4, top - RH, CW - 0.8, RH - 0.4, 5.6, { top: true }, { color: C.headBg });
      [["Component / service", cols.comp], ["Covered by", cols.by], ["Term (yrs)", cols.term], ["Covered through", cols.through], ["Status", cols.status]]
        .forEach(([label, x]) => T(label.toUpperCase(), x, top - 14.5, { size: 7, f: bold, color: C.brandDark, ls: 0.3 }));
      y = top - RH;
      w.components.forEach((comp, i) => {
        const c = coverage(v[`warranty_term_${comp.key}`], start, jobDate);
        const rt = y;
        if (i % 2 === 1) rrectEnds(ML + 0.4, rt - RH + 0.4, CW - 0.8, RH - 0.4, 5.6, { bottom: i === rowsN - 1 }, { color: C.boxBg });
        hline(ML, MR, rt);
        T(clip(comp.label, cols.by - cols.comp - 8, 9.5), cols.comp, rt - 15, { size: 9.5 });
        const cmi = comp.coveredBy !== "Manufacturer";
        T(clip(comp.coveredBy, cols.term - cols.by - 8, 9.5, cmi ? bold : font), cols.by, rt - 15, { size: 9.5, color: cmi ? C.brandDark : C.ink, f: cmi ? bold : font });
        T(clip(c.term, cols.through - cols.term - 8, 9.5), cols.term, rt - 15, { size: 9.5 });
        T(clip(c.through, cols.status - cols.through - 8, 9.5), cols.through, rt - 15, { size: 9.5 });
        T(c.status, cols.status, rt - 15, { size: 9.5, f: bold, color: c.status === "Expired" ? C.soft : C.brandDark });
        y -= RH;
      });
      y -= 4;
      para(`Terms are in years (for example 1 or 5) or "Lifetime". Covered-through dates and status are calculated from the warranty start date, as of the ${isInstall ? "installation date" : "date of service"} shown above.`, { size: 7.5, color: C.soft, leading: 1.35 });
      y -= 10;

      heading("What is not covered");
      // a box like the template's, the lines inside it
      const exLines = w.exclusions.flatMap((line) => wrapText(`-  ${line}`, font, 9.5, CW - 20));
      const exH = 12 + exLines.length * 13.5;
      ensure(exH + 12);
      rrect(ML, y - exH, CW, exH, 6, { color: C.white, borderColor: C.boxBorder, borderWidth: 0.75 });
      exLines.forEach((line, i) => T(line, ML + 10, y - 16 - i * 13.5, { size: 9.5 }));
      y -= exH + 12;

      para(w.manufacturerNote, { size: 7.5, f: italic, color: C.soft });
    }

    function signatureBlock(sig) {
      // kept together on one page
      ensure(SIGNATURE_H);
      y -= 16;
      T("Customer sign-off obtained:", ML, y, { size: 10.5, f: bold });
      // the unsigned preview on the review page leaves this blank
      choices(["Yes", "No"], sig.signed ? ["Yes"] : [], ML + width("Customer sign-off obtained:", 10.5, bold) + 14, y, { gap: 24 });
      y -= 12;

      const lineL = { x1: ML, x2: ML + 262 };
      const lineR = { x1: ML + 323, x2: ML + 475 };
      // signature image sits on the first line: app.js crops it to the ink,
      // so its bottom edge is the lowest stroke. Fit it in the box above the
      // line, keeping its shape.
      y -= 44;
      if (sig.img) {
        const fit = Math.min((lineL.x2 - lineL.x1 - 8) / sig.img.width, 40 / sig.img.height);
        page.drawImage(sig.img, { x: ML + 4, y: y + 2, width: sig.img.width * fit, height: sig.img.height * fit });
      }
      T(sig.date, lineR.x1 + 2, y + 5, { size: 10.5 });
      hline(lineL.x1, lineL.x2, y, C.ink, 0.8);
      hline(lineR.x1, lineR.x2, y, C.ink, 0.8);
      T("Customer or authorized representative signature", lineL.x1, y - 12, { size: 7.5, color: C.soft });
      T("Date", lineR.x1, y - 12, { size: 7.5, color: C.soft });

      y -= 30;
      T(clip(sig.name, lineL.x2 - lineL.x1 - 4, 10.5), lineL.x1 + 2, y + 5, { size: 10.5 });
      T(clip(sig.relationship, lineR.x2 - lineR.x1 - 4, 10.5), lineR.x1 + 2, y + 5, { size: 10.5 });
      hline(lineL.x1, lineL.x2, y, C.ink, 0.8);
      hline(lineR.x1, lineR.x2, y, C.ink, 0.8);
      T("Printed name", lineL.x1, y - 12, { size: 7.5, color: C.soft });
      T("Relationship to customer (if not customer)", lineR.x1, y - 12, { size: 7.5, color: C.soft });
      y -= 26;
      if (sig.signed) T(clip(`Signed ${sig.signedAtDisplay}.  Completed by ${sig.completedBy}.`, CW, 7.5), ML, y, { size: 7.5, color: C.label });
      y -= 10;
    }

    function ackRows() {
      // Several stairlifts share one box, a line each, so the
      // acknowledgment and signature still fit on the sign-off page.
      if (multi) {
        const lines = units.map((u, i) => `${i + 1}.  ${(u.product || "").trim()}${u.serial_numbers ? `  (serial ${u.serial_numbers.trim()})` : ""}`);
        return [
          [{ label: `Stairlifts (${units.length})`, value: lines.join("\n") }],
          [
            { label: isInstall ? "Date of installation" : "Date of service", value: fmtDateValue(v.job_date), w: 0.8 },
            { label: isInstall ? "Installation address" : "Service address", value: address, w: 2.3 },
          ],
        ];
      }
      return [
        [
          { label: "Product", value: v.product, w: 1.5 },
          { label: "Serial numbers", value: v.serial_numbers, w: 0.8 },
          { label: isInstall ? "Date of installation" : "Date of service", value: fmtDateValue(v.job_date), w: 0.8 },
        ],
        [{ label: isInstall ? "Installation address" : "Service address", value: address }],
      ];
    }

    function signoffPage(sig) {
      startSection("signoff", "Customer sign-off");
      const texts = data.company.acknowledgment[data.kind];
      if (isInstall) {
        heading("Customer installation checklist");
        para("The technician reviewed the following with me:", { size: 10, leading: 1.2 });
        y -= 6;
        const items = optionsOf("customer_checklist");
        const done = ticked("customer_checklist");
        const colW = (CW - 24) / 2;
        const half = Math.ceil(items.length / 2);
        const layout = (list) => list.map((o) => {
          const detail = wrapText(fill(o.detail), font, 7.5, colW - 22);
          return { o, detail, h: 15 + detail.length * 9.2 + 9 };
        });
        const left = layout(items.slice(0, half));
        const right = layout(items.slice(half));
        const colH = Math.max(left.reduce((s, i) => s + i.h, 0), right.reduce((s, i) => s + i.h, 0));
        ensure(colH);
        const top = y;
        [[left, ML], [right, ML + colW + 24]].forEach(([list, x]) => {
          let cy = top;
          list.forEach(({ o, detail, h }) => {
            checkbox(x, cy - 12.5, done.includes(o.label));
            T(o.label, x + 18, cy - 11, { size: 10.5, f: bold });
            detail.forEach((line, i) => T(line, x + 18, cy - 22 - i * 9.2, { size: 7.5, color: C.soft }));
            cy -= h;
          });
        });
        y = top - colH - 4;
      } else {
        heading("Service summary");
        labelTable(workRows(true));
        heading("Unit status at completion");
        checkLines(optionsOf("unit_status"), ticked("unit_status"));
      }

      // acknowledgment, its fields and the signature stay on one page
      const ackLines = wrapText(texts, font, 10.5, CW);
      const fieldsH = ackRows().reduce((s, cells) => s + boxRowHeight(cells), 0);
      ensure(30 + ackLines.length * 15.2 + 8 + fieldsH + (isInstall ? 0 : 18) + SIGNATURE_H);
      heading("Customer acknowledgment");
      para(texts, { size: 10.5, leading: 1.45 });
      y -= 8;
      ackRows().forEach((cells) => boxRow(cells));
      if (!isInstall) {
        y -= 4;
        T(phone ? `For any future service needs, contact California Mobility at ${phone}.` : "For any future service needs, contact California Mobility.", ML, y - 6, { size: 10 });
        y -= 14;
      }
      signatureBlock(sig);
    }

    async function photosPage() {
      // A photo pdf-lib can't read is left out rather than failing the PDF.
      const images = [];
      for (const photo of (data.photos || []).slice(0, 4)) {
        try {
          const bytes = dataUrlBytes(photo.dataUrl);
          images.push(/^data:image\/png/i.test(photo.dataUrl) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes));
        } catch {
          // skipped
        }
      }
      if (!images.length) return;
      startSection("photos", "Photo documentation");
      heading("Photos");
      const gap = 14;
      const bw = (CW - gap) / 2;
      const bh = Math.min(290, (y - CONTENT_BOTTOM - gap) / 2);
      for (let i = 0; i < images.length; i++) {
        const col = i % 2;
        const row = Math.floor(i / 2);
        const x = ML + col * (bw + gap);
        const top = y - row * (bh + gap);
        rrect(x, top - bh, bw, bh, 8, { color: C.boxBg, borderColor: C.boxBorder, borderWidth: 0.75 });
        const img = images[i];
        const scale = Math.min((bw - 12) / img.width, (bh - 12) / img.height);
        const iw = img.width * scale;
        const ih = img.height * scale;
        page.drawImage(img, { x: x + (bw - iw) / 2, y: top - bh + (bh - ih) / 2, width: iw, height: ih });
      }
      y -= 2 * bh + gap;
    }

    // The contents table uses pageOf, like the "see page N" text, so a
    // cover that runs onto a second page simply moves everything after it.
    function coverPage() {
      startSection("cover", isInstall ? "Installation package" : "Service package");
      heading(isInstall ? "Customer & installation" : "Customer & service");
      boxRow([{ label: "Customer name", value: v.customer_name }, { label: "Customer phone", value: v.customer_phone }]);
      boxRow([{ label: "Customer email", value: v.customer_email }, { label: isInstall ? "Date of installation" : "Date of service", value: fmtDateValue(v.job_date) }]);
      boxRow([{ label: isInstall ? "Installation address" : "Service address", value: address }]);
      boxRow([{ label: multi ? `Products (${units.length} stairlifts)` : "Product", value: v.product }]);

      heading("Package contents checklist");
      const contents = isInstall
        ? [
            { id: "report", title: "Installation report", sub: "Product, serial numbers, installation details" },
            { id: "warranty", title: "Warranty coverage", sub: "Coverage, terms and covered-through dates" },
            { id: "signoff", title: "Customer sign-off / proof of delivery", sub: "Installation checklist signed by customer or representative" },
            { id: "photos", title: "Photo documentation", sub: "Installed stairlift, landings, power supply, serial label" },
          ]
        : [
            { id: "report", title: "Service report", sub: "Product, serial numbers, warranty coverage, work performed" },
            { id: "warranty", title: "Warranty coverage", sub: "Warranty status of each component as of the service date" },
            { id: "signoff", title: "Customer sign-off", sub: "Service summary signed by customer or representative" },
          ];
      const HH = 22;
      const RH = 30;
      const tableH = HH + RH * contents.length;
      const top = y;
      rrect(ML, top - tableH, CW, tableH, 6, { color: C.white, borderColor: C.boxBorder, borderWidth: 0.75 });
      rrectEnds(ML + 0.4, top - HH, CW - 0.8, HH - 0.4, 5.6, { top: true }, { color: C.headBg });
      const head = { size: 7, f: bold, color: C.brandDark, ls: 0.3 };
      T("DOCUMENT", ML + 38, top - 14.5, head);
      T("STATUS", ML + 420, top - 14.5, head);
      TR("PAGE", MR - 10, top - 14.5, head);
      y = top - HH;
      contents.forEach((item, i) => {
        const included = !!pageOf[item.id];
        const rt = y;
        if (i % 2 === 0) rrectEnds(ML + 0.4, rt - RH + 0.4, CW - 0.8, RH - 0.4, 5.6, { bottom: i === contents.length - 1 }, { color: C.boxBg });
        hline(ML, MR, rt);
        checkbox(ML + 12, rt - 19, included);
        T(item.title, ML + 38, rt - 13, { size: 10.5 });
        T(item.sub, ML + 38, rt - 23.5, { size: 7.5, color: C.soft });
        T(included ? "INCLUDED" : "NOT INCLUDED", ML + 420, rt - 18.5, { size: 7.5, f: bold, color: included ? C.brandDark : C.label, ls: 0.3 });
        if (included) TR(String(pageOf[item.id]), MR - 10, rt - 18.5, { size: 10.5 });
        y -= RH;
      });
      y -= 18;

      heading("Your California Mobility contact");
      boxRow([
        { label: "CMI contact", value: (data.contact || data.tech).name },
        { label: "Phone / email", value: (data.contact || data.tech).email },
        { label: "Service phone", value: phone, bold: true },
      ]);
    }

    // --- build: cover, then the sections ---

    const sigImg = data.signature.pngDataUrl ? await doc.embedPng(data.signature.pngDataUrl) : null;
    const signedAt = data.signature.signedAtIso ? new Date(data.signature.signedAtIso) : null;
    const sig = {
      img: sigImg,
      name: data.signature.name || "",
      relationship: data.signature.relationship || "",
      date: signedAt ? fmtDate(signedAt) : "",
      signedAtDisplay: data.signature.signedAtDisplay || "",
      completedBy: [data.tech.name, data.tech.email].filter(Boolean).join(", "),
      // false for the unsigned preview on the review page
      signed: !!(sigImg && signedAt),
    };

    coverPage();
    reportPage();
    warrantyPage();
    signoffPage(sig);
    if (isInstall) await photosPage();

    // footers on every page
    const total = pages.length;
    pages.forEach(({ page: p }, i) => {
      page = p;
      hline(ML, MR, 46, C.boxBorder, 0.6);
      let x = ML;
      T(data.company.legalName, x, 33, { size: 7.5, f: bold });
      x += width(data.company.legalName, 7.5, bold);
      T(`   |   ${data.company.website}   |   ${data.company.footerNote}`, x, 33, { size: 7.5, color: C.label });
      TR(`Page ${i + 1} of ${total}`, MR, 33, { size: 7.5, color: C.label });
    });

    return { doc, pageOf: { report: sectionStart.report, warranty: sectionStart.warranty, signoff: sectionStart.signoff, photos: sectionStart.photos } };
  }

  async function build(data) {
    // The usual layout, page numbers checked after rendering: only a very long
    // note or summary pushes a section onto a continuation page.
    const hasPhotos = data.kind === "install" && (data.photos || []).length > 0;
    let pageOf = { report: 2, warranty: 3, signoff: 4, photos: hasPhotos ? 5 : undefined };
    const same = (a, b) => ["report", "warranty", "signoff", "photos"].every((k) => a[k] === b[k]);
    let result;
    for (let pass = 0; pass < 4; pass++) {
      result = await render(data, pageOf);
      if (same(result.pageOf, pageOf)) break;
      pageOf = result.pageOf;
    }
    const bytes = await result.doc.save();
    return new Blob([bytes], { type: "application/pdf" });
  }

  window.CamoPdf = { build, coverage, parseDate };
})();
