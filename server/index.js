'use strict';
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const express = require('express');
const { Storage } = require('./storage');
const { buildPdf, inspectTemplate, signatureBoxes, cleanText, israelDateParts } = require('./pdf');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

const cfg = {
  port: Number(process.env.PORT) || 3000,
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  officeWhatsapp: process.env.OFFICE_WHATSAPP || '0523355114',
  trustProxy: process.env.TRUST_PROXY !== '0',
  officeName: 'סעאדה, ג׳בארין ושות׳ – משרד עורכי דין',
};

const storage = new Storage(cfg.dataDir === 'none' ? null : cfg.dataDir);
let sessionSecret = process.env.SESSION_SECRET || '';

const AUTO_TYPES = new Set(['date_day', 'date_month', 'date_month_num', 'date_year', 'date_full']);
const INPUT_TYPES = new Set(['text', 'id', 'phone', 'email', 'number']);
const SESSION_COOKIE = 'poa_admin';
const SESSION_DAYS = 14;

// ---------------------------------------------------------------- helpers
const adminConfigured = () => cfg.adminPassword.length >= 8;

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  const a = Buffer.from(mac); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Date.now()) return null;
    // a password change invalidates existing sessions
    if (p.pw !== sha256(cfg.adminPassword).slice(0, 16)) return null;
    return p;
  } catch { return null; }
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}

function isAdmin(req) {
  if (!adminConfigured()) return false;
  return !!verifySession(parseCookies(req)[SESSION_COOKIE]);
}

function passwordMatches(given) {
  const a = Buffer.from(sha256(String(given || '')));
  const b = Buffer.from(sha256(cfg.adminPassword));
  return crypto.timingSafeEqual(a, b);
}

function baseUrl(req) {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;
  return `${req.protocol}://${req.get('host')}`;
}

function normalizeWhatsapp(raw) {
  let d = String(raw || '').replace(/[^\d]/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = `972${d.slice(1)}`; // Israeli local format
  return d.length >= 10 && d.length <= 15 ? d : '';
}

function validIsraeliId(id) {
  const s = String(id || '').replace(/\D/g, '');
  if (s.length < 5 || s.length > 9) return false;
  const p = s.padStart(9, '0');
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(p[i]) * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

// simple in-memory fixed-window rate limiter
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    h.n += 1;
    if (h.n > max) return res.status(429).json({ error: 'יותר מדי ניסיונות. נסו שוב בעוד מספר דקות.' });
    return next();
  };
}

// A field key may be placed several times (e.g. the name on page 1 and page 2);
// the client is asked once per key.
function clientFields(config) {
  const byKey = new Map();
  for (const f of config.fields || []) {
    if (AUTO_TYPES.has(f.type)) continue;
    const prev = byKey.get(f.key);
    if (prev) { prev.required = prev.required || !!f.required; continue; }
    byKey.set(f.key, {
      key: f.key, label: f.label, type: f.type, required: !!f.required,
      placeholder: f.placeholder || '', help: f.help || '', maxLength: f.maxLength || 120,
      autocomplete: f.autocomplete || 'off',
    });
  }
  return [...byKey.values()];
}

const DEFAULT_TEXTS = {
  docName: 'ייפוי כוח',
  heading: 'מילוי וחתימה על ייפוי כוח',
  previewLead: 'קראו את ייפוי הכוח המלא ובדקו שהפרטים נכונים.',
  consent: 'קראתי את ייפוי הכוח, הפרטים נכונים ואני מאשר/ת את חתימתי עליו.',
  submitLabel: 'אישור ויצירת ייפוי כוח חתום',
  doneTitle: 'ייפוי הכוח נחתם',
  waMessage: 'שלום, מצורף קישור לייפוי הכוח שחתמתי עליו',
  filePrefix: 'ייפוי-כוח-חתום',
};
const textsOf = (config) => ({ ...DEFAULT_TEXTS, ...(config.texts || {}) });
const safeFilePart = (v) => cleanText(v, 60).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '-');

function validateValues(config, raw) {
  const values = {};
  const errors = {};
  for (const f of clientFields(config)) {
    const v = cleanText(raw && raw[f.key], f.maxLength);
    if (f.required && !v) { errors[f.key] = 'שדה חובה'; continue; }
    if (v && f.type === 'id' && !validIsraeliId(v)) { errors[f.key] = 'מספר תעודת זהות אינו תקין'; continue; }
    if (v && f.type === 'phone' && !(/^[\d+\-\s()]{7,20}$/.test(v) && v.replace(/\D/g, '').length >= 9)) { errors[f.key] = 'מספר טלפון אינו תקין'; continue; }
    if (v && f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { errors[f.key] = 'כתובת דוא״ל אינה תקינה'; continue; }
    values[f.key] = f.type === 'id' ? v.replace(/\D/g, '').padStart(9, '0') : v;
  }
  return { values, errors };
}

// Sanitize an admin-submitted template config.
function sanitizeConfig(input, pages) {
  if (!input || typeof input !== 'object') throw new Error('תצורה חסרה');
  const num = (v, min, max, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F]/g, ' ').slice(0, max);
  const typeOfKey = new Map();
  const fields = (Array.isArray(input.fields) ? input.fields : []).slice(0, 60).map((f, i) => {
    const type = AUTO_TYPES.has(f.type) || INPUT_TYPES.has(f.type) ? f.type : 'text';
    let key = /^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(f.key) ? f.key : `field${i + 1}`;
    // the same key may appear in several places, but always with one type
    while (typeOfKey.has(key) && typeOfKey.get(key) !== type) key = `${key}_${i}`;
    typeOfKey.set(key, type);
    const page = Math.round(num(f.page, 0, pages.length - 1, 0));
    const pg = pages[page];
    return {
      key, type,
      label: str(f.label, 80) || key,
      required: !!f.required && !AUTO_TYPES.has(type),
      placeholder: str(f.placeholder, 120), help: str(f.help, 200), prefix: str(f.prefix, 30),
      maxLength: Math.round(num(f.maxLength, 1, 300, 120)),
      autocomplete: ['name', 'off', 'tel', 'email'].includes(f.autocomplete) ? f.autocomplete : 'off',
      page,
      x: num(f.x, 0, pg.width, 0), y: num(f.y, 0, pg.height, 0),
      w: num(f.w, 8, pg.width, 100), h: num(f.h, 6, 200, 16),
      fontSize: num(f.fontSize, 6, 36, 12),
      align: ['right', 'left', 'center'].includes(f.align) ? f.align : 'right',
    };
  });
  const rawSigs = Array.isArray(input.signatures) ? input.signatures : (input.signature ? [input.signature] : []);
  const signatures = rawSigs.slice(0, 20).map((s) => {
    const page = Math.round(num(s.page, 0, pages.length - 1, 0));
    const pg = pages[page];
    return { page, x: num(s.x, 0, pg.width, 0), y: num(s.y, 0, pg.height, 0), w: num(s.w, 20, pg.width, 150), h: num(s.h, 10, pg.height, 40) };
  });
  const texts = {};
  const tin = input.texts || {};
  for (const k of Object.keys(DEFAULT_TEXTS)) texts[k] = str(tin[k], 200).trim() || DEFAULT_TEXTS[k];
  return { name: str(input.name, 100), fields, signatures, texts, footer: input.footer !== false };
}

async function loadPdfBytes(tpl) { return fsp.readFile(tpl.pdfPath); }

async function getSettings() {
  const s = await storage.getSettings();
  return { whatsappNumber: s.whatsappNumber || normalizeWhatsapp(cfg.officeWhatsapp) || '' };
}

async function linkSharingStatus() {
  const settings = await getSettings();
  const reasons = [];
  if (!storage.ready) reasons.push('storage');
  if (!adminConfigured()) reasons.push('admin');
  if (!settings.whatsappNumber) reasons.push('whatsapp');
  return { enabled: reasons.length === 0, reasons, settings };
}

function decodeSignature(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 100 || buf.length > 2_000_000) return null;
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  return buf;
}

// ---------------------------------------------------------------- app
const app = express();
app.disable('x-powered-by');
if (cfg.trustProxy) app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' blob: data:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});

const noStore = (res) => res.set({ 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' });

// Same-origin check for state-changing requests (defence in depth on top of SameSite cookies).
function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'בקשה נדחתה' });
    } catch { return res.status(403).json({ error: 'בקשה נדחתה' }); }
  }
  return next();
}

app.use('/fonts', express.static(path.join(ROOT, 'fonts'), { maxAge: '30d', immutable: true }));
app.use('/vendor', express.static(path.join(PUBLIC, 'vendor'), { maxAge: '7d' }));
// Scripts and styles are revalidated on every load, so a deploy reaches every browser at once.
app.use('/assets', express.static(path.join(PUBLIC, 'assets'), { cacheControl: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));

// The HTML pages reference /assets/* with a version stamp taken from the files' contents,
// so a browser that still holds an older copy fetches the new one.
const ASSET_VERSION = (() => {
  const h = crypto.createHash('sha256');
  const dir = path.join(PUBLIC, 'assets');
  for (const name of fs.readdirSync(dir).sort()) h.update(name).update(fs.readFileSync(path.join(dir, name)));
  return h.digest('hex').slice(0, 10);
})();
const pageCache = new Map();
function sendPage(res, file) {
  if (!pageCache.has(file)) {
    const html = fs.readFileSync(path.join(PUBLIC, file), 'utf8')
      .replace(/(["'])\/assets\/([\w.-]+)\1/g, `$1/assets/$2?v=${ASSET_VERSION}$1`);
    pageCache.set(file, html);
  }
  noStore(res);
  res.type('html').send(pageCache.get(file));
}

// ---- client page (the single permanent link)
app.get(['/', '/sign'], (req, res) => {
  sendPage(res, 'index.html');
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/form', async (req, res) => {
  noStore(res);
  const tpl = await storage.currentTemplate();
  const pages = await inspectTemplate(await loadPdfBytes(tpl));
  const link = await linkSharingStatus();
  res.json({
    officeName: cfg.officeName,
    templateVersion: tpl.id,
    pageCount: pages.length,
    fields: clientFields(tpl.config),
    signatureCount: signatureBoxes(tpl.config).length,
    texts: textsOf(tpl.config),
    linkSharing: link.enabled,
  });
});

const jsonBody = express.json({ limit: '4mb' });
const previewLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60 });
const submitLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 });

async function resolveTemplate(version) {
  const tpl = (version && (await storage.getTemplate(version))) || null;
  return tpl || storage.currentTemplate();
}

app.post('/api/preview', sameOrigin, previewLimiter, jsonBody, async (req, res) => {
  noStore(res);
  try {
    const tpl = await resolveTemplate(req.body && req.body.templateVersion);
    const { values, errors } = validateValues(tpl.config, req.body && req.body.values);
    if (Object.keys(errors).length) return res.status(422).json({ errors });
    const pdf = await buildPdf(await loadPdfBytes(tpl), tpl.config, values, { preview: true });
    res.set('Content-Type', 'application/pdf');
    return res.send(pdf);
  } catch (e) {
    console.error('preview failed', e);
    return res.status(500).json({ error: 'יצירת התצוגה המקדימה נכשלה' });
  }
});

app.post('/api/submit', sameOrigin, submitLimiter, jsonBody, async (req, res) => {
  noStore(res);
  try {
    const body = req.body || {};
    const tpl = await resolveTemplate(body.templateVersion);
    const { values, errors } = validateValues(tpl.config, body.values);
    if (Object.keys(errors).length) return res.status(422).json({ errors });
    const sigPng = decodeSignature(body.signature);
    if (signatureBoxes(tpl.config).length && !sigPng) return res.status(422).json({ error: 'חסרה חתימה' });
    const texts = textsOf(tpl.config);

    const id = Storage.newId(16); // 128-bit random, carries no personal data
    const ref = crypto.randomBytes(4).toString('hex').toUpperCase();
    const now = new Date();
    const pdf = await buildPdf(await loadPdfBytes(tpl), tpl.config, values, { signaturePng: sigPng, date: now, docRef: ref });
    const digest = sha256(pdf);

    let stored = false;
    if (storage.ready) {
      try {
        await storage.saveDocument(id, pdf, {
          id, ref, createdAt: now.toISOString(), templateVersion: tpl.id, docName: texts.docName, filePrefix: texts.filePrefix, values, sha256: digest,
          signedAtIsrael: israelDateParts(now),
          client: { ip: req.ip, userAgent: String(req.get('user-agent') || '').slice(0, 300) },
        });
        stored = true;
      } catch (e) {
        console.error('saving document failed', e);
      }
    }

    const link = await linkSharingStatus();
    let whatsappUrl = null;
    let officeLink = null;
    if (stored && link.enabled) {
      officeLink = `${baseUrl(req)}/admin/doc/${id}`;
      const text = `${texts.waMessage}\n${officeLink}`;
      whatsappUrl = `https://wa.me/${link.settings.whatsappNumber}?text=${encodeURIComponent(text)}`;
    }

    const filename = `${safeFilePart(texts.filePrefix) || 'מסמך-חתום'}-${israelDateParts(now).full.replace(/\//g, '-')}-${ref}.pdf`;
    return res.json({
      ok: true, stored, ref, filename, sha256: digest, whatsappUrl,
      pdfBase64: pdf.toString('base64'),
    });
  } catch (e) {
    console.error('submit failed', e);
    return res.status(500).json({ error: 'יצירת המסמך נכשלה. נסו שוב.' });
  }
});

// ---------------------------------------------------------------- admin
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });

function requireAdmin(req, res, next) {
  noStore(res);
  if (!adminConfigured()) return res.status(503).json({ error: 'not_configured' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  return next();
}

function setSessionCookie(req, res) {
  const token = signSession({ exp: Date.now() + SESSION_DAYS * 864e5, pw: sha256(cfg.adminPassword).slice(0, 16), n: Storage.newId(8) });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: SESSION_DAYS * 864e5,
  });
}

app.get(['/admin', '/admin/', '/admin/doc/:id'], (req, res) => {
  sendPage(res, 'admin.html');
});

app.get('/admin/api/status', (req, res) => {
  noStore(res);
  res.json({ configured: adminConfigured(), loggedIn: isAdmin(req), storage: storage.ready });
});

app.post('/admin/api/login', sameOrigin, loginLimiter, express.json({ limit: '10kb' }), (req, res) => {
  noStore(res);
  if (!adminConfigured()) return res.status(503).json({ error: 'אזור הניהול טרם הוגדר' });
  if (!passwordMatches(req.body && req.body.password)) return res.status(401).json({ error: 'סיסמה שגויה' });
  setSessionCookie(req, res);
  return res.json({ ok: true });
});

app.post('/admin/api/logout', sameOrigin, (req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/admin/api/overview', requireAdmin, async (req, res) => {
  const link = await linkSharingStatus();
  const tpl = await storage.currentTemplate();
  res.json({
    clientUrl: `${baseUrl(req)}/`,
    adminUrl: `${baseUrl(req)}/admin`,
    storage: { ready: storage.ready, error: storage.ready ? null : storage.error },
    linkSharing: link,
    currentTemplate: { id: tpl.id, createdAt: tpl.createdAt, name: tpl.builtIn ? tpl.config.name : '' },
  });
});

app.get('/admin/api/docs', requireAdmin, async (req, res) => {
  res.json({ docs: await storage.listDocuments() });
});

app.get('/admin/api/docs/:id', requireAdmin, async (req, res) => {
  const m = await storage.getDocumentMeta(req.params.id);
  if (!m) return res.status(404).json({ error: 'המסמך לא נמצא' });
  await storage.markViewed(req.params.id).catch(() => {});
  return res.json({ doc: { id: m.id, ref: m.ref, createdAt: m.createdAt, docName: m.docName || 'ייפוי כוח', values: m.values, templateVersion: m.templateVersion, sha256: m.sha256, client: m.client } });
});

app.get('/admin/api/docs/:id/pdf', requireAdmin, async (req, res) => {
  const m = await storage.getDocumentMeta(req.params.id);
  const file = storage.documentPdfPath(req.params.id);
  if (!m || !file) return res.status(404).json({ error: 'המסמך לא נמצא' });
  const fname = `${safeFilePart(m.filePrefix || 'ייפוי-כוח')}-${safeFilePart(m.values && m.values.fullName) || 'חתום'}-${m.ref}.pdf`;
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="poa-${m.ref}.pdf"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  return res.sendFile(file);
});

app.delete('/admin/api/docs/:id', requireAdmin, sameOrigin, async (req, res) => {
  const m = await storage.getDocumentMeta(req.params.id);
  if (!m) return res.status(404).json({ error: 'המסמך לא נמצא' });
  await storage.deleteDocument(req.params.id);
  return res.json({ ok: true });
});

app.get('/admin/api/settings', requireAdmin, async (req, res) => {
  res.json(await getSettings());
});

app.put('/admin/api/settings', requireAdmin, sameOrigin, express.json({ limit: '10kb' }), async (req, res) => {
  if (!storage.ready) return res.status(503).json({ error: 'האחסון הפרטי טרם הוגדר' });
  const raw = (req.body && req.body.whatsappNumber) || '';
  const n = normalizeWhatsapp(raw);
  if (raw && !n) return res.status(422).json({ error: 'מספר הוואטסאפ אינו תקין' });
  const s = await storage.getSettings();
  s.whatsappNumber = n;
  await storage.saveSettings(s);
  return res.json({ ok: true, whatsappNumber: n });
});

// ---- templates
app.get('/admin/api/templates', requireAdmin, async (req, res) => {
  const tpl = await storage.currentTemplate();
  res.json({ current: tpl.id, config: tpl.config, versions: await storage.listTemplates() });
});

app.get('/admin/api/templates/:id', requireAdmin, async (req, res) => {
  const tpl = await storage.getTemplate(req.params.id);
  if (!tpl) return res.status(404).json({ error: 'לא נמצא' });
  res.json({ id: tpl.id, config: tpl.config, pages: await inspectTemplate(await loadPdfBytes(tpl)) });
});

app.get('/admin/api/templates/:id/pdf', requireAdmin, async (req, res) => {
  const tpl = await storage.getTemplate(req.params.id);
  if (!tpl) return res.status(404).end();
  res.set('Content-Type', 'application/pdf');
  return res.sendFile(tpl.pdfPath);
});

app.post('/admin/api/drafts', requireAdmin, sameOrigin, express.raw({ type: 'application/pdf', limit: '15mb' }), async (req, res) => {
  if (!storage.ready) return res.status(503).json({ error: 'האחסון הפרטי טרם הוגדר' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.slice(0, 5).toString() !== '%PDF-') {
    return res.status(422).json({ error: 'הקובץ אינו PDF תקין' });
  }
  let pages;
  try { pages = await inspectTemplate(buf); } catch { return res.status(422).json({ error: 'לא ניתן לקרוא את קובץ ה־PDF (ייתכן שהוא מוגן בסיסמה)' }); }
  if (pages.length > 30) return res.status(422).json({ error: 'הקובץ ארוך מדי (עד 30 עמודים)' });
  const id = await storage.saveDraftPdf(buf);
  return res.json({ draftId: id, pages });
});

app.get('/admin/api/drafts/:id/pdf', requireAdmin, async (req, res) => {
  const p = storage.draftPath(req.params.id);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.set('Content-Type', 'application/pdf');
  return res.sendFile(p);
});

async function sourcePdf(body) {
  if (body.draftId) {
    const p = storage.draftPath(body.draftId);
    if (!p || !fs.existsSync(p)) throw new Error('הקובץ שהועלה לא נמצא, העלו שוב');
    return fsp.readFile(p);
  }
  const tpl = await storage.getTemplate(body.baseVersion || (await storage.currentTemplateId()));
  if (!tpl) throw new Error('תבנית הבסיס לא נמצאה');
  return loadPdfBytes(tpl);
}

// Test render with sample values so the office can check field placement.
app.post('/admin/api/templates/test', requireAdmin, sameOrigin, jsonBody, async (req, res) => {
  try {
    const bytes = await sourcePdf(req.body || {});
    const config = sanitizeConfig(req.body.config, await inspectTemplate(bytes));
    const sample = {};
    for (const f of config.fields) {
      if (AUTO_TYPES.has(f.type)) continue;
      sample[f.key] = f.type === 'id' ? '123456782' : (f.label || f.key).replace(/\(.*\)/, '').trim() + ' לדוגמה';
    }
    const sig = decodeSignature(req.body.signature);
    const pdf = await buildPdf(bytes, config, sample, { signaturePng: sig, docRef: 'TEST0000', preview: true });
    res.set('Content-Type', 'application/pdf');
    return res.send(pdf);
  } catch (e) {
    return res.status(422).json({ error: e.message });
  }
});

app.post('/admin/api/templates', requireAdmin, sameOrigin, jsonBody, async (req, res) => {
  if (!storage.ready) return res.status(503).json({ error: 'האחסון הפרטי טרם הוגדר' });
  try {
    const bytes = await sourcePdf(req.body || {});
    const config = sanitizeConfig(req.body.config, await inspectTemplate(bytes));
    if (!config.fields.some((f) => !AUTO_TYPES.has(f.type))) throw new Error('יש להגדיר לפחות שדה אחד למילוי');
    const id = await storage.createTemplateVersion(bytes, config, String(req.body.note || '').slice(0, 200));
    await storage.setCurrentTemplate(id);
    return res.json({ ok: true, id });
  } catch (e) {
    return res.status(422).json({ error: e.message });
  }
});

app.post('/admin/api/templates/:id/activate', requireAdmin, sameOrigin, async (req, res) => {
  if (!storage.ready) return res.status(503).json({ error: 'האחסון הפרטי טרם הוגדר' });
  const tpl = await storage.getTemplate(req.params.id);
  if (!tpl) return res.status(404).json({ error: 'לא נמצא' });
  await storage.setCurrentTemplate(tpl.id);
  return res.json({ ok: true });
});

app.use((req, res) => res.status(404).send('Not found'));

// ---------------------------------------------------------------- start
async function start() {
  await storage.init();
  if (!sessionSecret) sessionSecret = storage.ready ? await storage.getOrCreateSecret() : crypto.randomBytes(32).toString('hex');
  app.listen(cfg.port, () => {
    console.log(`POA app listening on :${cfg.port}`);
    console.log(`  storage: ${storage.ready ? storage.dir : `NOT READY (${storage.error})`}`);
    console.log(`  admin:   ${adminConfigured() ? 'configured' : 'NOT CONFIGURED (set ADMIN_PASSWORD, min 8 chars)'}`);
  });
}

if (require.main === module) start();
module.exports = { app, start, validIsraeliId, normalizeWhatsapp };
