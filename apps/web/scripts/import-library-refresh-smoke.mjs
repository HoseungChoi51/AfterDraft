import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import console from 'node:console';
import {randomBytes} from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import process from 'node:process';
import {fileURLToPath, URL} from 'node:url';
import {chromium} from 'playwright-core';

// After npm run build: node apps/web/scripts/import-library-refresh-smoke.mjs
// The actual built client and authentication run locally. Import/list APIs are
// browser-only fixtures: no file reaches an importer, worker, or model provider.
const directory = await mkdtemp(join(tmpdir(), 'profread-library-refresh-'));
assert.match(directory, /^\/tmp\/profread-library-refresh-[A-Za-z0-9_-]+$/);
process.env.PROFREAD_DATA_DIR = directory;
process.env.PROFREAD_PASSWORD = 'library-refresh-smoke-password';
process.env.PROFREAD_SESSION_SECRET = randomBytes(32).toString('hex');
process.env.PROFREAD_BACKGROUND_JOBS = 'disabled';
process.env.PROFREAD_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
process.env.NODE_ENV = 'test';
const {buildApp} = await import('../../server/dist/app.js');
const {db} = await import('../../server/dist/db/index.js');
const app = await buildApp(); app.log.level = 'warn';
let browser, page;
const errors = [], unexpectedRequests = [], results = [];
try {
  const address = await app.listen({host: '127.0.0.1', port: 0});
  browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  const authenticated = await browser.newContext();
  assert.equal((await authenticated.request.post(address + '/api/auth/login', {data: {password: process.env.PROFREAD_PASSWORD}})).status(), 200);
  const storageState = await authenticated.storageState(); await authenticated.close();
  for (const scenario of ['asynchronous-completion', 'published-before-first-poll', 'late-initial-library-response', 'transient-library-failure', 'return-to-visible', 'superseded-publication-refresh']) {
    const context = await browser.newContext({storageState, viewport: {width: 1440, height: 1000}, deviceScaleFactor: 1});
    let jobs = [], documents = [], releaseInitial = null, releaseJobs = null, documentFetches = 0, jobFetches = 0, groupFetches = 0, created = 0, navigations = 0, transientFailures = 0;
    const initialJobs = new Promise(resolve => {releaseJobs = resolve;});
    let notifyPublication, notifyFocus, releasePublication, releaseFocus;
    const publicationStarted = new Promise(resolve => {notifyPublication = resolve;});
    const focusStarted = new Promise(resolve => {notifyFocus = resolve;});
    const title = `Imported article: ${scenario}`;
    const article = {id: `document-${scenario}`, title, version_id: `version-${scenario}`, version: 1, token_estimate: 1000, checked_count: 0, offset_ratio: 0, created_at: '2026-09-20T00:00:00.000Z', group_id: null, representations: [{id: `html-version-${scenario}`, kind: 'html', status: 'ready', extractionRevision: 0}]};
    const job = {id: `job-${scenario}`, sourceName: `${scenario}.html`, stage: 'queued', progress: 0, warningCount: 0, findingCount: 0, callsUsed: 0, maxCalls: 0, documentId: null, updatedAt: '2026-09-20T00:00:00.000Z', documentTitle: null};
    function publish() {documents = [article]; jobs = [{...job, stage: 'published', progress: 100, documentId: article.id, documentTitle: title, updatedAt: '2026-09-20T00:00:01.000Z'}];}
    await context.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
      const send = (body, status = 200) => route.fulfill({status, contentType: 'application/json', body: JSON.stringify(body)});
      if (path === '/api/auth/session' && method === 'GET') return route.continue();
      if (path === '/api/documents' && method === 'GET') {
        const requestNumber = ++documentFetches;
        if (scenario === 'late-initial-library-response' && requestNumber === 1) {
          await new Promise(resolve => {releaseInitial = resolve;});
          // This request began before the article was published. Intentionally
          // deliver its obsolete snapshot after the fresh response has rendered.
          return send([]);
        }
        if (scenario === 'transient-library-failure' && documents.length && transientFailures === 0) {transientFailures++; return send({error: 'Synthetic transient list failure'}, 503);}
        if (scenario === 'superseded-publication-refresh' && requestNumber === 2) {
          await new Promise(resolve => {releasePublication = resolve; notifyPublication();});
        }
        if (scenario === 'superseded-publication-refresh' && requestNumber === 3) {
          await new Promise(resolve => {releaseFocus = resolve; notifyFocus();});
          transientFailures++; return send({error: 'Synthetic newer focus refresh failure'}, 503);
        }
        return send(documents);
      }
      if (path === '/api/groups' && method === 'GET') {groupFetches++; return send([]);}
      if (path === '/api/import-jobs' && method === 'GET') {jobFetches++; const sent = await send(jobs); releaseJobs(); return sent;}
      if (path === '/api/settings/academic-import' && method === 'GET') return send({enabled: false, maxCalls: 1, sourceReference: false});
      if (path === '/api/import-jobs' && method === 'POST') {
        created++; assert.equal(created, 1, 'The browser must submit one import request');
        assert.ok(request.postData()?.includes(`${scenario}.html`), 'The actual import dialog must submit the synthetic file');
        if (scenario === 'asynchronous-completion') jobs = [job];
        else if (scenario === 'return-to-visible') jobs = [{...job, stage: 'review-ready', progress: 95}];
        else publish();
        return send({jobId: job.id}, 202);
      }
      unexpectedRequests.push(`${scenario}: ${method} ${path}`);
      return route.abort();
    });
    page = await context.newPage(); page.on('pageerror', error => errors.push(`${scenario}: ${error.message}`));
    page.on('framenavigated', frame => {if (frame === page.mainFrame()) navigations++;});
    await page.goto(address + '/', {waitUntil: 'domcontentloaded'});
    await page.getByRole('button', {name: 'Import article', exact: true}).waitFor();
    await initialJobs;
    // The empty library's initial requests normally complete before interaction;
    // only the race scenario deliberately keeps its first document request open.
    const shelf = page.getByLabel('Article library');
    assert.equal(await shelf.locator('.book').count(), 0);
    await page.getByRole('button', {name: 'Import article', exact: true}).click();
    const dialog = page.getByRole('dialog', {name: 'Import academic material'});
    await dialog.locator('input[type="file"]').first().setInputFiles({name: `${scenario}.html`, mimeType: 'text/html', buffer: Buffer.from(`<title>${title}</title><p>Synthetic import.</p>`)});
    await dialog.getByRole('button', {name: 'Start import', exact: true}).click();
    await dialog.waitFor({state: 'detached'});
    if (scenario === 'asynchronous-completion') {
      await page.locator('.import-job-card.stage-queued').waitFor();
      assert.equal(await shelf.locator('.book').count(), 0, 'Queued imports must not invent an article card');
      publish();
    }
    if (scenario === 'return-to-visible') {
      await page.locator('.import-job-card.stage-review-ready').waitFor();
      const beforeVisibility = jobFetches;
      publish();
      await page.evaluate(() => {const doc = globalThis.document; doc.dispatchEvent(new doc.defaultView.Event('visibilitychange'));});
      await page.locator('.import-job-card.stage-published').waitFor({state: 'attached'});
      assert.ok(jobFetches > beforeVisibility, 'Returning to a visible Library must refresh terminal job snapshots');
    }
    if (scenario === 'superseded-publication-refresh') {
      await publicationStarted;
      await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')));
      await focusStarted;
      const obsoleteResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/documents');
      releasePublication(); await obsoleteResponse; await page.waitForTimeout(100);
      assert.equal(await shelf.locator('.book').count(), 0, 'The obsolete publication response must not override its newer request');
      releaseFocus();
    }
    const card = shelf.locator('.book').filter({has: page.locator('.book-title', {hasText: title})});
    await card.waitFor({timeout: 12_000});
    assert.equal(await card.count(), 1, 'A published import must appear once without reloading');
    assert.equal(await shelf.locator('.book').count(), 1);
    assert.ok(documentFetches >= 2, 'Publication must cause a fresh library request');
    if (scenario === 'transient-library-failure') {assert.equal(transientFailures, 1); assert.ok(documentFetches >= 3, 'A transient publication refresh failure must be retried');}
    if (scenario === 'superseded-publication-refresh') {assert.equal(transientFailures, 1); assert.ok(documentFetches >= 4, 'A discarded publication refresh followed by a failed newer request must still retry');}
    if (scenario === 'late-initial-library-response') {
      assert.ok(releaseInitial, 'The first library response must be held for the race case');
      const staleResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/documents');
      releaseInitial(); await staleResponse;
      await page.waitForTimeout(300);
      assert.equal(await card.count(), 1, 'A delayed stale response must not replace the freshly published library');
    }
    // The job tray may still finish its first post-submit request. Wait for that
    // terminal state before checking two full normal polling intervals for loops.
    await page.locator('.import-job-card.stage-published').waitFor({state: 'attached'});
    await page.waitForTimeout(300);
    const stableCounts = {documentFetches, jobFetches, groupFetches};
    await page.waitForTimeout(5400);
    assert.deepEqual({documentFetches, jobFetches, groupFetches}, stableCounts, 'Stable published jobs must not trigger a polling or library-refresh loop');
    assert.equal(await card.count(), 1); assert.equal(await shelf.locator('.book').count(), 1);
    assert.equal(navigations, 1, 'The article must appear without reloading or leaving Library');
    assert.equal(page.url(), address + '/'); assert.equal(created, 1);
    const screenshot = join(directory, `${scenario}.png`); await page.screenshot({path: screenshot});
    results.push({scenario, ...stableCounts, transientFailures, cards: 1, navigations, screenshot});
    await context.close(); page = undefined;
  }
  assert.deepEqual(errors, []); assert.deepEqual(unexpectedRequests, []);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM documents').get().count, 0, 'Browser fixtures must never persist articles');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM import_jobs').get().count, 0, 'Browser fixtures must never start import jobs');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM model_runs').get().count, 0);
  console.log(JSON.stringify({ok: true, directory, providerRunsCreated: 0, results}));
} catch (error) {
  await page?.screenshot({path: join(directory, 'import-library-refresh-failure.png')}).catch(() => {});
  console.error(JSON.stringify({directory, errors, unexpectedRequests, results})); throw error;
} finally {await browser?.close(); await app.close(); db.close();}
