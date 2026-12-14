import { renderAll } from './pdfview.js';
import { SignaturePad } from './signature.js';

// Nothing is persisted on the device: every visit starts from an empty form.
const state = { form: null, values: {}, step: 'details', result: null, blobUrl: null, file: null };
const $ = (s) => document.querySelector(s);
const STEPS = ['details', 'preview', 'sign', 'done'];

// Returning with the browser's back/forward cache would show the previous
// person's details on a shared phone; force a clean reload instead.
window.addEventListener('pageshow', (e) => { if (e.persisted) window.location.reload(); });

function showError(msg) {
  const el = $('#global-error');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
  if (msg) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function go(step, { push = true } = {}) {
  if (state.step === 'done' && step !== 'done') return; // finished documents cannot be edited
  state.step = step;
  for (const s of STEPS) $(`#step-${s}`).classList.toggle('hidden', s !== step);
  const idx = STEPS.indexOf(step);
  document.querySelectorAll('#steps li').forEach((li, i) => {
    li.classList.toggle('active', i === idx);
    li.classList.toggle('done', i < idx);
    if (i === idx) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
  if (push) {
    if (step === 'done') history.replaceState({ step }, '');
    else history.pushState({ step }, '');
  }
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  if (step === 'sign') requestAnimationFrame(() => pad && pad.resize());
}

window.addEventListener('popstate', (e) => {
  const step = (e.state && e.state.step) || 'details';
  if (state.step === 'done') { history.pushState({ step: 'done' }, ''); return; }
  go(step, { push: false });
});

// ---------------------------------------------------------------- form
function validIsraeliId(v) {
  const s = String(v || '').replace(/\D/g, '');
  if (s.length < 5 || s.length > 9) return false;
  const p = s.padStart(9, '0');
  let sum = 0;
  for (let i = 0; i < 9; i++) { let n = Number(p[i]) * ((i % 2) + 1); if (n > 9) n -= 9; sum += n; }
  return sum % 10 === 0;
}

function buildForm(fields) {
  const box = $('#fields');
  box.innerHTML = '';
  for (const f of fields) {
    const id = `f-${f.key}`;
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = f.label;
    if (f.required) {
      const r = document.createElement('span'); r.className = 'req'; r.textContent = '*'; r.setAttribute('aria-hidden', 'true'); label.appendChild(r);
    } else {
      const o = document.createElement('span'); o.className = 'opt'; o.textContent = ' (לא חובה)'; label.appendChild(o);
    }
    const input = document.createElement('input');
    input.id = id; input.name = f.key; input.maxLength = f.maxLength || 120;
    input.placeholder = f.placeholder || '';
    input.autocomplete = f.autocomplete || 'off';
    input.required = !!f.required;
    input.setAttribute('aria-describedby', `${id}-err ${id}-help`);
    if (f.type === 'id') {
      input.inputMode = 'numeric'; input.pattern = '[0-9]*'; input.classList.add('ltr-input'); input.maxLength = 9;
    } else if (f.type === 'phone') {
      input.type = 'tel'; input.inputMode = 'tel'; input.classList.add('ltr-input');
    } else if (f.type === 'email') {
      input.type = 'email'; input.inputMode = 'email'; input.classList.add('ltr-input');
    } else if (f.type === 'number') {
      input.inputMode = 'numeric'; input.classList.add('ltr-input');
    } else {
      input.dir = 'auto';
    }
    input.addEventListener('input', () => setFieldError(f.key, ''));
    wrap.append(label, input);
    if (f.help) {
      const h = document.createElement('div'); h.className = 'help'; h.id = `${id}-help`; h.textContent = f.help; wrap.appendChild(h);
    }
    const err = document.createElement('div'); err.className = 'error'; err.id = `${id}-err`; err.setAttribute('aria-live', 'polite');
    wrap.appendChild(err);
    box.appendChild(wrap);
  }
}

function setFieldError(key, msg) {
  const input = document.getElementById(`f-${key}`);
  const err = document.getElementById(`f-${key}-err`);
  if (!input || !err) return;
  err.textContent = msg || '';
  input.setAttribute('aria-invalid', msg ? 'true' : 'false');
}

function collect() {
  const values = {};
  let firstBad = null;
  for (const f of state.form.fields) {
    const input = document.getElementById(`f-${f.key}`);
    const v = input.value.replace(/\s+/g, ' ').trim();
    let msg = '';
    if (f.required && !v) msg = 'נא למלא שדה זה';
    else if (v && f.type === 'id' && !validIsraeliId(v)) msg = 'מספר תעודת הזהות אינו תקין. בדקו את הספרות (כולל ספרת ביקורת).';
    else if (v && f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) msg = 'כתובת הדוא״ל אינה תקינה';
    setFieldError(f.key, msg);
    if (msg && !firstBad) firstBad = input;
    values[f.key] = v;
  }
  if (firstBad) { firstBad.focus(); firstBad.scrollIntoView({ behavior: 'smooth', block: 'center' }); return null; }
  return values;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    cache: 'no-store', credentials: 'same-origin',
  });
  return res;
}

async function handleServerErrors(res) {
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (res.status === 422 && data.errors) {
    go('details');
    for (const [k, m] of Object.entries(data.errors)) setFieldError(k, m);
    return true;
  }
  showError(data.error || 'אירעה שגיאה. בדקו את החיבור לאינטרנט ונסו שוב.');
  return false;
}

// ---------------------------------------------------------------- preview
async function toPreview(e) {
  e && e.preventDefault();
  showError('');
  const values = collect();
  if (!values) return;
  state.values = values;
  const btn = $('#to-preview');
  btn.disabled = true;
  go('preview');
  const box = $('#preview-pages');
  box.innerHTML = '<div class="loading"><span class="spinner"></span> מכין את המסמך…</div>';
  try {
    const res = await postJson('/api/preview', { templateVersion: state.form.templateVersion, values });
    if (!res.ok) { await handleServerErrors(res); return; }
    const bytes = new Uint8Array(await res.arrayBuffer());
    await renderAll(bytes, box);
  } catch (err) {
    console.error(err);
    box.innerHTML = '';
    showError('לא ניתן היה להציג את המסמך. בדקו את החיבור ונסו שוב.');
  } finally {
    btn.disabled = false;
  }
}

function fillSummary() {
  const ul = $('#summary');
  ul.innerHTML = '';
  for (const f of state.form.fields) {
    const v = state.values[f.key];
    if (!v) continue;
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = f.label.replace(/\s*\(.*\)\s*/, '');
    const b = document.createElement('span'); b.textContent = v; b.dir = 'auto';
    li.append(a, b);
    ul.appendChild(li);
  }
}

// ---------------------------------------------------------------- sign
let pad = null;
function updateSubmitState() {
  const signed = pad && !pad.isEmpty();
  $('#sig-box').classList.toggle('signed', pad && pad.strokes.length > 0);
  $('#sig-status').textContent = signed ? '✓ נחתם' : 'טרם נחתם';
  $('#submit').disabled = !(signed && $('#consent').checked);
}

async function submit() {
  const errBox = $('#sign-error');
  errBox.classList.add('hidden');
  if (!pad || pad.isEmpty()) { errBox.textContent = 'נא לחתום בתוך המסגרת.'; errBox.classList.remove('hidden'); return; }
  if (!$('#consent').checked) { errBox.textContent = 'נא לאשר שקראתם את המסמך.'; errBox.classList.remove('hidden'); return; }
  const btn = $('#submit');
  btn.disabled = true;
  const label = (state.form.texts && state.form.texts.submitLabel) || btn.textContent;
  btn.innerHTML = '<span class="spinner" style="border-top-color:#fff"></span> יוצר מסמך חתום…';
  try {
    const res = await postJson('/api/submit', {
      templateVersion: state.form.templateVersion, values: state.values, signature: pad.toTrimmedPng(),
    });
    if (!res.ok) { await handleServerErrors(res); return; }
    const data = await res.json();
    if (!data.ok || !data.pdfBase64) throw new Error('bad response');
    finish(data);
  } catch (err) {
    console.error(err);
    errBox.textContent = 'יצירת המסמך נכשלה. בדקו את החיבור לאינטרנט ונסו שוב.';
    errBox.classList.remove('hidden');
  } finally {
    btn.textContent = label;
    updateSubmitState();
  }
}

// ---------------------------------------------------------------- done
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function setActionStatus(html, cls = 'info') {
  $('#action-status').innerHTML = html ? `<div class="notice ${cls}">${html}</div>` : '';
}

function finish(data) {
  state.result = data;
  const bytes = b64ToBytes(data.pdfBase64);
  delete data.pdfBase64;
  const blob = new Blob([bytes], { type: 'application/pdf' });
  state.blobUrl = URL.createObjectURL(blob);
  try { state.file = new File([blob], data.filename, { type: 'application/pdf' }); } catch { state.file = null; }

  $('#done-ref').textContent = `מספר אסמכתא: ${data.ref}`;
  const saved = $('#saved-status');
  if (data.stored) {
    saved.innerHTML = '<div class="notice ok">✓ המסמך נשמר במערכת המשרד.</div>';
  } else {
    saved.innerHTML = '<div class="notice warn">המסמך נוצר במכשיר שלכם. כדי שיגיע למשרד, שמרו או שתפו את קובץ ה־PDF ושלחו אותו למשרד.</div>';
  }

  const dl = $('#btn-download');
  dl.href = state.blobUrl;
  dl.setAttribute('download', data.filename);

  const canShareFiles = !!(state.file && navigator.canShare && navigator.share && navigator.canShare({ files: [state.file] }));
  $('#btn-share').classList.toggle('hidden', !canShareFiles);
  $('#share-hint').classList.toggle('hidden', !canShareFiles);

  const wa = $('#btn-wa');
  if (data.whatsappUrl) {
    wa.href = data.whatsappUrl;
    wa.classList.remove('hidden');
    $('#wa-note').classList.remove('hidden');
  } else {
    wa.classList.add('hidden');
    $('#wa-note').classList.add('hidden');
  }
  // the details are no longer needed in memory
  state.values = {};
  document.querySelectorAll('#fields input').forEach((i) => { i.value = ''; });

  go('done');
  renderAll(bytes, $('#final-pages')).catch(() => { $('#final-pages').innerHTML = ''; });
}

function onDownload() {
  // We cannot observe the browser's download dialog, so do not claim it was saved.
  setTimeout(() => setActionStatus('ההורדה הופעלה. אם לא נפתח חלון שמירה, לחצו שוב או השתמשו ב„שיתוף הקובץ”.'), 300);
}

async function onShare() {
  if (!state.file) return;
  try {
    const name = `${(state.form.texts && state.form.texts.docName) || 'ייפוי כוח'} – חתום`;
    await navigator.share({ files: [state.file], title: name, text: name });
    setActionStatus('תפריט השיתוף הושלם. ודאו שההודעה נשלחה בוואטסאפ.', 'info');
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    setActionStatus('השיתוף אינו זמין במכשיר זה. השתמשו ב„שמירת PDF בטלפון”.', 'warn');
  }
}

function applyTexts(t, sigCount) {
  const set = (sel, v) => { if (v) $(sel).textContent = v; };
  set('#t-heading', t.heading);
  set('#t-preview-lead', t.previewLead);
  set('#t-consent', t.consent);
  set('#submit', t.submitLabel);
  set('#h-done', t.doneTitle);
  if (t.heading) document.title = `${t.heading} – סעאדה, ג׳בארין ושות׳`;
  if (sigCount > 1) $('#t-sig-count').textContent = ` החתימה תופיע בכל ${sigCount} המקומות המיועדים לחתימתכם במסמכים.`;
}

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    const res = await fetch('/api/form', { cache: 'no-store' });
    if (!res.ok) throw new Error('form');
    state.form = await res.json();
    applyTexts(state.form.texts || {}, state.form.signatureCount || 1);
    buildForm(state.form.fields);
    $('#boot').classList.add('hidden');
    history.replaceState({ step: 'details' }, '');
    go('details', { push: false });
  } catch (err) {
    console.error(err);
    $('#boot').classList.add('hidden');
    showError('לא ניתן לטעון את הטופס. בדקו את החיבור לאינטרנט ורעננו את העמוד.');
  }

  $('#details-form').addEventListener('submit', toPreview);
  $('#to-sign').addEventListener('click', () => { fillSummary(); go('sign'); });
  document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
  pad = new SignaturePad($('#sig-canvas'), { onChange: updateSubmitState });
  $('#sig-canvas').addEventListener('pointerdown', () => $('#sig-box').classList.add('signed'));
  $('#sig-clear').addEventListener('click', () => { pad.clear(); updateSubmitState(); });
  $('#consent').addEventListener('change', updateSubmitState);
  $('#submit').addEventListener('click', submit);
  $('#btn-download').addEventListener('click', onDownload);
  $('#btn-share').addEventListener('click', onShare);
  $('#new-form').addEventListener('click', () => {
    if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
    window.location.replace('/');
  });
}

boot();
