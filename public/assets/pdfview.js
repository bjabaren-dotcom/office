// Renders PDF bytes into <canvas> pages with pdf.js (works on mobile, unlike inline PDF frames).
import * as pdfjsLib from '/vendor/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';

export async function loadPdf(bytes) {
  return pdfjsLib.getDocument({ data: bytes, isEvalSupported: false, disableFontFace: false }).promise;
}

export async function renderPage(pdf, pageNo, cssWidth) {
  const page = await pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const scale = (cssWidth / base.width) * dpr;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.aspectRatio = `${base.width} / ${base.height}`;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return { canvas, page, base };
}

export async function renderAll(bytes, container) {
  container.innerHTML = '<div class="loading"><span class="spinner"></span> מכין תצוגה…</div>';
  const pdf = await loadPdf(bytes.slice ? bytes.slice(0) : bytes);
  const width = Math.max(280, container.clientWidth || 600);
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= pdf.numPages; i++) {
    const { canvas } = await renderPage(pdf, i, Math.min(width, 900) * 1.4);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `עמוד ${i} מתוך ${pdf.numPages}`);
    const wrap = document.createElement('div');
    wrap.appendChild(canvas);
    if (pdf.numPages > 1) {
      const lbl = document.createElement('div');
      lbl.className = 'page-label';
      lbl.textContent = `עמוד ${i} מתוך ${pdf.numPages}`;
      wrap.appendChild(lbl);
    }
    frag.appendChild(wrap);
  }
  container.innerHTML = '';
  container.appendChild(frag);
  return pdf.numPages;
}
