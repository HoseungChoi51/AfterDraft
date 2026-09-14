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

// After npm run build: node apps/web/scripts/entries-delete-smoke.mjs
// Always create a fresh disposable database. Never accept an existing data path
// or production credentials, and never start background/provider jobs.
const directory = await mkdtemp(join(tmpdir(), 'profread-entries-delete-'));
assert.match(directory, /^\/tmp\/profread-entries-delete-[A-Za-z0-9_-]+$/);
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.env.PROFREAD_DATA_DIR = directory;
process.env.PROFREAD_PASSWORD = 'entries-delete-smoke-password';
process.env.PROFREAD_SESSION_SECRET = randomBytes(32).toString('hex');
process.env.PROFREAD_BACKGROUND_JOBS = 'disabled';
process.env.PROFREAD_WEB_DIR = resolve(webRoot, 'dist');
process.env.NODE_ENV = 'test';
const {buildApp} = await import('../../server/dist/app.js');
const {db, now} = await import('../../server/dist/db/index.js');
const {importSource} = await import('../../server/dist/ingest/index.js');
const {savePdfPages} = await import('../../server/dist/pdf/repository.js');
const {withReadingPdf, extractNativeReadingPage} = await import('../../academic-worker/dist/pdf-reading.js');

function fixturePdf() {
  const stream = 'BT /F1 18 Tf 60 700 Td (Delete PDF discussion) Tj 0 -45 Td (Keep PDF discussion) Tj 0 -45 Td (Delete PDF highlight) Tj ET';
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let source = '%PDF-1.7\n'; const offsets = [0];
  for (let index = 1; index < objects.length; index++) {offsets[index] = Buffer.byteLength(source); source += `${index} 0 obj\n${objects[index]}\nendobj\n`;}
  const start = Buffer.byteLength(source);
  source += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(source + `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}
const hash = value => createHash('sha256').update(value).digest('hex');
const imported = await importSource({buffer: Buffer.from('<title>Entries deletion browser fixture</title><p>Delete HTML discussion</p><p>Keep HTML discussion</p><p>Keep HTML highlight</p>'), filename: 'entries-delete.html', mimeType: 'text/html'});
assert.ok(imported.documentId && imported.versionId);
const documentId = imported.documentId, versionId = imported.versionId, representationId = randomUUID(), pdfBytes = fixturePdf(), pdfHash = hash(pdfBytes);
const pdfDirectory = join(directory, 'pdf', representationId), pdfPath = join(pdfDirectory, 'reading.pdf');
await mkdir(pdfDirectory, {recursive: true}); await writeFile(pdfPath, pdfBytes, {flag: 'wx', mode: 0o444});
db.prepare("INSERT INTO document_representations(id,document_version_id,kind,status,source_hash,source_path,pdf_hash,pdf_path,page_count,created_at,updated_at)VALUES(?,?,'pdf','ready',?,?,?,?,1,?,?)").run(representationId, versionId, pdfHash, pdfPath, pdfHash, pdfPath, now(), now());
const indexed = await withReadingPdf(pdfBytes, undefined, async pdf => extractNativeReadingPage(await pdf.getPage(1), 1, 1));
const pdfPage = {page: 1, sourcePage: 1, view: indexed.view, rotation: indexed.rotation, text: indexed.text, transcript: indexed.transcript, textStatus: indexed.status, items: indexed.items.map(({str, ...item}) => ({...item, text: str}))};
const extractionRevision = savePdfPages(representationId, [pdfPage]);
const htmlPath = db.prepare('SELECT sanitized_html_path FROM document_versions WHERE id=?').get(versionId).sanitized_html_path;
const sourceHashes = {html: hash(await readFile(htmlPath)), pdf: pdfHash};
const app = await buildApp(); app.log.level = 'warn';
let browser, page;
const pageErrors = [], unexpectedRequests = [], deleted = [], dialogs = [];
let expectedDialog = false, detailDeleteExercised = false;

try {
  const address = await app.listen({host: '127.0.0.1', port: 0});
  browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  const context = await browser.newContext({viewport: {width: 1600, height: 1100}, deviceScaleFactor: 1});
  const login = await context.request.post(address + '/api/auth/login', {data: {password: process.env.PROFREAD_PASSWORD}});
  assert.equal(login.status(), 200);
  const csrf = (await context.cookies()).find(cookie => cookie.name === 'profread_csrf').value;
  async function post(path, data) {
    const response = await context.request.post(address + path, {headers: {'x-csrf-token': csrf}, data});
    assert.ok(response.ok(), `Fixture ${path}: HTTP ${response.status()}`);
    return response.json();
  }
  async function htmlAnchor(exact) {
    const block = db.prepare('SELECT id FROM blocks WHERE document_version_id=? AND text_content=?').get(versionId, exact);
    assert.ok(block);
    return post('/api/anchors', {documentVersionId: versionId, selector: {blockId: block.id, exact, prefix: '', suffix: '', startOffset: 0, endOffset: exact.length, blockType: 'text'}});
  }
  async function pdfAnchor(exact) {
    const item = pdfPage.items.find(item => item.text === exact); assert.ok(item);
    return post('/api/anchors', {documentVersionId: versionId, selector: {kind: 'pdf-text', representationId, sourceHash: pdfHash, extractionRevision, exact, segments: [{page: 1, startOffset: item.start, endOffset: item.end, exact, quads: [item.quad]}]}});
  }
  async function discussion(title, anchor, source = `html-${versionId}`, parentMessageId) {
    const thread = await post('/api/threads', {documentId, title, representationId: source, ...(anchor ? {anchorId: anchor.id} : {}), ...(parentMessageId ? {parentMessageId} : {})});
    const message = await post(`/api/threads/${thread.id}/messages`, {role: 'user', content: `${title}: fixture message.`});
    return {...thread, messageId: message.id};
  }
  const htmlDeleteAnchor = await htmlAnchor('Delete HTML discussion'), htmlKeepAnchor = await htmlAnchor('Keep HTML discussion');
  const htmlDelete = await discussion('Delete HTML discussion', htmlDeleteAnchor), htmlKeep = await discussion('Keep HTML discussion', htmlKeepAnchor);
  const pdfDeleteAnchor = await pdfAnchor('Delete PDF discussion'), pdfKeepAnchor = await pdfAnchor('Keep PDF discussion');
  const pdfDelete = await discussion('Delete PDF discussion', pdfDeleteAnchor, representationId), pdfKeep = await discussion('Keep PDF discussion', pdfKeepAnchor, representationId);
  const parentAnswer = await post(`/api/threads/${pdfDelete.id}/messages`, {role: 'assistant', content: 'Synthetic parent answer; no model was called.'});
  const child = await discussion('Nested PDF child', null, representationId, parentAnswer.id);
  const childAnswer = await post(`/api/threads/${child.id}/messages`, {role: 'assistant', content: 'Synthetic child answer; no model was called.'});
  const grandchild = await discussion('Nested PDF grandchild', null, representationId, childAnswer.id);
  const highlightDeleteAnchor = await pdfAnchor('Delete PDF highlight'), highlightKeepAnchor = await htmlAnchor('Keep HTML highlight');
  const highlightDelete = await post('/api/highlights', {anchorId: highlightDeleteAnchor.id, kind: 'comment', note: 'Delete PDF highlight'});
  const highlightKeep = await post('/api/highlights', {anchorId: highlightKeepAnchor.id, kind: 'important', note: 'Keep HTML highlight'});
  const artifactDelete = await post('/api/artifacts', {documentVersionId: versionId, representationId, kind: 'compact', scopeType: 'document', scopeId: documentId, content: 'Disposable PDF artifact.', sourceRefs: [representationId]});
  const artifactKeep = await post('/api/artifacts', {documentVersionId: versionId, kind: 'tldr', scopeType: 'document', scopeId: documentId, content: '- Retained HTML artifact.', sourceRefs: [versionId]});
  const preserved = {
    threads: [htmlKeep.id, pdfKeep.id].map(id => db.prepare('SELECT * FROM threads WHERE id=?').get(id)),
    highlight: db.prepare('SELECT * FROM highlights WHERE id=?').get(highlightKeep.id),
    artifact: db.prepare('SELECT * FROM artifacts WHERE id=?').get(artifactKeep.id),
  };
  const exists = (table, id) => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id));
  const branchIds = [pdfDelete.id, child.id, grandchild.id];
  await context.route('**/api/runs', route => {unexpectedRequests.push('provider run endpoint'); return route.abort();});
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  page.on('dialog', dialog => {dialogs.push(dialog.message()); if (!expectedDialog) void dialog.dismiss();});
  await page.goto(address + `/documents/${documentId}`);
  await page.locator('iframe').waitFor();
  async function openEntries() {
    const entries = page.getByRole('button', {name: /^Entries/});
    if (await entries.getAttribute('aria-expanded') !== 'true') await entries.click();
  }
  await openEntries();
  assert.equal(await page.getByRole('button', {name: /^Delete.*Writer/}).count(), 0, 'The Writer launcher must not have an entry-delete control');
  const htmlDeleteButton = page.getByRole('button', {name: 'Delete discussion: Delete HTML discussion', exact: true});
  await htmlDeleteButton.waitFor();
  const htmlMarker = page.frameLocator('iframe').locator(`[data-anchor-id="${htmlDeleteAnchor.id}"]`);
  await htmlMarker.first().waitFor();
  const beforeScreenshot = join(directory, 'entries-before-deletion.png');
  await page.screenshot({path: beforeScreenshot});
  async function confirmDelete(button, confirm) {
    expectedDialog = true;
    try {
      const pending = page.waitForEvent('dialog'); const click = button.click(); const dialog = await pending;
      assert.equal(dialog.type(), 'confirm'); const message = dialog.message();
      if (confirm) await dialog.accept(); else await dialog.dismiss();
      await click; return message;
    } finally {expectedDialog = false;}
  }
  await confirmDelete(htmlDeleteButton, false);
  assert.ok(exists('threads', htmlDelete.id)); assert.ok(await htmlDeleteButton.isVisible());
  await htmlMarker.first().click();
  await page.locator('.live-pane').getByText('Delete HTML discussion', {exact: true}).first().waitFor();
  const detailDelete = page.locator('.live-pane').getByRole('button', {name: 'Delete discussion', exact: true});
  const htmlResponse = page.waitForResponse(response => response.url() === address + `/api/threads/${htmlDelete.id}` && response.request().method() === 'DELETE');
  detailDeleteExercised = Boolean(await detailDelete.count());
  await confirmDelete(detailDeleteExercised ? detailDelete : htmlDeleteButton, true);
  assert.equal((await htmlResponse).status(), 200); await htmlDeleteButton.waitFor({state: 'detached'}); await htmlMarker.first().waitFor({state: 'detached'});
  assert.equal(exists('threads', htmlDelete.id), false); deleted.push(htmlDelete.id);
  assert.ok(await page.frameLocator('iframe').getByText('Delete HTML discussion', {exact: true}).isVisible(), 'Deleting a discussion must retain article text');
  await page.reload(); await openEntries();
  assert.equal(await page.getByRole('button', {name: 'Delete discussion: Delete HTML discussion', exact: true}).count(), 0);
  await page.getByLabel('Reading view').selectOption(representationId);
  await page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]').waitFor();
  const pdfDeleteButton = page.getByRole('button', {name: 'Delete discussion: Delete PDF discussion', exact: true});
  const markerCount = await page.locator('.pdf-marker-discussion').count(); assert.equal(markerCount, 2);
  await confirmDelete(pdfDeleteButton, false);
  for (const id of branchIds) assert.ok(exists('threads', id));

  // A failed preview must not prompt or optimistically remove a live entry.
  const previewPattern = `**/api/threads/${pdfDelete.id}/deletion`;
  await context.route(previewPattern, route => route.fulfill({status: 409, contentType: 'application/json', body: JSON.stringify({error: 'Preview unavailable; the discussion remains unchanged.'})}));
  const dialogsBeforePreview = dialogs.length;
  const previewResponse = page.waitForResponse(response => response.url().endsWith(`/api/threads/${pdfDelete.id}/deletion`));
  await pdfDeleteButton.click(); assert.equal((await previewResponse).status(), 409);
  assert.equal(dialogs.length, dialogsBeforePreview, 'A failed deletion preview must not offer a misleading confirmation');
  assert.ok(await pdfDeleteButton.isVisible()); for (const id of branchIds) assert.ok(exists('threads', id));
  await context.unroute(previewPattern);

  // Simulate a stale token/running-branch rejection with no backend mutation.
  const deletePattern = `**/api/threads/${pdfDelete.id}`;
  await context.route(deletePattern, route => route.request().method() === 'DELETE' ? route.fulfill({status: 409, contentType: 'application/json', body: JSON.stringify({error: 'The discussion changed. Review its current replies before deleting.'})}) : route.continue());
  const staleResponse = page.waitForResponse(response => response.url() === address + `/api/threads/${pdfDelete.id}` && response.request().method() === 'DELETE');
  await confirmDelete(pdfDeleteButton, true); assert.equal((await staleResponse).status(), 409);
  assert.ok(await pdfDeleteButton.isVisible()); for (const id of branchIds) assert.ok(exists('threads', id));
  await context.unroute(deletePattern);
  await page.reload(); await openEntries(); await page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]').waitFor();
  const pdfResponse = page.waitForResponse(response => response.url() === address + `/api/threads/${pdfDelete.id}` && response.request().method() === 'DELETE');
  const confirmation = await confirmDelete(pdfDeleteButton, true);
  assert.match(confirmation, /2 nested follow-up discussions/); assert.match(confirmation, /5 messages/);
  const result = await pdfResponse; assert.equal(result.status(), 200);
  const removed = await result.json(); assert.deepEqual([...removed.deletedThreadIds].sort(), [...branchIds].sort()); assert.equal(removed.threadCount, 3); assert.equal(removed.messageCount, 5);
  await pdfDeleteButton.waitFor({state: 'detached'});
  for (const id of branchIds) {assert.equal(exists('threads', id), false); assert.equal(db.prepare('SELECT COUNT(*) count FROM messages WHERE thread_id=?').get(id).count, 0); deleted.push(id);}
  await page.locator('.pdf-marker-discussion').nth(markerCount - 1).waitFor({state: 'detached'});
  assert.equal(await page.locator('.pdf-marker-discussion').count(), markerCount - 1);
  assert.equal(await page.getByRole('button', {name: 'Delete discussion: Nested PDF child', exact: true}).count(), 0);
  assert.equal(await page.getByRole('button', {name: 'Delete discussion: Nested PDF grandchild', exact: true}).count(), 0);
  assert.ok(exists('highlights', highlightDelete.id)); assert.ok(exists('artifacts', artifactDelete.id));
  await page.reload(); await openEntries(); await page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]').waitFor();
  assert.equal(await pdfDeleteButton.count(), 0); assert.equal(await page.locator('.pdf-marker-discussion').count(), 1);
  const highlightButton = page.getByRole('button', {name: 'Delete highlight: Delete PDF highlight', exact: true});
  await confirmDelete(highlightButton, false); assert.ok(exists('highlights', highlightDelete.id));
  const highlightResponse = page.waitForResponse(response => response.url() === address + `/api/highlights/${highlightDelete.id}` && response.request().method() === 'DELETE');
  await confirmDelete(highlightButton, true); assert.equal((await highlightResponse).status(), 200);
  await highlightButton.waitFor({state: 'detached'}); await page.locator('.pdf-marker-comment').waitFor({state: 'detached'}); assert.equal(exists('highlights', highlightDelete.id), false);
  const artifactButton = page.getByRole('button', {name: 'Delete artifact: Compact note · document', exact: true});
  await confirmDelete(artifactButton, false); assert.ok(exists('artifacts', artifactDelete.id));
  const artifactResponse = page.waitForResponse(response => response.url() === address + `/api/artifacts/${artifactDelete.id}` && response.request().method() === 'DELETE');
  await confirmDelete(artifactButton, true); assert.equal((await artifactResponse).status(), 200);
  await artifactButton.waitFor({state: 'detached'}); assert.equal(exists('artifacts', artifactDelete.id), false);
  await page.reload(); await openEntries(); await page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]').waitFor();
  assert.equal(await highlightButton.count(), 0); assert.equal(await artifactButton.count(), 0); assert.equal(await pdfDeleteButton.count(), 0);
  for (const thread of preserved.threads) assert.deepEqual(db.prepare('SELECT * FROM threads WHERE id=?').get(thread.id), thread);
  assert.deepEqual(db.prepare('SELECT * FROM highlights WHERE id=?').get(highlightKeep.id), preserved.highlight);
  assert.deepEqual(db.prepare('SELECT * FROM artifacts WHERE id=?').get(artifactKeep.id), preserved.artifact);
  assert.equal(hash(await readFile(htmlPath)), sourceHashes.html); assert.equal(hash(await readFile(pdfPath)), sourceHashes.pdf);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM document_representations WHERE document_version_id=?').get(versionId).count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM model_runs').get().count, 0);
  assert.deepEqual(unexpectedRequests, []); assert.deepEqual(pageErrors, []);
  const screenshot = join(directory, 'entries-after-deletion.png'); await page.screenshot({path: screenshot});
  await page.setViewportSize({width: 390, height: 844}); await openEntries();
  const mobileScreenshot = join(directory, 'entries-mobile.png'); await page.screenshot({path: mobileScreenshot});
  console.log(JSON.stringify({ok: true, directory, deletedDiscussions: deleted.length, deletedHighlights: 1, deletedArtifacts: 1, preservedDiscussions: 2, preservedHighlights: 1, preservedArtifacts: 1, detailDeleteExercised, sourceBytesPreserved: true, providerRunsCreated: 0, beforeScreenshot, screenshot, mobileScreenshot}));
} catch (error) {
  await page?.screenshot({path: join(directory, 'entries-delete-failure.png')}).catch(() => {});
  console.error(JSON.stringify({directory, pageErrors, unexpectedRequests})); throw error;
} finally {await browser?.close(); await app.close(); db.close();}
