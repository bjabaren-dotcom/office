'use strict';
// Private file storage. Everything lives under DATA_DIR, which is never served
// statically; documents are only reachable through authenticated admin routes.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const TEMPLATE_ROOT = path.join(__dirname, '..', 'templates');
// Templates shipped with the app. 'default' is what clients get until the office saves its own version.
const BUILTIN = { default: 'ייפוי כוח והסכם שכר טרחה (מובנית)', 'poa-only': 'ייפוי כוח בלבד (עמוד אחד)' };
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

class Storage {
  constructor(dataDir) {
    this.dir = dataDir ? path.resolve(dataDir) : null;
    this.ready = false;
    this.error = null;
  }

  async init() {
    if (!this.dir) { this.error = 'DATA_DIR not configured'; return false; }
    try {
      for (const sub of ['docs', 'templates', 'drafts']) {
        await fsp.mkdir(path.join(this.dir, sub), { recursive: true, mode: 0o700 });
      }
      const probe = path.join(this.dir, `.probe-${process.pid}`);
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe);
      this.ready = true;
    } catch (e) {
      this.ready = false;
      this.error = e.message;
    }
    return this.ready;
  }

  p(...parts) { return path.join(this.dir, ...parts); }

  async writeAtomic(file, data) {
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  async readJson(file, fallback) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
  }

  // ---------- secret ----------
  async getOrCreateSecret() {
    const file = this.p('session-secret');
    try { return (await fsp.readFile(file, 'utf8')).trim(); } catch { /* create */ }
    const s = crypto.randomBytes(32).toString('hex');
    await this.writeAtomic(file, s);
    return s;
  }

  // ---------- settings ----------
  async getSettings() {
    if (!this.ready) return {};
    return this.readJson(this.p('settings.json'), {});
  }

  async saveSettings(settings) {
    await this.writeAtomic(this.p('settings.json'), JSON.stringify(settings, null, 2));
  }

  // ---------- templates (immutable versions) ----------
  static newId(bytes = 16) { return crypto.randomBytes(bytes).toString('base64url'); }
  static validId(id) { return typeof id === 'string' && ID_RE.test(id); }

  async builtinTemplate(id) {
    const dir = path.join(TEMPLATE_ROOT, id);
    return {
      id,
      config: JSON.parse(await fsp.readFile(path.join(dir, 'config.json'), 'utf8')),
      pdfPath: path.join(dir, 'template.pdf'),
      createdAt: null,
      builtIn: true,
    };
  }

  async defaultTemplate() { return this.builtinTemplate('default'); }

  async currentTemplateId() {
    if (!this.ready) return 'default';
    const cur = await this.readJson(this.p('templates', 'current.json'), null);
    return (cur && cur.id) || 'default';
  }

  async getTemplate(id) {
    if (!id) return this.defaultTemplate();
    if (Object.prototype.hasOwnProperty.call(BUILTIN, id)) return this.builtinTemplate(id);
    if (!this.ready || !Storage.validId(id)) return null;
    const meta = await this.readJson(this.p('templates', id, 'meta.json'), null);
    if (!meta) return null;
    return { id, config: meta.config, pdfPath: this.p('templates', id, 'template.pdf'), createdAt: meta.createdAt, note: meta.note };
  }

  async currentTemplate() {
    const id = await this.currentTemplateId();
    return (await this.getTemplate(id)) || this.defaultTemplate();
  }

  async createTemplateVersion(pdfBytes, config, note) {
    const id = Storage.newId(12);
    const dir = this.p('templates', id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.writeAtomic(path.join(dir, 'template.pdf'), pdfBytes);
    await this.writeAtomic(path.join(dir, 'meta.json'), JSON.stringify({ config, createdAt: new Date().toISOString(), note: note || '' }, null, 2));
    return id;
  }

  async setCurrentTemplate(id) {
    await this.writeAtomic(this.p('templates', 'current.json'), JSON.stringify({ id, at: new Date().toISOString() }));
  }

  async listTemplates() {
    const out = [];
    if (this.ready) {
      for (const name of await fsp.readdir(this.p('templates')).catch(() => [])) {
        if (!Storage.validId(name)) continue;
        const meta = await this.readJson(this.p('templates', name, 'meta.json'), null);
        if (meta) out.push({ id: name, createdAt: meta.createdAt, note: meta.note || '' });
      }
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    for (const [id, note] of Object.entries(BUILTIN)) out.push({ id, createdAt: null, note, builtIn: true });
    return out;
  }

  // ---------- drafts (uploaded PDFs not yet published) ----------
  async saveDraftPdf(bytes) {
    const id = Storage.newId(12);
    await this.writeAtomic(this.p('drafts', `${id}.pdf`), bytes);
    return id;
  }

  draftPath(id) { return Storage.validId(id) ? this.p('drafts', `${id}.pdf`) : null; }

  // ---------- signed documents ----------
  async saveDocument(id, pdfBytes, meta) {
    const dir = this.p('docs', id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.writeAtomic(path.join(dir, 'signed.pdf'), pdfBytes);
    await this.writeAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    // read back to confirm the write really landed before telling anyone it is saved
    const check = await fsp.readFile(path.join(dir, 'signed.pdf'));
    const ok = crypto.createHash('sha256').update(check).digest('hex') === meta.sha256;
    if (!ok) throw new Error('verification failed');
    return true;
  }

  async getDocumentMeta(id) {
    if (!this.ready || !Storage.validId(id)) return null;
    return this.readJson(this.p('docs', id, 'meta.json'), null);
  }

  documentPdfPath(id) { return Storage.validId(id) ? this.p('docs', id, 'signed.pdf') : null; }

  async listDocuments() {
    if (!this.ready) return [];
    const out = [];
    for (const name of await fsp.readdir(this.p('docs')).catch(() => [])) {
      if (!Storage.validId(name)) continue;
      const m = await this.readJson(this.p('docs', name, 'meta.json'), null);
      if (m) out.push({ id: name, createdAt: m.createdAt, ref: m.ref, docName: m.docName || 'ייפוי כוח', name: m.values && m.values.fullName, matter: m.values && m.values.matter, viewedAt: m.viewedAt || null });
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  async markViewed(id) {
    const m = await this.getDocumentMeta(id);
    if (m && !m.viewedAt) {
      m.viewedAt = new Date().toISOString();
      await this.writeAtomic(this.p('docs', id, 'meta.json'), JSON.stringify(m, null, 2));
    }
  }

  async deleteDocument(id) {
    if (!Storage.validId(id)) return false;
    await fsp.rm(this.p('docs', id), { recursive: true, force: true });
    return true;
  }
}

module.exports = { Storage };
