import { loadPdf, renderPage, renderAll } from './pdfview.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' }) : '');

const TYPE_LABELS = {
  text: 'טקסט', id: 'תעודת זהות', phone: 'טלפון', email: 'דוא״ל', number: 'מספר',
  date_day: 'תאריך – יום (אוטומטי)', date_month: 'תאריך – שם החודש (אוטומטי)', date_month_num: 'תאריך – מספר החודש (אוטומטי)',
  date_year: 'תאריך – שנה (אוטומטי)', date_full: 'תאריך מלא (אוטומטי)',
};
const isAuto = (t) => String(t).startsWith('date_');

function flash(text, cls = 'ok', ms = 4000) {
  const m = $('#msg');
  m.className = `notice ${cls}`;
  m.textContent = text;
  clearTimeout(flash.t);
  if (ms) flash.t = setTimeout(() => m.classList.add('hidden'), ms);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...opts });
  if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
  return res;
}
async function apiJson(url, opts) {
  const res = await api(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'שגיאה');
  return data;
}
const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function show(id) {
  for (const v of ['v-notconf', 'v-login', 'v-app']) $(`#${v}`).classList.toggle('hidden', v !== id);
}

function docIdFromPath() {
  const m = /^\/admin\/doc\/([A-Za-z0-9_-]{16,64})\/?$/.exec(location.pathname);
  return m ? m[1] : null;
}

function showLogin() {
  show('v-login');
  $('#login-next-note').textContent = docIdFromPath() ? 'התחברו כדי לצפות במסמך החתום שנשלח אליכם.' : '';
  setTimeout(() => $('#pw').focus(), 50);
}

// ---------------------------------------------------------------- tabs
function openTab(name) {
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  for (const t of ['docs', 'doc', 'template', 'settings']) $(`#t-${t}`).classList.toggle('hidden', t !== name);
  if (name === 'docs') loadDocs();
  if (name === 'template') loadEditor();
  if (name === 'settings') loadSettings();
}

// ---------------------------------------------------------------- docs
let allDocs = [];
async function loadDocs() {
  const box = $('#docs-table');
  box.innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  try {
    allDocs = (await apiJson('/admin/api/docs')).docs;
    drawDocs();
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}

function drawDocs() {
  const q = $('#doc-search').value.trim();
  const list = allDocs.filter((d) => !q || [d.name, d.matter, d.ref].some((x) => String(x || '').includes(q)));
  const box = $('#docs-table');
  if (!list.length) { box.innerHTML = `<div class="empty">${allDocs.length ? 'לא נמצאו מסמכים תואמים' : 'עדיין לא נחתמו מסמכים'}</div>`; return; }
  box.innerHTML = `<table class="docs"><thead><tr><th>תאריך חתימה</th><th>מסמך</th><th>שם</th><th>עניין</th><th>אסמכתא</th><th></th></tr></thead><tbody>${
    list.map((d) => `<tr class="${d.viewedAt ? '' : 'unread'}"><td>${esc(fmtDate(d.createdAt))}</td><td>${esc(d.docName)}</td><td>${esc(d.name)}</td><td>${esc(d.matter)}</td><td dir="ltr" style="text-align:right">${esc(d.ref)}</td>
      <td class="actions"><a class="btn btn-ghost btn-sm" href="/admin/doc/${esc(d.id)}" data-doc="${esc(d.id)}">צפייה</a>
      <a class="btn btn-secondary btn-sm" href="/admin/api/docs/${esc(d.id)}/pdf?download=1">הורדה</a></td></tr>`).join('')
  }</tbody></table>`;
  box.querySelectorAll('[data-doc]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); history.pushState({}, '', `/admin/doc/${a.dataset.doc}`); openDoc(a.dataset.doc);
  }));
}

async function openDoc(id) {
  openTab('doc');
  const meta = $('#doc-meta');
  const pages = $('#doc-pages');
  meta.innerHTML = '';
  pages.innerHTML = '<div class="loading"><span class="spinner"></span> טוען מסמך…</div>';
  try {
    const { doc } = await apiJson(`/admin/api/docs/${id}`);
    $('#doc-title').textContent = `${doc.docName} – חתום`;
    const rows = [['נחתם', fmtDate(doc.createdAt)], ['אסמכתא', doc.ref]];
    for (const [k, v] of Object.entries(doc.values || {})) rows.push([labelFor(k), v]);
    meta.innerHTML = rows.map(([a, b]) => `<li><span>${esc(a)}</span><span dir="auto">${esc(b)}</span></li>`).join('');
    $('#doc-download').href = `/admin/api/docs/${id}/pdf?download=1`;
    $('#doc-open').href = `/admin/api/docs/${id}/pdf`;
    $('#doc-delete').onclick = async () => {
      if (!confirm('למחוק את המסמך לצמיתות? לא ניתן לשחזר.')) return;
      await apiJson(`/admin/api/docs/${id}`, { method: 'DELETE' });
      history.pushState({}, '', '/admin');
      flash('המסמך נמחק');
      openTab('docs');
    };
    const res = await api(`/admin/api/docs/${id}/pdf`);
    await renderAll(new Uint8Array(await res.arrayBuffer()), pages);
  } catch (e) {
    pages.innerHTML = '';
    meta.innerHTML = `<div class="notice err">${esc(e.message === 'unauthorized' ? 'נדרשת כניסה' : e.message)}</div>`;
  }
}

const KNOWN_LABELS = { fullName: 'שם מלא', idNumber: 'ת״ז', before: 'בפני', matter: 'בעניין', phone: 'טלפון' };
function labelFor(k) {
  const f = editor.config && editor.config.fields.find((x) => x.key === k);
  return (f && f.label.replace(/\s*\(.*\)\s*/, '')) || KNOWN_LABELS[k] || k;
}

// ---------------------------------------------------------------- settings
async function loadSettings() {
  try {
    const [ov, st] = await Promise.all([apiJson('/admin/api/overview'), apiJson('/admin/api/settings')]);
    $('#client-url').value = ov.clientUrl;
    $('#admin-url').value = ov.adminUrl;
    $('#wa-number').value = st.whatsappNumber ? `+${st.whatsappNumber}` : '';
    const reasons = { storage: 'אחסון פרטי לא זמין', admin: 'כניסת מנהל לא הוגדרה', whatsapp: 'מספר וואטסאפ לא הוגדר' };
    $('#sys-status').innerHTML = [
      ['אחסון פרטי', ov.storage.ready ? '✓ פעיל' : `✗ ${ov.storage.error || 'לא פעיל'}`],
      ['כניסת מנהל', '✓ פעילה'],
      ['שליחת קישור בוואטסאפ', ov.linkSharing.enabled ? '✓ זמינה ללקוחות' : `מוסתרת – ${ov.linkSharing.reasons.map((r) => reasons[r]).join(', ')}`],
      ['תבנית פעילה', ov.currentTemplate.name || (ov.currentTemplate.createdAt ? `גרסה מ־${fmtDate(ov.currentTemplate.createdAt)}` : ov.currentTemplate.id)],
    ].map(([a, b]) => `<li><span>${esc(a)}</span><span>${esc(b)}</span></li>`).join('');
  } catch (e) { if (e.message !== 'unauthorized') flash(e.message, 'err'); }
}

// ---------------------------------------------------------------- template editor
const editor = { config: null, source: null, pdf: null, page: 0, zoom: 1, selected: null, pages: [], versions: [], current: null, dirty: false };

async function loadEditor(force) {
  if (editor.config && !force) { drawStage(); return; }
  try {
    const t = await apiJson('/admin/api/templates');
    editor.versions = t.versions;
    editor.current = t.current;
    fillVersions();
    await loadSource({ baseVersion: t.current });
  } catch (e) { if (e.message !== 'unauthorized') flash(e.message, 'err'); }
}

function versionLabel(v) { return v.builtIn ? v.note : `גרסה מ־${fmtDate(v.createdAt)}`; }

function fillVersions() {
  const sel = $('#tpl-versions');
  sel.innerHTML = editor.versions.map((v) => `<option value="${esc(v.id)}">${esc(versionLabel(v))}${v.id === editor.current ? ' (פעילה)' : ''}</option>`).join('');
  sel.value = editor.current;
  const cur = editor.versions.find((v) => v.id === editor.current);
  $('#tpl-current').textContent = `תבנית פעילה: ${cur ? versionLabel(cur) : ''}`;
}

async function loadSource(source, keepConfig) {
  editor.source = source;
  let url;
  if (source.draftId) {
    url = `/admin/api/drafts/${source.draftId}/pdf`;
  } else {
    const t = await apiJson(`/admin/api/templates/${source.baseVersion}`);
    if (!keepConfig) editor.config = normaliseConfig(JSON.parse(JSON.stringify(t.config)));
    url = `/admin/api/templates/${source.baseVersion}/pdf`;
  }
  const res = await api(url);
  editor.pdf = await loadPdf(new Uint8Array(await res.arrayBuffer()));
  editor.page = 0;
  editor.selected = null;
  editor.dirty = !!source.draftId;
  $('#tpl-draft-note').classList.toggle('hidden', !source.draftId);
  $('#tpl-draft-note').textContent = source.draftId
    ? 'הקובץ החדש הועלה אך טרם הופעל. מקמו את השדות והחתימה במקומם ולחצו „שמירה והפעלה”. עד אז הלקוחות ממשיכים לקבל את התבנית הקודמת.'
    : '';
  // keep boxes inside the new page bounds
  if (editor.config) {
    for (const f of editor.config.fields) f.page = Math.min(f.page || 0, editor.pdf.numPages - 1);
    for (const sg of editor.config.signatures) sg.page = Math.min(sg.page || 0, editor.pdf.numPages - 1);
  }
  fitZoom();
  await drawStage();
  drawFieldList();
  drawProps();
  drawTexts();
}

const TEXT_LABELS = {
  docName: 'שם המסמך', heading: 'כותרת העמוד', previewLead: 'הנחיה בשלב הבדיקה', consent: 'נוסח תיבת האישור',
  submitLabel: 'כפתור הסיום', doneTitle: 'כותרת מסך הסיום', waMessage: 'הודעת הוואטסאפ למשרד', filePrefix: 'תחילת שם הקובץ',
};
function normaliseConfig(c) {
  if (!Array.isArray(c.signatures)) c.signatures = c.signature ? [c.signature] : [];
  delete c.signature;
  c.texts = c.texts || {};
  return c;
}
function drawTexts() {
  const box = $('#tpl-texts');
  box.innerHTML = Object.entries(TEXT_LABELS).map(([k, l]) => input(l, k, editor.config.texts[k] || '', 'text', 'data-text="1"')).join('');
  box.querySelectorAll('input').forEach((el) => el.addEventListener('input', () => { editor.config.texts[el.dataset.prop] = el.value; editor.dirty = true; }));
}

const isSig = (ref) => typeof ref === 'string' && ref.startsWith('sig:');
const sigIndex = (ref) => Number(String(ref).slice(4));

function fitZoom() {
  const avail = Math.max(320, ($('.stage-scroll').clientWidth || 800) - 30);
  editor.zoom = Math.min(1.6, avail / 595);
}

let renderToken = 0;
async function drawStage() {
  if (!editor.pdf) return;
  const token = ++renderToken;
  const stage = $('#stage');
  const { canvas, base } = await renderPage(editor.pdf, editor.page + 1, 595 * editor.zoom * 1.5);
  if (token !== renderToken) return;
  editor.base = base;
  editor.zoom = editor.zoom || 1;
  stage.style.width = `${base.width * editor.zoom}px`;
  stage.style.height = `${base.height * editor.zoom}px`;
  stage.innerHTML = '';
  stage.appendChild(canvas);
  $('#pg-label').textContent = `עמוד ${editor.page + 1} מתוך ${editor.pdf.numPages}`;
  $('#pg-prev').disabled = editor.page === 0;
  $('#pg-next').disabled = editor.page >= editor.pdf.numPages - 1;
  drawBoxes();
}

function sampleFor(f) {
  const d = new Date();
  switch (f.type) {
    case 'date_day': return String(d.getDate());
    case 'date_month': return d.toLocaleString('he-IL', { month: 'long' });
    case 'date_month_num': return String(d.getMonth() + 1);
    case 'date_year': return String(d.getFullYear());
    case 'date_full': return d.toLocaleDateString('he-IL');
    case 'id': return `${f.prefix || ''}123456782`;
    default: return `${f.prefix || ''}${f.label.replace(/\s*\(.*\)\s*/, '')}`;
  }
}

function drawBoxes() {
  const stage = $('#stage');
  stage.querySelectorAll('.box').forEach((b) => b.remove());
  const z = editor.zoom;
  const items = editor.config.fields.map((f, i) => ({ ref: i, obj: f }));
  editor.config.signatures.forEach((sg, i) => items.push({ ref: `sig:${i}`, obj: sg }));
  for (const { ref, obj } of items) {
    if ((obj.page || 0) !== editor.page) continue;
    const el = document.createElement('div');
    el.className = `box${isSig(ref) ? ' sig' : isAuto(obj.type) ? ' auto' : ''}${editor.selected === ref ? ' selected' : ''}`;
    Object.assign(el.style, { left: `${obj.x * z}px`, top: `${obj.y * z}px`, width: `${obj.w * z}px`, height: `${obj.h * z}px` });
    const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = isSig(ref) ? `חתימה ${editor.config.signatures.length > 1 ? sigIndex(ref) + 1 : ''}`.trim() : obj.label;
    el.appendChild(tag);
    if (!isSig(ref)) {
      const s = document.createElement('div'); s.className = 'sample';
      s.textContent = sampleFor(obj);
      s.style.fontSize = `${(obj.fontSize || 12) * z}px`;
      s.style.justifyContent = obj.align === 'left' ? 'flex-end' : obj.align === 'center' ? 'center' : 'flex-start';
      el.appendChild(s);
    }
    const hl = document.createElement('div'); hl.className = 'handle'; hl.dataset.mode = 'l';
    const hr = document.createElement('div'); hr.className = 'handle r'; hr.dataset.mode = 'r';
    el.append(hl, hr);
    el.addEventListener('pointerdown', (e) => startDrag(e, ref, e.target.dataset.mode || 'move'));
    stage.appendChild(el);
  }
}

function getObj(ref) { return isSig(ref) ? editor.config.signatures[sigIndex(ref)] : editor.config.fields[ref]; }

function startDrag(e, ref, mode) {
  e.preventDefault();
  e.stopPropagation();
  select(ref);
  const obj = getObj(ref);
  const start = { x: e.clientX, y: e.clientY, ox: obj.x, oy: obj.y, ow: obj.w, oh: obj.h };
  const W = editor.base.width; const H = editor.base.height; const z = editor.zoom;
  const move = (ev) => {
    const dx = (ev.clientX - start.x) / z; const dy = (ev.clientY - start.y) / z;
    if (mode === 'move') {
      obj.x = clamp(start.ox + dx, 0, W - obj.w); obj.y = clamp(start.oy + dy, 0, H - obj.h);
    } else if (mode === 'r') {
      obj.w = clamp(start.ow + dx, 8, W - obj.x); obj.h = clamp(start.oh + dy, 6, H - obj.y);
    } else {
      const nx = clamp(start.ox + dx, 0, start.ox + start.ow - 8);
      obj.w = start.ow + (start.ox - nx); obj.x = nx; obj.h = clamp(start.oh + dy, 6, H - obj.y);
    }
    round(obj);
    editor.dirty = true;
    drawBoxes();
    syncPropInputs();
  };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
const clamp = (v, a, b) => Math.min(Math.max(v, a), Math.max(a, b));
function round(o) { for (const k of ['x', 'y', 'w', 'h']) o[k] = Math.round(o[k] * 10) / 10; }

function select(ref) {
  editor.selected = ref;
  const obj = ref == null ? null : getObj(ref);
  if (obj && (obj.page || 0) !== editor.page) { editor.page = obj.page || 0; drawStage(); } else drawBoxes();
  drawFieldList();
  drawProps();
}

function drawFieldList() {
  const ul = $('#field-list');
  const items = editor.config.fields.map((f, i) => ({ ref: i, label: f.label, kind: TYPE_LABELS[f.type] || f.type, page: f.page }));
  editor.config.signatures.forEach((sg, i) => items.push({ ref: `sig:${i}`, label: `חתימה ${editor.config.signatures.length > 1 ? i + 1 : ''}`.trim(), kind: 'חתימת הלקוח', page: sg.page }));
  ul.innerHTML = items.map((it) => `<li data-ref="${it.ref}" class="${editor.selected === it.ref ? 'selected' : ''}"><span>${esc(it.label)}</span><span class="kind">${esc(it.kind)} · ע׳ ${(it.page || 0) + 1}</span></li>`).join('');
  ul.querySelectorAll('li').forEach((li) => li.addEventListener('click', () => select(isSig(li.dataset.ref) ? li.dataset.ref : Number(li.dataset.ref))));
}

function input(label, prop, value, type = 'text', extra = '') {
  return `<div class="field"><label>${esc(label)}</label><input data-prop="${prop}" type="${type}" value="${esc(value ?? '')}" ${extra}></div>`;
}

function drawProps() {
  const box = $('#props');
  const ref = editor.selected;
  if (ref == null) { box.innerHTML = '<p class="small muted">בחרו שדה מהרשימה או מהמסמך כדי לערוך אותו.</p>'; return; }
  const o = getObj(ref);
  const pages = editor.pdf.numPages;
  const geo = `<div class="grid4">${['x', 'y', 'w', 'h'].map((k) => `<div class="field"><label>${{ x: 'X', y: 'Y', w: 'רוחב', h: 'גובה' }[k]}</label><input data-prop="${k}" type="number" step="0.5" value="${o[k]}"></div>`).join('')}</div>`;
  const pageSel = `<div class="field"><label>עמוד</label><select data-prop="page">${Array.from({ length: pages }, (_, i) => `<option value="${i}" ${i === (o.page || 0) ? 'selected' : ''}>${i + 1}</option>`).join('')}</select></div>`;
  if (isSig(ref)) {
    box.innerHTML = `<h3>חתימת הלקוח</h3>${pageSel}${geo}<p class="small muted">הלקוח חותם פעם אחת, והחתימה מוצבת בכל מקומות החתימה. היא מותאמת לגודל התיבה תוך שמירה על הפרופורציות.</p>
      <button class="btn btn-ghost btn-sm danger" id="del-field" type="button">מחיקת מקום החתימה</button>`;
    $('#del-field').onclick = () => {
      if (!confirm('למחוק את מקום החתימה הזה?')) return;
      editor.config.signatures.splice(sigIndex(ref), 1); editor.selected = null; editor.dirty = true;
      drawBoxes(); drawFieldList(); drawProps();
    };
  } else {
    const others = editor.config.fields.filter((f) => f !== o && f.key === o.key).length;
    const typeSel = `<div class="field"><label>סוג</label><select data-prop="type">${Object.entries(TYPE_LABELS).map(([k, v]) => `<option value="${k}" ${k === o.type ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>`;
    const alignSel = `<div class="field"><label>יישור</label><select data-prop="align">${[['right', 'ימין'], ['center', 'מרכז'], ['left', 'שמאל']].map(([k, v]) => `<option value="${k}" ${k === (o.align || 'right') ? 'selected' : ''}>${v}</option>`).join('')}</select></div>`;
    box.innerHTML = `<h3>${esc(o.label)}</h3>
      ${input('תווית בטופס', 'label', o.label)}
      ${typeSel}
      ${isAuto(o.type) ? '' : `<label class="check small"><input type="checkbox" data-prop="required" ${o.required ? 'checked' : ''}> שדה חובה</label>
      ${input('טקסט עזר בתוך השדה', 'placeholder', o.placeholder)}
      ${input('הסבר מתחת לשדה', 'help', o.help)}
      <div class="grid2">${input('אורך מרבי', 'maxLength', o.maxLength || 120, 'number', 'min="1" max="300"')}${input('מזהה (אנגלית)', 'key', o.key, 'text', 'dir="ltr"')}</div>`}
      ${input('קידומת במסמך (למשל ״ת.ז. ״)', 'prefix', o.prefix)}
      <div class="grid2">${input('גודל גופן', 'fontSize', o.fontSize || 12, 'number', 'step="0.5" min="6" max="36"')}${alignSel}</div>
      ${pageSel}${geo}
      ${others ? `<p class="small muted">השדה מופיע במסמך ב־${others + 1} מקומות. הלקוח ממלא אותו פעם אחת. שינוי תווית, סוג או חובה חל על כל המקומות.</p>` : ''}
      <div class="btn-row two"><button class="btn btn-ghost btn-sm" id="dup-field" type="button">הצבה במקום נוסף</button>
      <button class="btn btn-ghost btn-sm danger" id="del-field" type="button">מחיקת המיקום הזה</button></div>`;
    $('#dup-field').onclick = () => {
      const copy = { ...o, page: editor.page, y: Math.min(o.y + 24, editor.base.height - o.h) };
      editor.config.fields.push(copy); editor.dirty = true;
      select(editor.config.fields.length - 1);
    };
    $('#del-field').onclick = () => {
      if (!confirm(`למחוק את השדה „${o.label}”?`)) return;
      editor.config.fields.splice(ref, 1); editor.selected = null; editor.dirty = true;
      drawBoxes(); drawFieldList(); drawProps();
    };
  }
  box.querySelectorAll('[data-prop]').forEach((el) => {
    el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
      const p = el.dataset.prop;
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (['x', 'y', 'w', 'h', 'fontSize', 'maxLength', 'page'].includes(p)) v = Number(v);
      if (p === 'key') v = String(v).replace(/[^A-Za-z0-9_]/g, '');
      const oldKey = o.key;
      o[p] = v;
      // properties that describe the question (not the placement) are shared by every placement of the key
      if (!isSig(ref) && ['label', 'type', 'required', 'placeholder', 'help', 'maxLength', 'key'].includes(p)) {
        for (const f of editor.config.fields) if (f !== o && f.key === oldKey) f[p] = v;
      }
      editor.dirty = true;
      if (p === 'page') { editor.page = v; drawStage(); }
      else drawBoxes();
      if (p === 'type' || p === 'label' || p === 'page') { drawFieldList(); if (p === 'type') drawProps(); }
    });
  });
}

function syncPropInputs() {
  const o = editor.selected == null ? null : getObj(editor.selected);
  if (!o) return;
  document.querySelectorAll('#props [data-prop]').forEach((el) => {
    if (['x', 'y', 'w', 'h'].includes(el.dataset.prop)) el.value = o[el.dataset.prop];
  });
}

document.addEventListener('keydown', (e) => {
  if ($('#t-template').classList.contains('hidden') || editor.selected == null) return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  const step = e.shiftKey ? 5 : 0.5;
  const o = getObj(editor.selected);
  const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
  if (!d) return;
  e.preventDefault();
  o.x = clamp(o.x + d[0], 0, editor.base.width - o.w); o.y = clamp(o.y + d[1], 0, editor.base.height - o.h);
  round(o); editor.dirty = true; drawBoxes(); syncPropInputs();
});

function addSignature() {
  editor.config.signatures.push({ page: editor.page, x: 60, y: 120, w: 160, h: 38 });
  editor.dirty = true;
  select(`sig:${editor.config.signatures.length - 1}`);
}

function addField() {
  const n = editor.config.fields.length + 1;
  let key = `field${n}`;
  while (editor.config.fields.some((f) => f.key === key)) key += '_';
  editor.config.fields.push({ key, label: `שדה חדש ${n}`, type: 'text', required: false, placeholder: '', maxLength: 80, page: editor.page, x: 200, y: 120, w: 180, h: 16, fontSize: 12, align: 'right' });
  editor.dirty = true;
  select(editor.config.fields.length - 1);
}

function sampleSignaturePng() {
  const c = document.createElement('canvas'); c.width = 600; c.height = 200;
  const g = c.getContext('2d'); g.strokeStyle = '#0b1550'; g.lineWidth = 7; g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(20, 150);
  [[90, 30], [130, 170], [210, 50], [260, 160], [330, 70], [380, 140], [470, 60], [580, 120]].forEach(([x, y]) => g.lineTo(x, y));
  g.stroke();
  return c.toDataURL('image/png');
}

function sourceBody() { return editor.source.draftId ? { draftId: editor.source.draftId } : { baseVersion: editor.source.baseVersion }; }

async function testPdf() {
  const w = window.open('', '_blank');
  try {
    const res = await api('/admin/api/templates/test', jsonOpts('POST', { ...sourceBody(), config: editor.config, signature: sampleSignaturePng() }));
    if (!res.ok) throw new Error((await res.json()).error);
    const url = URL.createObjectURL(await res.blob());
    if (w) w.location = url; else location.href = url;
  } catch (e) { if (w) w.close(); flash(e.message, 'err'); }
}

async function saveTemplate() {
  if (!confirm('לשמור ולהפעיל את התבנית? מילויים חדשים ישתמשו בה מיד. מסמכים שכבר נחתמו לא ישתנו.')) return;
  try {
    const r = await apiJson('/admin/api/templates', jsonOpts('POST', { ...sourceBody(), config: editor.config }));
    flash('התבנית נשמרה והופעלה למילויים חדשים.');
    editor.config = null;
    await loadEditor(true);
    return r;
  } catch (e) { flash(e.message, 'err', 8000); }
}

async function uploadTemplate(file) {
  if (!file) return;
  if (file.type && file.type !== 'application/pdf') { flash('יש לבחור קובץ PDF', 'err'); return; }
  try {
    const res = await api('/admin/api/drafts', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: file });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    await loadSource({ draftId: data.draftId }, true);
    flash('הקובץ הועלה. מקמו את השדות ולחצו „שמירה והפעלה”.', 'info', 7000);
  } catch (e) { flash(e.message, 'err'); }
  $('#tpl-upload').value = '';
}

// ---------------------------------------------------------------- boot
async function route() {
  show('v-app');
  const id = docIdFromPath();
  if (id) openDoc(id); else openTab('docs');
}

async function boot() {
  const st = await fetch('/admin/api/status', { cache: 'no-store' }).then((r) => r.json());
  if (!st.configured) { show('v-notconf'); return; }
  if (!st.loggedIn) showLogin(); else route();

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-err');
    err.classList.add('hidden');
    const res = await fetch('/admin/api/login', jsonOpts('POST', { password: $('#pw').value }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { err.textContent = data.error || 'הכניסה נכשלה'; err.classList.remove('hidden'); return; }
    $('#pw').value = '';
    route();
  });
  $('#logout').addEventListener('click', async () => { await fetch('/admin/api/logout', { method: 'POST' }); location.href = '/admin'; });
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => {
    if (location.pathname !== '/admin') history.pushState({}, '', '/admin');
    openTab(b.dataset.tab);
  }));
  window.addEventListener('popstate', () => { if (!$('#v-app').classList.contains('hidden')) route(); });
  $('#doc-back').addEventListener('click', () => { history.pushState({}, '', '/admin'); openTab('docs'); });
  $('#doc-search').addEventListener('input', drawDocs);
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await apiJson('/admin/api/settings', jsonOpts('PUT', { whatsappNumber: $('#wa-number').value }));
      flash(r.whatsappNumber ? `מספר הוואטסאפ נשמר: +${r.whatsappNumber}` : 'מספר הוואטסאפ נמחק – שליחת קישור מוסתרת');
      loadSettings();
    } catch (er) { flash(er.message, 'err'); }
  });
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const el = document.getElementById(b.dataset.copy);
    try { await navigator.clipboard.writeText(el.value); } catch { el.select(); document.execCommand('copy'); }
    flash('הועתק');
  }));
  $('#pg-prev').addEventListener('click', () => { editor.page -= 1; drawStage(); });
  $('#pg-next').addEventListener('click', () => { editor.page += 1; drawStage(); });
  $('#zoom-in').addEventListener('click', () => { editor.zoom = Math.min(3, editor.zoom * 1.2); drawStage(); });
  $('#zoom-out').addEventListener('click', () => { editor.zoom = Math.max(0.4, editor.zoom / 1.2); drawStage(); });
  $('#add-field').addEventListener('click', addField);
  $('#add-sig').addEventListener('click', addSignature);
  $('#tpl-test').addEventListener('click', testPdf);
  $('#tpl-save').addEventListener('click', saveTemplate);
  $('#tpl-upload').addEventListener('change', (e) => uploadTemplate(e.target.files[0]));
  $('#tpl-versions').addEventListener('change', (e) => loadSource({ baseVersion: e.target.value }));
  $('#tpl-activate').addEventListener('click', async () => {
    const id = $('#tpl-versions').value;
    if (!confirm('להפעיל את הגרסה שנבחרה למילויים חדשים?')) return;
    try {
      await apiJson(`/admin/api/templates/${id}/activate`, { method: 'POST' });
      flash('הגרסה הופעלה');
      editor.config = null; await loadEditor(true);
    } catch (er) { flash(er.message, 'err'); }
  });
  window.addEventListener('beforeunload', (e) => { if (editor.dirty && !$('#t-template').classList.contains('hidden')) { e.preventDefault(); e.returnValue = ''; } });
}

boot();
