// End-to-end check: two clients sign independently on a phone-sized browser,
// then the office opens each WhatsApp link and must see the right document.
// Usage: BASE_URL=http://localhost:3100 ADMIN_PASSWORD=... node test/e2e.js [outDir]
const { chromium, devices } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const PW = process.env.ADMIN_PASSWORD;
const OUT = process.argv[2] || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });

const clients = [
  { tag: 'A', fullName: 'בדיקה א׳ – מוחמד אבו ריא', idNumber: '039337423', phone: '050-1234567', before: 'בית משפט השלום בחדרה', matter: 'תביעת נזיקין – תאונת דרכים מיום 3.9.2026', share: false },
  { tag: 'B', fullName: 'בדיקה ב׳ – רנא ג׳בארין-מחאמיד', idNumber: '123456782', phone: '052-7654321', before: '', matter: 'ערר על החלטת המוסד לביטוח לאומי (קצבת נכות)', share: true },
];

let failures = 0;
function check(cond, msg) {
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`);
  if (!cond) failures += 1;
}
const pdfText = (file) => execFileSync('pdftotext', ['-layout', file, '-']).toString().replace(/[\u200E\u200F\u202A-\u202E]/g, '');

async function sign(page, seed) {
  const c = await page.locator('#sig-canvas').boundingBox();
  const pts = [[0.1, 0.7], [0.25, 0.25], [0.35, 0.75], [0.5, 0.3], [0.62, 0.7], [0.75, 0.35], [0.9, 0.6]];
  await page.mouse.move(c.x + c.width * pts[0][0], c.y + c.height * pts[0][1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(c.x + c.width * x, c.y + c.height * (y + seed * 0.05), { steps: 8 });
  await page.mouse.up();
}

async function runClient(browser, cl) {
  console.log(`\nלקוח ${cl.tag}: ${cl.fullName}`);
  const ctx = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true, locale: 'he-IL' });
  if (cl.share) {
    // emulate a phone that supports sharing files (Android Chrome / iOS Safari)
    await ctx.addInitScript(() => {
      window.__shared = null;
      navigator.canShare = (d) => !!(d && d.files && d.files.length);
      navigator.share = async (d) => { window.__shared = { name: d.files[0].name, type: d.files[0].type, size: d.files[0].size }; };
    });
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${BASE}/`);
  await page.waitForSelector('#f-fullName');
  const form = await (await page.evaluate(() => fetch('/api/form').then((r) => r.json())));
  await page.waitForFunction((h) => document.querySelector('h1').textContent === h, form.texts.heading);
  check(true, `כותרת העמוד מוצגת: „${form.texts.heading}”`);
  cl.texts = form.texts;
  const values = await page.$$eval('#fields input', (els) => els.map((e) => e.value));
  check(values.every((v) => v === ''), `הטופס ריק בפתיחה (${values.length} שדות)`);
  await page.screenshot({ path: path.join(OUT, `${cl.tag}-1-form-empty.png`), fullPage: true });

  // validation: bad ID is rejected
  await page.fill('#f-fullName', cl.fullName);
  await page.fill('#f-idNumber', '123456789');
  await page.fill('#f-matter', cl.matter);
  if (await page.locator('#f-phone').count()) await page.fill('#f-phone', cl.phone);
  await page.click('#to-preview');
  check(await page.locator('#f-idNumber-err').innerText() !== '', 'מספר זהות שגוי נדחה');
  await page.fill('#f-idNumber', cl.idNumber);
  if (cl.before) await page.fill('#f-before', cl.before);
  await page.screenshot({ path: path.join(OUT, `${cl.tag}-2-form-filled.png`), fullPage: true });
  await page.click('#to-preview');
  await page.waitForSelector('#preview-pages canvas', { timeout: 20000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, `${cl.tag}-3-preview.png`), fullPage: true });

  // go back and fix, then continue
  await page.click('#step-preview [data-go="details"]');
  check(await page.inputValue('#f-fullName') === cl.fullName, 'חזרה לתיקון שומרת את הפרטים');
  await page.click('#to-preview');
  await page.waitForSelector('#preview-pages canvas');
  await page.click('#to-sign');
  check(await page.isDisabled('#submit'), 'כפתור האישור נעול לפני חתימה');
  await sign(page, 0);
  await page.click('#sig-clear');
  check(await page.locator('#sig-status').innerText() === 'טרם נחתם', '„נקה חתימה” מוחק את החתימה');
  await sign(page, cl.tag === 'A' ? 0 : 1);
  await page.check('#consent');
  check(!(await page.isDisabled('#submit')), 'כפתור „אישור ויצירת ייפוי כוח חתום” פעיל לאחר חתימה');
  await page.screenshot({ path: path.join(OUT, `${cl.tag}-4-sign.png`), fullPage: true });
  await page.click('#submit');
  await page.waitForSelector('#step-done:not(.hidden)', { timeout: 20000 });
  await page.waitForSelector('#final-pages canvas', { timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, `${cl.tag}-5-done.png`), fullPage: true });

  check((await page.locator('#saved-status').innerText()).includes('המסמך נשמר'), '„המסמך נשמר” מוצג אחרי שמירה מוצלחת');
  check(await page.isVisible('#btn-download'), 'כפתור „שמירת PDF בטלפון” מוצג');
  check(await page.isVisible('#btn-share') === cl.share, cl.share ? 'כפתור „שיתוף הקובץ” מוצג במכשיר שתומך בשיתוף' : 'כפתור השיתוף מוסתר במכשיר שאינו תומך בשיתוף קבצים');
  check(await page.isVisible('#btn-wa'), 'כפתור „שליחת קישור למשרד בוואטסאפ” מוצג');

  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-download')]);
  const file = path.join(OUT, `${cl.tag}-signed.pdf`);
  await dl.saveAs(file);
  const text = pdfText(file);
  check(text.includes(cl.fullName) && text.includes(cl.idNumber), 'ה־PDF שהורד כולל את השם ות״ז של הלקוח');
  check(text.includes('ייפוי כח') && text.includes('לפי חוק הגנת הפרטיות'), 'ה־PDF כולל את הנוסח המלא של התבנית');
  check(text.includes('הסכם שכר טרחה') && text.includes('5,900'), 'ה־PDF כולל גם את הסכם שכר הטרחה');
  check(text.split(cl.fullName).length - 1 >= 2 && text.includes(cl.phone), 'השם מופיע בשני המסמכים והטלפון בהסכם');
  const other = clients.find((x) => x !== cl);
  check(!text.includes(other.fullName) && !text.includes(other.idNumber), 'ה־PDF אינו כולל פרטים של הלקוח האחר');

  if (cl.share) {
    await page.click('#btn-share');
    const shared = await page.evaluate(() => window.__shared);
    check(shared && shared.type === 'application/pdf' && shared.size > 1000, 'השיתוף מעביר את קובץ ה־PDF עצמו');
  }

  const waHref = await page.getAttribute('#btn-wa', 'href');
  const wa = new URL(waHref);
  const msg = wa.searchParams.get('text');
  check(wa.hostname === 'wa.me' && wa.pathname === '/972523355114', 'קישור הוואטסאפ פונה למספר המשרד');
  check(msg.startsWith(cl.texts.waMessage), `נוסח ההודעה מוכן מראש: „${cl.texts.waMessage}”`);
  const docLink = msg.split('\n').pop();
  check(!docLink.includes(cl.idNumber) && !/[֐-׿]/.test(docLink), 'הקישור אינו כולל שם או מספר זהות');
  check(errors.length === 0, `אין שגיאות JavaScript${errors.length ? `: ${errors.join(' | ')}` : ''}`);

  // a fresh visit (same phone) starts empty again
  await page.goto(`${BASE}/`);
  await page.waitForSelector('#f-fullName');
  check(await page.inputValue('#f-fullName') === '', 'פתיחה חוזרת של הקישור מציגה טופס ריק');

  // the client cannot open the office link
  const r = await page.goto(docLink);
  await page.waitForSelector('#v-login:not(.hidden)');
  check(await page.isVisible('#v-login'), 'לקוח שפותח את הקישור מגיע למסך כניסה ולא למסמך');
  const apiStatus = await page.evaluate(async (u) => (await fetch(u)).status, `${BASE}/admin/api/docs/${docLink.split('/').pop()}/pdf`);
  check(apiStatus === 401, 'הורדת המסמך ללא כניסת מנהל נחסמת (401)');
  await ctx.close();
  return { ...cl, docLink, file };
}

(async () => {
  const browser = await chromium.launch();
  const results = [];
  for (const cl of clients) results.push(await runClient(browser, cl));

  if (!PW) {
    console.log('\nקישורים למשרד (לבדיקה ידנית אחרי כניסת מנהל):');
    for (const r of results) console.log(`  ${r.tag} (${r.fullName}): ${r.docLink}`);
    await browser.close();
    console.log(failures ? `\n${failures} בדיקות נכשלו` : '\nכל בדיקות הלקוח עברו');
    process.exit(failures ? 1 : 0);
  }
  console.log('\nמשרד: פתיחת הקישורים מוואטסאפ');
  const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'he-IL' });
  const page = await ctx.newPage();
  await page.goto(results[0].docLink);
  await page.waitForSelector('#v-login:not(.hidden)');
  await page.screenshot({ path: path.join(OUT, 'office-1-login.png'), fullPage: true });
  await page.fill('#pw', 'wrong-password');
  await page.click('#login-form button');
  await page.waitForSelector('#login-err:not(.hidden)');
  check(true, 'סיסמה שגויה נדחית');
  await page.fill('#pw', PW);
  await page.click('#login-form button');
  for (const r of results) {
    await page.goto(r.docLink);
    await page.waitForSelector('#doc-pages canvas', { timeout: 20000 });
    const meta = await page.locator('#doc-meta').innerText();
    check(meta.includes(r.fullName) && meta.includes(r.idNumber), `הקישור של לקוח ${r.tag} פותח למנהל את המסמך של ${r.fullName}`);
    const other = results.find((x) => x !== r);
    check(!meta.includes(other.fullName), `המסמך של לקוח ${r.tag} אינו מציג פרטי לקוח אחר`);
    await page.screenshot({ path: path.join(OUT, `office-doc-${r.tag}.png`), fullPage: true });
    const id = r.docLink.split('/').pop();
    const pdf = await page.request.get(`${BASE}/admin/api/docs/${id}/pdf?download=1`);
    const stored = path.join(OUT, `${r.tag}-office-copy.pdf`);
    fs.writeFileSync(stored, await pdf.body());
    check(fs.readFileSync(stored).equals(fs.readFileSync(r.file)), `העותק במשרד זהה בדיוק לקובץ שלקוח ${r.tag} הוריד`);
  }
  await page.goto(`${BASE}/admin`);
  await page.waitForSelector('table.docs');
  await page.screenshot({ path: path.join(OUT, 'office-2-list.png'), fullPage: true });
  await ctx.close();
  await browser.close();
  console.log(failures ? `\n${failures} בדיקות נכשלו` : '\nכל הבדיקות עברו');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
