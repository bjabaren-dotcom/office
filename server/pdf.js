'use strict';
// Builds the filled / signed power-of-attorney PDF on top of the office template.
// Coordinates in the template config are PDF points measured from the TOP-LEFT
// corner of the page's crop box, so they match what the admin editor shows.

const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const bidiFactory = require('bidi-js');

const bidi = bidiFactory();
const FONT_DIR = path.join(__dirname, '..', 'fonts');
const FONT_BYTES = {
  regular: fs.readFileSync(path.join(FONT_DIR, 'DavidLibre-Regular.ttf')),
  bold: fs.readFileSync(path.join(FONT_DIR, 'DavidLibre-Bold.ttf')),
};

const HEBREW_MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי',
  'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

// Date parts in Israel time, independent of the server's time zone.
function israelDateParts(date) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const month = Number(p.month);
  return {
    day: String(Number(p.day)),
    month: String(month),
    monthName: HEBREW_MONTHS[month - 1],
    year: p.year,
    full: `${p.day}/${p.month}/${p.year}`,
    time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}`,
  };
}

function autoValue(type, parts) {
  switch (type) {
    case 'date_day': return parts.day;
    case 'date_month': return parts.monthName;
    case 'date_month_num': return parts.month;
    case 'date_year': return parts.year;
    case 'date_full': return parts.full;
    default: return null;
  }
}

const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<',
  '\u00AB': '\u00BB', '\u00BB': '\u00AB', '\u2039': '\u203A', '\u203A': '\u2039' };

// Convert a logical (typed) string into visual left-to-right glyph order
// using the Unicode Bidirectional Algorithm, with an RTL paragraph direction.
function toVisual(text) {
  const str = String(text).normalize('NFC');
  if (!/[֐-׿؀-ۿ]/.test(str)) return str;
  const levels = bidi.getEmbeddingLevels(str, 'rtl');
  const chars = str.split('');
  // mirror paired punctuation inside right-to-left runs (odd levels)
  for (let i = 0; i < chars.length; i++) {
    if ((levels.levels[i] & 1) && MIRROR[chars[i]]) chars[i] = MIRROR[chars[i]];
  }
  const segments = bidi.getReorderSegments(str, levels);
  segments.forEach(([start, end]) => {
    const rev = chars.slice(start, end + 1).reverse();
    for (let i = 0; i < rev.length; i++) chars[start + i] = rev[i];
  });
  return chars.join('');
}

// We already hand pdf-lib text in visual order (see toVisual). fontkit would
// otherwise detect a Hebrew run and reverse it a second time, so pin its
// layout direction to left-to-right.
function forceVisualOrderLayout(pdfFont) {
  const fkFont = pdfFont && pdfFont.embedder && pdfFont.embedder.font;
  if (!fkFont || fkFont.__ltrPatched) return;
  const original = fkFont.layout.bind(fkFont);
  fkFont.layout = (text, features, script, language) => original(text, features, 'latn', 'ENG', 'ltr');
  fkFont.__ltrPatched = true;
}

function cleanText(v, maxLength) {
  let s = String(v == null ? '' : v)
    // strip control chars and explicit bidi controls a user might paste
    .replace(/[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLength && s.length > maxLength) s = s.slice(0, maxLength);
  return s;
}

function drawFittedText(page, font, text, box, crop) {
  const visual = toVisual(text);
  let size = box.fontSize || 12;
  const minSize = 6;
  const pad = 1;
  const avail = Math.max(4, box.w - pad * 2);
  let width = font.widthOfTextAtSize(visual, size);
  while (width > avail && size > minSize) {
    size -= 0.25;
    width = font.widthOfTextAtSize(visual, size);
  }
  let x;
  const align = box.align || 'right';
  if (align === 'left') x = box.x + pad;
  else if (align === 'center') x = box.x + (box.w - width) / 2;
  else x = box.x + box.w - pad - width;
  // vertically centre the cap-height inside the box
  const baselineTop = box.y + box.h / 2 + size * 0.33;
  page.drawText(visual, {
    x: crop.x + x,
    y: crop.y + crop.height - baselineTop,
    size,
    font,
    color: rgb(0.05, 0.09, 0.32),
  });
}

/**
 * @param {Buffer|Uint8Array} templateBytes  original template PDF
 * @param {object} config                    template config (fields, signature)
 * @param {object} values                    user values keyed by field key
 * @param {object} opts { signaturePng?: Buffer, date?: Date, docRef?: string, preview?: bool }
 */
async function buildPdf(templateBytes, config, values, opts = {}) {
  const pdf = await PDFDocument.load(templateBytes, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(FONT_BYTES.regular, { subset: false });
  forceVisualOrderLayout(font);
  const pages = pdf.getPages();
  const date = opts.date || new Date();
  const parts = israelDateParts(date);

  for (const f of config.fields || []) {
    const page = pages[f.page || 0];
    if (!page) continue;
    const crop = page.getCropBox();
    let text = autoValue(f.type, parts);
    if (text == null) text = cleanText(values[f.key], f.maxLength);
    if (!text) continue;
    if (f.prefix) text = f.prefix + text;
    drawFittedText(page, font, text, f, crop);
  }

  if (opts.signaturePng) {
    const img = await pdf.embedPng(opts.signaturePng);
    for (const sig of signatureBoxes(config)) {
      const page = pages[sig.page || 0];
      if (!page) continue;
      const crop = page.getCropBox();
      const scale = Math.min(sig.w / img.width, sig.h / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      page.drawImage(img, {
        x: crop.x + sig.x + (sig.w - w) / 2,
        y: crop.y + crop.height - (sig.y + sig.h) + (sig.h - h) / 2,
        width: w,
        height: h,
      });
    }
  }

  if (opts.docRef && config.footer !== false) {
    // small audit line in the bottom margin of the last page
    const page = pages[pages.length - 1];
    const crop = page.getCropBox();
    const line = `נחתם אלקטרונית ${parts.full} ${parts.time} · אסמכתא ${opts.docRef}`;
    const visual = toVisual(line);
    const size = 7;
    const width = font.widthOfTextAtSize(visual, size);
    page.drawText(visual, {
      x: crop.x + (crop.width - width) / 2,
      y: crop.y + 14,
      size,
      font,
      color: rgb(0.45, 0.45, 0.45),
    });
  }

  const docName = (config.texts && config.texts.docName) || 'ייפוי כוח';
  pdf.setTitle(opts.preview ? `${docName} – תצוגה מקדימה` : `${docName} – חתום`);
  pdf.setProducer('סעאדה, ג׳בארין ושות׳ – מערכת ייפוי כוח');
  pdf.setCreator('poa-app');
  pdf.setModificationDate(date);
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

// Older configs stored a single `signature`; newer ones a `signatures` list.
function signatureBoxes(config) {
  if (Array.isArray(config.signatures)) return config.signatures;
  return config.signature ? [config.signature] : [];
}

async function inspectTemplate(bytes) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return pdf.getPages().map((p) => {
    const c = p.getCropBox();
    return { width: c.width, height: c.height, rotation: p.getRotation().angle || 0 };
  });
}

module.exports = { buildPdf, inspectTemplate, signatureBoxes, toVisual, israelDateParts, cleanText };
