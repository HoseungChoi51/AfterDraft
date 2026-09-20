/* global document */
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import console from 'node:console';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

// After npm run build: node apps/web/scripts/entries-overlay-smoke.mjs
// Fresh synthetic data only; no existing database or provider calls are allowed.
const directory = await mkdtemp(join(tmpdir(), 'profread-entries-overlay-'));
assert.match(directory, /^\/tmp\/profread-entries-overlay-[A-Za-z0-9_-]+$/);
process.env.PROFREAD_DATA_DIR = directory;
process.env.PROFREAD_PASSWORD = 'entries-overlay-smoke-password';
process.env.PROFREAD_SESSION_SECRET = randomBytes(32).toString('hex');
process.env.PROFREAD_BACKGROUND_JOBS = 'disabled';
process.env.PROFREAD_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
process.env.NODE_ENV = 'test';
const {buildApp} = await import('../../server/dist/app.js');
const {db, now} = await import('../../server/dist/db/index.js');
const {importSource} = await import('../../server/dist/ingest/index.js');
const {savePdfPages} = await import('../../server/dist/pdf/repository.js');
const {withReadingPdf, extractNativeReadingPage} = await import('../../academic-worker/dist/pdf-reading.js');
function fixturePdf() {
  const stream = 'BT /F1 18 Tf 60 700 Td (Important PDF passage) Tj 0 -45 Td (Comment PDF passage) Tj 0 -45 Td (Return to PDF reading) Tj ET';
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let source = '%PDF-1.7\n'; const offsets = [0];
  for (let index = 1; index < objects.length; index++) {offsets[index] = Buffer.byteLength(source); source += `${index} 0 obj\n${objects[index]}\nendobj\n`;}
  const start = Buffer.byteLength(source); source += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(source + `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}
const digest = value => createHash('sha256').update(value).digest('hex');
const imported = await importSource({buffer: Buffer.from('<title>Entries overlay browser fixture</title><p>Important HTML passage</p><p>Comment HTML passage</p><p>Return to HTML reading</p>' + Array.from({length: 45}, (_, index) => `<p>Unchanged source paragraph ${index + 1}. Reading width must remain stable.</p>`).join('')), filename: 'entries-overlay.html', mimeType: 'text/html'});
const documentId = imported.documentId, versionId = imported.versionId, representationId = randomUUID();
const pdfBytes = fixturePdf(), pdfHash = digest(pdfBytes), pdfDirectory = join(directory, 'pdf', representationId), pdfPath = join(pdfDirectory, 'reading.pdf');
await mkdir(pdfDirectory, {recursive: true}); await writeFile(pdfPath, pdfBytes, {flag: 'wx', mode: 0o444});
db.prepare("INSERT INTO document_representations(id,document_version_id,kind,status,source_hash,source_path,pdf_hash,pdf_path,page_count,created_at,updated_at)VALUES(?,?,'pdf','ready',?,?,?,?,1,?,?)").run(representationId, versionId, pdfHash, pdfPath, pdfHash, pdfPath, now(), now());
const indexed = await withReadingPdf(pdfBytes, undefined, async pdf => extractNativeReadingPage(await pdf.getPage(1), 1, 1));
savePdfPages(representationId, [{page: 1, sourcePage: 1, view: indexed.view, rotation: indexed.rotation, text: indexed.text, transcript: indexed.transcript, textStatus: indexed.status, items: indexed.items.map(({str, ...item}) => ({...item, text: str}))}]);
const htmlPath = db.prepare('SELECT sanitized_html_path FROM document_versions WHERE id=?').get(versionId).sanitized_html_path;
const htmlHash = digest(await readFile(htmlPath));
const app = await buildApp(); app.log.level = 'warn';
let browser, page;
const errors = [], providerRequests = [], requests = [], geometryChecks = [], screenshots = [];
try {
  const address = await app.listen({host: '127.0.0.1', port: 0});
  browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  const context = await browser.newContext({viewport: {width: 1600, height: 1100}, deviceScaleFactor: 1});
  assert.equal((await context.request.post(address + '/api/auth/login', {data: {password: process.env.PROFREAD_PASSWORD}})).status(), 200);
  await context.route('**/api/runs', route => {providerRequests.push(route.request().method()); return route.abort();});
  page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {if (request.method() === 'POST' && request.url().endsWith('/api/highlights')) requests.push(request.postDataJSON());});
  await page.goto(address + `/documents/${documentId}`); await page.locator('iframe').waitFor();
  const entries = page.getByRole('button', {name: /^Entries/});
  const frame = () => page.frameLocator('iframe');
  async function settle() {await page.waitForTimeout(300);}
  async function setEntries(open) {if ((await entries.getAttribute('aria-expanded') === 'true') !== open) await entries.click(); await settle(); assert.equal(await entries.getAttribute('aria-expanded'), String(open));}
  async function expectClosed() {await page.waitForFunction(() => !document.querySelector('.reader-shell')?.classList.contains('drawer-open')); assert.equal(await entries.getAttribute('aria-expanded'), 'false');}
  async function screenshot(name) {const path = join(directory, `${name}.png`); await page.screenshot({path}); screenshots.push(path);}
  async function geometry(source) {
    const value = await page.evaluate(kind => {
      const rect = element => {const r = element.getBoundingClientRect(); return {x: r.x, y: r.y, width: r.width, height: r.height};};
      const paper = document.querySelector('.paper');
      if (kind === 'HTML') return {paper: rect(paper), frame: rect(paper.querySelector('iframe'))};
      const viewport = document.querySelector('.pdf-viewport'), surface = document.querySelector('.pdf-page-surface'), canvas = surface.querySelector('canvas');
      return {paper: rect(paper), viewport: rect(viewport), surface: rect(surface), canvas: rect(canvas), bitmap: [canvas.width, canvas.height], zoom: document.querySelector('.pdf-zoom-label').textContent, scroll: [viewport.scrollLeft, viewport.scrollTop]};
    }, source);
    if (source === 'HTML') value.document = await frame().locator('body').evaluate(body => {const view = body.ownerDocument.defaultView; return {width: body.getBoundingClientRect().width, innerWidth: view.innerWidth, scroll: [view.scrollX, view.scrollY], paragraphWidth: body.querySelector('p').getBoundingClientRect().width};});
    return value;
  }
  async function assertGeometry(source, before, action) {await settle(); assert.deepEqual(await geometry(source), before, `${source}: Entries ${action} must not reflow or scroll the source`); geometryChecks.push(`${source}:${action}`);}
  async function select(source, text) {
    const target = source === 'HTML' ? frame().getByText(text, {exact: true}) : page.locator('[data-pdf-text-item]').filter({hasText: text});
    await target.evaluate(element => {const doc = element.ownerDocument, view = doc.defaultView, range = doc.createRange(); range.selectNodeContents(element); const selected = view.getSelection(); selected.removeAllRanges(); selected.addRange(range); element.dispatchEvent(new view.MouseEvent('mouseup', {bubbles: true}));});
    await page.getByRole('toolbar', {name: 'Selection actions'}).waitFor(); await page.getByRole('button', {name: 'Highlight', exact: true}).click();
  }
  async function important(source) {
    await setEntries(false); await select(source, `Important ${source} passage`);
    assert.equal(await page.getByLabel('Highlight kind').inputValue(), 'important');
    assert.equal(await page.getByLabel('Highlight comment').count(), 0, 'Important does not request user text');
    await page.getByLabel('Highlight kind').selectOption('comment'); await page.getByLabel('Highlight comment').fill('Stale comment must not become an Important note');
    await page.getByLabel('Highlight kind').selectOption('important'); assert.equal(await page.getByLabel('Highlight comment').count(), 0);
    const response = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/highlights'));
    await page.getByRole('button', {name: 'Add highlight', exact: true}).click();
    const saved = await response; assert.ok(saved.ok(), `Saving Important returned HTTP ${saved.status()}`);
    const {id} = await saved.json(); await page.getByRole('group', {name: 'Highlight selected passage'}).waitFor({state: 'detached'});
    await expectClosed(); assert.equal(requests.at(-1).note, null); assert.equal(requests.at(-1).kind, 'important');
    const row = db.prepare('SELECT kind,note FROM highlights WHERE id=?').get(id); assert.deepEqual({...row}, {kind: 'important', note: null});
    return id;
  }
  async function commentValidation(source) {
    await select(source, `Comment ${source} passage`); await page.getByLabel('Highlight kind').selectOption('comment');
    const add = page.getByRole('button', {name: 'Add highlight', exact: true}), note = page.getByLabel('Highlight comment');
    assert.ok(await add.isDisabled()); await note.fill('   '); assert.ok(await add.isDisabled());
    await note.fill('A valid comment'); assert.ok(await add.isEnabled());
    await page.getByRole('group', {name: 'Highlight selected passage'}).getByRole('button', {name: 'Close', exact: true}).click();
  }
  async function overlay(source) {
    await setEntries(false);
    if (source === 'HTML') await frame().locator('body').evaluate(body => body.ownerDocument.defaultView.scrollTo(0, 120));
    else await page.locator('.pdf-viewport').evaluate(element => {element.scrollTop = 120;});
    await settle(); const before = await geometry(source);
    await setEntries(true); await assertGeometry(source, before, 'open');
    const separator = page.getByRole('separator'), panelWidth = (await page.locator('#reader-entries-panel').boundingBox()).width;
    await separator.focus(); await separator.press('ArrowLeft'); await assertGeometry(source, before, 'resize');
    assert.ok((await page.locator('#reader-entries-panel').boundingBox()).width > panelWidth, 'The separator must actually resize Entries');
    await screenshot(`${source.toLowerCase()}-entries-overlay`);
    await entries.click(); await expectClosed(); await assertGeometry(source, before, 'close');
    await setEntries(true); await page.keyboard.press('Escape'); await expectClosed(); await assertGeometry(source, before, 'Escape');
    await setEntries(true); await page.locator('.reader-header strong').click(); await expectClosed(); await assertGeometry(source, before, 'outside-pointer');
    await setEntries(true);
    if (source === 'HTML') await frame().locator('body').click({position: {x: 10, y: 160}});
    else await page.locator('.pdf-viewport').click({position: {x: 10, y: 180}});
    await expectClosed(); await assertGeometry(source, before, 'article-pointer');
    await setEntries(true);
    const wheelTarget = source === 'HTML' ? frame().locator('body') : page.locator('.pdf-viewport');
    await wheelTarget.evaluate(element => element.dispatchEvent(new element.ownerDocument.defaultView.WheelEvent('wheel', {bubbles: true, deltaY: 0})));
    await expectClosed(); await assertGeometry(source, before, 'article-wheel');
    await setEntries(true);
    if (source === 'HTML') await page.locator('.reader-header button').first().focus();
    else await page.getByRole('textbox', {name: 'Search PDF text'}).focus();
    await expectClosed(); await assertGeometry(source, before, 'outside-focus');
    await entries.focus(); await entries.press('Enter'); await settle();
    assert.ok(await page.locator('#reader-entries-panel').evaluate(panel => panel.contains(panel.ownerDocument.activeElement)), 'Keyboard opening must focus the panel');
    await page.keyboard.press('Tab');
    assert.ok(await page.locator('#reader-entries-panel').evaluate(panel => panel.contains(panel.ownerDocument.activeElement)), 'Tab must reach panel controls without dismissing Entries');
    await page.keyboard.press('Escape'); await expectClosed(); assert.ok(await entries.evaluate(element => element === element.ownerDocument.activeElement));
    if (source === 'HTML') {
      await setEntries(true); await frame().locator('body').evaluate(body => {body.tabIndex = -1; body.focus({preventScroll: true});});
      await page.keyboard.press('Escape'); await expectClosed(); await assertGeometry(source, before, 'iframe-Escape');
    }
    await setEntries(true); await page.locator('.reader-entry-open').filter({hasText: `Important ${source} passage`}).click();
    const note = page.locator('.highlight-card').getByLabel('Optional note');
    await note.fill(`Unsaved ${source} note`); await page.mouse.move(4, 4); await settle();
    assert.equal(await entries.getAttribute('aria-expanded'), 'true', 'Typing or pointer leave must not dismiss Entries');
    await note.evaluate(element => element.dispatchEvent(new element.ownerDocument.defaultView.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, isComposing: true})));
    assert.equal(await entries.getAttribute('aria-expanded'), 'true', 'IME Escape must not dismiss Entries');
    await page.keyboard.press('Escape'); await expectClosed(); await setEntries(true);
    assert.equal(await note.inputValue(), `Unsaved ${source} note`, 'Dismissing Entries retains in-progress editing');
    await setEntries(false);
    if (source === 'HTML') {await frame().locator('body').evaluate(body => body.ownerDocument.defaultView.scrollTo(0, 0)); await frame().locator('[data-anchor-id]').first().click();}
    else {await page.locator('.pdf-viewport').evaluate(element => {element.scrollTop = 0;}); await page.getByRole('button', {name: `Open important: Important ${source} passage`, exact: true}).click();}
    await page.locator('#reader-entries-panel').waitFor({state: 'visible'});
    assert.equal(await entries.getAttribute('aria-expanded'), 'true', 'An existing Important marker still opens its entry on request');
    await page.getByRole('button', {name: 'Close Entries', exact: true}).click(); await expectClosed();
  }
  const htmlImportant = await important('HTML'); await commentValidation('HTML'); await overlay('HTML');
  await page.getByLabel('Reading view').selectOption(representationId);
  await page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]').waitFor();
  const pdfImportant = await important('PDF'); await commentValidation('PDF');
  await page.getByRole('button', {name: 'Fit width', exact: true}).click(); await settle(); await overlay('PDF');
  await page.setViewportSize({width: 390, height: 844}); await settle();
  const mobileBefore = await geometry('PDF'); await setEntries(true); await assertGeometry('PDF', mobileBefore, 'mobile-open');
  await screenshot('mobile-entries-overlay'); await setEntries(false); await assertGeometry('PDF', mobileBefore, 'mobile-close');
  assert.ok(db.prepare('SELECT 1 FROM highlights WHERE id=?').get(htmlImportant)); assert.ok(db.prepare('SELECT 1 FROM highlights WHERE id=?').get(pdfImportant));
  assert.equal(db.prepare('SELECT COUNT(*) count FROM highlights').get().count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM model_runs').get().count, 0);
  assert.equal(digest(await readFile(htmlPath)), htmlHash); assert.equal(digest(await readFile(pdfPath)), pdfHash);
  assert.deepEqual(errors, []); assert.deepEqual(providerRequests, []);
  console.log(JSON.stringify({ok: true, directory, importantHighlightsWithoutNotes: 2, commentRequiresNote: true, providerRunsCreated: 0, geometryChecks, screenshots}));
} catch (error) {
  await page?.screenshot({path: join(directory, 'entries-overlay-failure.png')}).catch(() => {});
  console.error(JSON.stringify({directory, errors, providerRequests, geometryChecks})); throw error;
} finally {await browser?.close(); await app.close(); db.close();}
