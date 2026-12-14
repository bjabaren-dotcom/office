// Admin checks: field editor, template replacement (new fills only), WhatsApp
// number, and the "not configured" fallback.
// Usage: BASE_URL=... ADMIN_PASSWORD=... [BARE_URL=...] node test/admin.js [outDir]
const { chromium, devices } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PDFDocument } = require('pdf-lib');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const BARE = process.env.BARE_URL; // server started without storage/admin
const PW = process.env.ADMIN_PASSWORD;
const OUT = process.argv[2] || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
let failures = 0;
const check = (c, m) => { console.log(`${c ? '  ✓' : '  ✗'} ${m}`); if (!c) failures += 1; };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function clientSign(browser, base, name) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true });
  const page = await ctx.newPage();
  await page.goto(`${base}/`);
  await page.waitForSelector('#f-fullName');
  await page.fill('#f-fullName', name);
  await page.fill('#f-idNumber', '039337423');
  await page.fill('#f-matter', 'בדיקת מערכת');
  if (await page.locator('#f-phone').count()) await page.fill('#f-phone', '050-1234567');
  await page.click('#to-preview');
  await page.waitForSelector('#preview-pages canvas');
  await page.click('#to-sign');
  const c = await page.locator('#sig-canvas').boundingBox();
  await page.mouse.move(c.x + 30, c.y + 150); await page.mouse.down();
  await page.mouse.move(c.x + 150, c.y + 40, { steps: 6 }); await page.mouse.move(c.x + 260, c.y + 160, { steps: 6 });
  await page.mouse.up();
  await page.check('#consent');
  await page.click('#submit');
  await page.waitForSelector('#step-done:not(.hidden)', { timeout: 20000 });
  return { ctx, page };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  console.log('\nכניסה ומסמכים');
  await page.goto(`${BASE}/admin`);
  await page.fill('#pw', PW);
  await page.click('#login-form button');
  await page.waitForSelector('table.docs');
  const before = (await (await page.request.get(`${BASE}/admin/api/docs`)).json()).docs;
  check(before.length >= 2, `רשימת המסמכים החתומים מוצגת (${before.length})`);
  const oldDoc = before[0];
  const oldHash = sha(await (await page.request.get(`${BASE}/admin/api/docs/${oldDoc.id}/pdf`)).body());

  console.log('\nהגדרות');
  await page.click('[data-tab="settings"]');
  await page.waitForFunction(() => document.querySelector('#client-url').value);
  check((await page.inputValue('#client-url')).endsWith('/'), `קישור לקוחות: ${await page.inputValue('#client-url')}`);
  await page.fill('#wa-number', '052-6602427');
  await page.click('#settings-form button');
  await page.waitForFunction(() => document.querySelector('#wa-number').value === '+972526602427');
  check(true, 'מספר הוואטסאפ עודכן ל־972526602427');
  await page.screenshot({ path: path.join(OUT, 'admin-settings.png'), fullPage: true });

  console.log('\nעורך התבנית');
  await page.click('[data-tab="template"]');
  await page.waitForSelector('#stage .box');
  const boxes = await page.locator('#stage .box').count();
  check(boxes === 8, `כל השדות והחתימה מוצגים על המסמך (${boxes})`);
  // drag the "matter" box 20px down and make its font larger
  const matter = page.locator('#stage .box', { hasText: 'בעניין' });
  await matter.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800); // let any smooth scrolling settle
  const bb = await matter.boundingBox();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2 + 20, { steps: 5 });
  await page.mouse.up();
  const yAfter = Number(await page.inputValue('#props [data-prop="y"]'));
  check(yAfter > 294, `גרירה מעדכנת את המיקום (y=${yAfter})`);
  await page.fill('#props [data-prop="fontSize"]', '13');
  await page.screenshot({ path: path.join(OUT, 'admin-editor.png'), fullPage: true });
  // put it back so the template stays aligned, then save
  await page.fill('#props [data-prop="y"]', '294');
  page.once('dialog', (d) => d.accept());
  await page.click('#tpl-save');
  await page.waitForFunction(() => document.querySelector('#msg').textContent.includes('התבנית נשמרה'));
  const t1 = await (await page.request.get(`${BASE}/admin/api/templates`)).json();
  check(t1.current !== 'default' && t1.config.fields.find((f) => f.key === 'matter').fontSize === 13, 'שמירה יוצרת גרסת תבנית חדשה ופעילה');

  console.log('\nהחלפת קובץ התבנית');
  // a two-page variant of the template stands in for a new office PDF
  const src = await PDFDocument.load(fs.readFileSync(path.join(__dirname, '..', 'templates', 'default', 'template.pdf')));
  const two = await PDFDocument.create();
  const copies = await two.copyPages(src, [0, 1, 1]);
  copies.forEach((pg) => two.addPage(pg));
  const newPdf = path.join(OUT, 'new-template-3pages.pdf');
  fs.writeFileSync(newPdf, await two.save());
  await page.setInputFiles('#tpl-upload', newPdf);
  await page.waitForSelector('#tpl-draft-note:not(.hidden)');
  const loaded = await page.waitForFunction(() => document.querySelector('#pg-label').textContent.includes('מתוך 3'), null, { timeout: 15000 }).then(() => true, () => false);
  check(loaded, 'הקובץ החדש נטען לעורך (3 עמודים)');
  const formBefore = await (await page.request.get(`${BASE}/api/form`)).json();
  check(formBefore.pageCount === 2, 'עד לשמירה, לקוחות ממשיכים לקבל את התבנית הקודמת');
  page.once('dialog', (d) => d.accept());
  await page.click('#tpl-save');
  await page.waitForSelector('#msg.ok');
  const formAfter = await (await page.request.get(`${BASE}/api/form`)).json();
  check(formAfter.pageCount === 3, 'אחרי שמירה, מילויים חדשים מקבלים את התבנית החדשה – באותו קישור');

  const { ctx: cctx, page: cpage } = await clientSign(browser, BASE, 'לקוח תבנית חדשה');
  const wa = new URL(await cpage.getAttribute('#btn-wa', 'href'));
  check(wa.pathname === '/972526602427', 'קישור הוואטסאפ משתמש במספר המעודכן');
  const [dl] = await Promise.all([cpage.waitForEvent('download'), cpage.click('#btn-download')]);
  const newDoc = await PDFDocument.load(fs.readFileSync(await dl.path()));
  check(newDoc.getPageCount() === 3, 'ה־PDF החדש כולל את כל עמודי התבנית (3)');
  await cctx.close();
  const oldHashAfter = sha(await (await page.request.get(`${BASE}/admin/api/docs/${oldDoc.id}/pdf`)).body());
  check(oldHash === oldHashAfter, 'מסמך שנחתם קודם לא השתנה אחרי החלפת התבנית');

  // restore the original template for real use
  const r = await page.request.post(`${BASE}/admin/api/templates/default/activate`, { headers: { Origin: BASE } });
  check(r.ok(), 'חזרה לתבנית המקורית');
  await page.request.put(`${BASE}/admin/api/settings`, { data: { whatsappNumber: '052-3355114' }, headers: { Origin: BASE } });
  check(errors.length === 0, `אין שגיאות JavaScript בניהול${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  await ctx.close();

  if (BARE) {
    console.log('\nשרת ללא אחסון פרטי וללא כניסת מנהל');
    const { ctx: b, page: bp } = await clientSign(browser, BARE, 'לקוח ללא אחסון');
    check(await bp.isVisible('#btn-download'), 'הורדת ה־PDF זמינה');
    check(!(await bp.isVisible('#btn-wa')), 'שליחת הקישור בוואטסאפ מוסתרת');
    check(!(await bp.locator('#saved-status').innerText()).includes('נשמר'), '„המסמך נשמר” אינו מוצג כשלא נשמר במשרד');
    await bp.screenshot({ path: path.join(OUT, 'bare-done.png'), fullPage: true });
    const [d2] = await Promise.all([bp.waitForEvent('download'), bp.click('#btn-download')]);
    check(fs.statSync(await d2.path()).size > 10000, 'ה־PDF הורד למכשיר');
    await bp.goto(`${BARE}/admin`);
    await bp.waitForSelector('#v-notconf:not(.hidden)');
    check(true, 'אזור הניהול מציג הודעת „טרם הוגדר”');
    await b.close();
  }
  await browser.close();
  console.log(failures ? `\n${failures} בדיקות נכשלו` : '\nכל הבדיקות עברו');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
