// Minimal, dependency-free signature pad (finger, stylus or mouse via Pointer Events).
export class SignaturePad {
  constructor(canvas, { color = '#0b1550', onChange = () => {} } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.color = color;
    this.onChange = onChange;
    this.strokes = [];
    this.current = null;
    this.resize = this.resize.bind(this);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') this.up(e); });
    // stop iOS from scrolling / zooming while signing
    canvas.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
    window.addEventListener('resize', this.resize);
    this.resize();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.redraw();
  }

  pos(e) {
    const r = this.canvas.getBoundingClientRect();
    // store normalised coordinates so the drawing survives rotation / resize
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, p: e.pressure || 0.5 };
  }

  down(e) {
    if (e.button !== undefined && e.button > 0) return;
    e.preventDefault();
    this.canvas.setPointerCapture && this.canvas.setPointerCapture(e.pointerId);
    this.current = [this.pos(e)];
    this.strokes.push(this.current);
    this.redraw();
  }

  move(e) {
    if (!this.current) return;
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs) this.current.push(this.pos(ev));
    this.redraw();
  }

  up() {
    if (!this.current) return;
    this.current = null;
    this.onChange(!this.isEmpty());
  }

  clear() {
    this.strokes = [];
    this.current = null;
    this.redraw();
    this.onChange(false);
  }

  isEmpty() {
    // ignore accidental taps: require some real ink
    let len = 0;
    for (const s of this.strokes) {
      for (let i = 1; i < s.length; i++) len += Math.hypot((s[i].x - s[i - 1].x) * this.w, (s[i].y - s[i - 1].y) * this.h);
    }
    return len < 25;
  }

  drawTo(ctx, w, h, lineWidth) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = this.color;
    ctx.fillStyle = this.color;
    ctx.lineWidth = lineWidth;
    for (const s of this.strokes) {
      if (s.length === 1) {
        ctx.beginPath(); ctx.arc(s[0].x * w, s[0].y * h, lineWidth / 2, 0, Math.PI * 2); ctx.fill();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(s[0].x * w, s[0].y * h);
      for (let i = 1; i < s.length - 1; i++) {
        const mx = ((s[i].x + s[i + 1].x) / 2) * w;
        const my = ((s[i].y + s[i + 1].y) / 2) * h;
        ctx.quadraticCurveTo(s[i].x * w, s[i].y * h, mx, my);
      }
      const last = s[s.length - 1];
      ctx.lineTo(last.x * w, last.y * h);
      ctx.stroke();
    }
  }

  redraw() {
    this.ctx.clearRect(0, 0, this.w || 0, this.h || 0);
    this.drawTo(this.ctx, this.w, this.h, 2.6);
  }

  // Transparent PNG cropped to the ink, rendered at high resolution.
  toTrimmedPng() {
    const scale = 3;
    const W = Math.round(this.w * scale); const H = Math.round(this.h * scale);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    this.drawTo(ctx, W, H, 2.6 * scale);
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const s of this.strokes) for (const p of s) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    const pad = 4 * scale;
    const x = Math.max(0, Math.floor(minX * W - pad)); const y = Math.max(0, Math.floor(minY * H - pad));
    const w = Math.min(W - x, Math.ceil((maxX - minX) * W + pad * 2));
    const h = Math.min(H - y, Math.ceil((maxY - minY) * H + pad * 2));
    const out = document.createElement('canvas');
    out.width = Math.max(1, w); out.height = Math.max(1, h);
    out.getContext('2d').drawImage(c, x, y, w, h, 0, 0, w, h);
    return out.toDataURL('image/png');
  }
}
