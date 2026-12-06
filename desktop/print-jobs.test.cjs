'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PhotoLibrary } = require('./library.cjs');
const { PrintJobs, inspectPrintImage, MAX_PRINT_BYTES } = require('./print-jobs.cjs');

// Synthetic JPEG envelope: native decoding is separately enforced by main.cjs.
const PAGE = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 5, 6, 0xff, 0xd9]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPkUbJgYGAAAAHgAGimn4WSAAAAAElFTkSuQmCC', 'base64');
const PAPER = { width: 595.2755905511812, height: 841.8897637795276 };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'booth-print-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const library = new PhotoLibrary(root), event = await library.createEvent('Evening');
  return { root, library, event, jobs: new PrintJobs(library) };
}

test('persists submitted receipts, requested copies, paper and exact snapshots', async (t) => {
  const { root, library, event, jobs } = await fixture(t);
  const requestId = randomUUID();
  let calls = 0;
  const job = await jobs.submit(event.id, PAGE, PAPER, { requestId, kind: 'test', copies: 3, printerName: 'Test Queue' }, async (payload) => {
    calls++;
    assert.equal(payload.copies, 3);
    assert.equal(payload.silent, false);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(job.id, requestId.toUpperCase());
  assert.equal(job.status, 'submitted');
  assert.equal(job.kind, 'test');
  assert.equal(job.copies, 3);
  assert.match(job.title, /Evening/);
  assert.deepEqual(await new PrintJobs(library).list(event.id), [job]);
  assert.deepEqual(await fs.readFile(path.join(root, event.id, 'PrintJobs', job.id, 'Page.jpg')), PAGE);
  const stored = JSON.parse(await fs.readFile(path.join(root, event.id, 'PrintJobs', job.id, 'Job.json'), 'utf8'));
  assert.deepEqual(stored.paper, PAPER);
  assert.equal(stored.status, 'submitted');
  assert.equal(Object.hasOwn(job, 'fingerprint'), false);
});

test('deduplicates concurrent calls and retries after a fresh process instance', async (t) => {
  const { library, event, jobs } = await fixture(t);
  const options = { requestId: randomUUID(), printerName: 'Explicit Queue', copies: 2, silent: true };
  let release, calls = 0;
  const completed = new Promise((resolve) => { release = resolve; });
  const submitter = async () => { calls++; await completed; return true; };
  const first = jobs.submit(event.id, PAGE, PAPER, options, submitter);
  const duplicate = jobs.submit(event.id, PAGE, PAPER, options, submitter);
  release();
  const [a, b] = await Promise.all([first, duplicate]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  const retry = await new PrintJobs(library).submit(event.id, PAGE, PAPER, options, async () => { throw new Error('Must not resubmit.'); });
  assert.deepEqual(retry, a);
});

test('incomplete durable reservations become uncertain and never resubmit', async (t) => {
  const { root, event, jobs } = await fixture(t);
  const requestId = randomUUID().toUpperCase();
  const directory = path.join(root, event.id, 'PrintJobs', requestId);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'Reserved'), '');
  let calls = 0;
  const job = await jobs.submit(event.id, PAGE, PAPER, { requestId }, async () => { calls++; return true; });
  assert.equal(job.status, 'uncertain');
  assert.equal(calls, 0);
  assert.equal((await jobs.list(event.id))[0].status, 'uncertain');
  await assert.rejects(jobs.reprint(event.id, requestId, undefined, async () => true), /uncertain/i);
});

test('submission errors remain durable uncertain attempts without automatic retries', async (t) => {
  const { event, jobs } = await fixture(t), options = { requestId: randomUUID() };
  let calls = 0;
  const submitter = async () => { calls++; throw new Error('Driver stopped responding after receiving data.'); };
  const job = await jobs.submit(event.id, PAGE, PAPER, options, submitter);
  assert.equal(job.status, 'uncertain');
  assert.deepEqual(await jobs.submit(event.id, PAGE, PAPER, options, submitter), job);
  assert.equal(calls, 1);
});

test('a crash after system acceptance but before history completion cannot cause a retry print', async (t) => {
  const { library, event, jobs } = await fixture(t), options = { requestId: randomUUID() };
  const write = library._writeJSON.bind(library);
  library._writeJSON = async (directory, name, value) => {
    if (value.status === 'submitted') throw new Error('Simulated interruption saving the receipt.');
    return write(directory, name, value);
  };
  let calls = 0;
  const receipt = await jobs.submit(event.id, PAGE, PAPER, options, async () => { calls++; return true; });
  assert.equal(receipt.status, 'uncertain');
  const retried = await new PrintJobs(library).submit(event.id, PAGE, PAPER, options, async () => { calls++; return true; });
  assert.equal(retried.status, 'uncertain');
  assert.equal(calls, 1);
});

test('cancelled dialogs are excluded from history and a retry does not reopen them', async (t) => {
  const { event, jobs } = await fixture(t), options = { requestId: randomUUID() };
  let calls = 0;
  assert.equal(await jobs.submit(event.id, PAGE, PAPER, options, async () => { calls++; return null; }), null);
  assert.equal(await jobs.submit(event.id, PAGE, PAPER, options, async () => { calls++; return true; }), null);
  assert.equal(calls, 1);
  assert.deepEqual(await jobs.list(event.id), []);
});

test('reprints use the saved JPEG and copies while requiring a new native-dialog submission', async (t) => {
  const { event, jobs } = await fixture(t);
  const job = await jobs.submit(event.id, PAGE, PAPER, { copies: 4, printerName: 'First Queue' }, async () => true);
  const reprinted = await jobs.reprint(event.id, job.id, 'Second Queue', async (payload) => {
    assert.deepEqual(payload.data, PAGE);
    assert.deepEqual(payload.paper, PAPER);
    assert.equal(payload.copies, 4);
    assert.equal(payload.printerName, 'Second Queue');
    assert.equal(payload.silent, false);
    return { status: 'submitted' };
  });
  assert.notEqual(reprinted.id, job.id);
  assert.equal(reprinted.copies, 4);
  assert.equal((await jobs.list(event.id)).length, 2);
});

test('rejects invalid copies, unstable automatic requests and changed content under the same ID', async (t) => {
  const { event, jobs } = await fixture(t);
  for (const copies of [0, -1, 1.5, '2', 100]) {
    await assert.rejects(jobs.submit(event.id, PAGE, PAPER, { copies }, async () => true), /copies/i);
  }
  await assert.rejects(jobs.submit(event.id, PAGE, PAPER, { silent: true, printerName: 'Queue' }, async () => true), /stable request/i);
  await assert.rejects(jobs.submit(event.id, PAGE, PAPER, { silent: true, requestId: randomUUID() }, async () => true), /named printer/i);
  const options = { requestId: randomUUID(), copies: 1 };
  await jobs.submit(event.id, PAGE, PAPER, options, async () => true);
  await assert.rejects(jobs.submit(event.id, PAGE, PAPER, { ...options, copies: 2 }, async () => true), /different content or settings/i);
  await assert.rejects(jobs.submit(event.id, Buffer.from('not JPEG'), PAPER, {}, async () => true), /jpeg/i);
});

test('does not follow a print-history junction out of its event', async (t) => {
  const { root, event, jobs } = await fixture(t);
  const outside = path.join(root, 'Outside');
  await fs.mkdir(outside);
  try { await fs.symlink(outside, path.join(root, event.id, 'PrintJobs'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'ENOTSUP'].includes(error.code)) { t.skip('Directory links are unavailable.'); return; } throw error; }
  await assert.rejects(jobs.submit(event.id, PAGE, PAPER, {}, async () => true), /links|outside/i);
  assert.deepEqual(await fs.readdir(outside), []);
});

async function nativeRuntime(jobs, outcome = true, onPrepare) {
  const calls = [], windows = [], scripts = [];
  let api;
  class FakeWindow {
    constructor() {
      windows.push(this);
      this.webContents = {
        on() {}, setWindowOpenHandler() {},
        executeJavaScript: async (script) => { scripts.push(script); if (onPrepare) await onPrepare(script, api); },
        print(options, callback) { calls.push(options); callback(outcome, outcome ? '' : 'Print job cancelled'); },
      };
    }
    async loadURL() {}
    isDestroyed() { return false; }
    destroy() {}
  }
  const localRequire = createRequire(path.join(__dirname, 'main.cjs'));
  const electron = {
    app: { whenReady: () => new Promise(() => {}), on() {} },
    BrowserWindow: FakeWindow, protocol: { registerSchemesAsPrivileged() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 2, height: 1 }) }) },
  };
  const context = vm.createContext({
    require: (name) => name === 'electron' ? electron : localRequire(name),
    __dirname, Buffer, ArrayBuffer, Uint8Array, URL, Response, setTimeout, clearTimeout,
    process: { platform: 'win32', env: {} }, jobsFixture: jobs,
  });
  vm.runInContext(await fs.readFile(path.join(__dirname, 'main.cjs'), 'utf8'), context);
  api = vm.runInContext('printJobs = jobsFixture; mainWindow = {}; ({printPage, printerDetails, handlers, serve})', context);
  return { ...api, calls, windows, scripts };
}

test('native integration opens human dialogs with copies and only sends silent requests to installed named printers', async (t) => {
  const { event, jobs } = await fixture(t), native = await nativeRuntime(jobs);
  const sender = { getPrintersAsync: async () => [{ name: 'Installed Queue', options: {} }] };
  const human = await native.printPage(sender, PAGE, PAPER, 'Installed Queue', { eventId: event.id, copies: 3 });
  assert.equal(human.status, 'submitted');
  assert.equal(native.calls[0].silent, false);
  assert.equal(native.calls[0].copies, 3);
  assert.equal(native.calls[0].deviceName, 'Installed Queue');
  const requestId = randomUUID(), options = { eventId: event.id, copies: 2, silent: true, requestId };
  await native.printPage(sender, PAGE, PAPER, 'Installed Queue', options);
  await native.printPage(sender, PAGE, PAPER, 'Installed Queue', options);
  assert.equal(native.calls.length, 2);
  assert.equal(native.calls[1].silent, true);
  await assert.rejects(native.printPage(sender, PAGE, PAPER, '', { ...options, requestId: randomUUID() }), /named printer/i);
  const unavailable = await native.printPage(sender, PAGE, PAPER, 'Removed Queue', { ...options, requestId: randomUUID() });
  assert.equal(unavailable.status, 'uncertain');
  assert.equal(native.calls.length, 2);
});

test('native integration preserves cancellation and never invents printer paper support', async (t) => {
  const { event, jobs } = await fixture(t), native = await nativeRuntime(jobs, false);
  const sender = { getPrintersAsync: async () => [{ name: 'Installed Queue', options: { 'media-default': 'iso_a4_210x297mm' } }] };
  assert.equal(await native.printPage(sender, PAGE, PAPER, '', { eventId: event.id }), null);
  assert.deepEqual(await jobs.list(event.id), []);
  assert.equal((await native.printerDetails(sender, 'Installed Queue', PAPER)).paperStatus, 'unknown');
  sender.getPrintersAsync = async () => [{ name: 'Installed Queue', options: { 'media-supported': 'iso_a4_210x297mm,na_letter_8.5x11in' } }];
  assert.equal((await native.printerDetails(sender, 'Installed Queue', PAPER)).paperStatus, 'verified');
  assert.equal((await native.printerDetails(sender, 'Installed Queue', { width: 288, height: 432 })).paperStatus, 'mismatch');
});

test('lossless PNG snapshots and reprints preserve exact bytes and use format-specific files', async (t) => {
  const { root, event, jobs } = await fixture(t);
  assert.deepEqual(inspectPrintImage(PNG), { format: 'png', mimeType: 'image/png', filename: 'Page.png' });
  const job = await jobs.submit(event.id, PNG, PAPER, { copies: 2 }, async ({ data }) => {
    assert.deepEqual(data, PNG);
    return true;
  });
  const folder = path.join(root, event.id, 'PrintJobs', job.id);
  assert.deepEqual(await fs.readFile(path.join(folder, 'Page.png')), PNG);
  await assert.rejects(fs.stat(path.join(folder, 'Page.jpg')), { code: 'ENOENT' });
  assert.equal(JSON.parse(await fs.readFile(path.join(folder, 'Job.json'), 'utf8')).imageFormat, 'png');
  const reprinted = await jobs.reprint(event.id, job.id, '', async ({ data, copies }) => {
    assert.deepEqual(data, PNG);
    assert.equal(copies, 2);
    return true;
  });
  assert.deepEqual(await fs.readFile(path.join(root, event.id, 'PrintJobs', reprinted.id, 'Page.png')), PNG);
});

test('legacy JPEG jobs without format fields retain original fingerprints, snapshots and retry behavior', async (t) => {
  const { root, event, jobs } = await fixture(t);
  const options = { requestId: randomUUID(), copies: 1, printerName: 'Queue' };
  const job = await jobs.submit(event.id, PAGE, PAPER, options, async () => true);
  const file = path.join(root, event.id, 'PrintJobs', job.id, 'Job.json');
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  const fingerprint = createHash('sha256').update(PAGE).update(JSON.stringify({ paper: PAPER, copies: 1, kind: 'layout', printerName: 'Queue', silent: false })).digest('hex');
  assert.equal(stored.fingerprint, fingerprint);
  delete stored.imageFormat;
  const legacy = JSON.stringify(stored);
  await fs.writeFile(file, legacy);
  const retried = await jobs.submit(event.id, PAGE, PAPER, options, async () => { throw new Error('Must not print a duplicate.'); });
  assert.equal(retried.id, job.id);
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
  const reprinted = await jobs.reprint(event.id, job.id, '', async ({ data }) => { assert.deepEqual(data, PAGE); return true; });
  assert.deepEqual(await fs.readFile(path.join(root, event.id, 'PrintJobs', reprinted.id, 'Page.jpg')), PAGE);
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
});

test('PNG validation rejects corruption and enforces the print-only payload bound', () => {
  assert.equal(MAX_PRINT_BYTES, 160 * 1024 * 1024);
  const broken = Buffer.from(PNG); broken[45] ^= 1;
  assert.throws(() => inspectPrintImage(broken), /corrupt/i);
  assert.throws(() => inspectPrintImage(PNG.subarray(0, PNG.length - 1)), /truncated|ending/i);
  assert.throws(() => inspectPrintImage(new Uint8Array(MAX_PRINT_BYTES + 1)), /160 MiB/i);
});

test('native PNG printing serves an ephemeral no-store lossless image and revokes its token', async (t) => {
  const { root, event, jobs } = await fixture(t);
  let source;
  const native = await nativeRuntime(jobs, true, async (script, api) => {
    source = JSON.parse(script.slice('window.preparePage('.length, -1));
    assert.match(source, /^booth:\/\/app\/print-image\/[a-f\d-]{36}$/i);
    const response = await api.serve({ url: source, method: 'GET' });
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  });
  const sender = { getPrintersAsync: async () => [] };
  const bytes = PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
  const job = await native.handlers().printPage({ sender }, bytes, PAPER, '', { eventId: event.id });
  assert.equal(job.status, 'submitted');
  assert.equal((await native.serve({ url: source, method: 'GET' })).status, 404);
  assert.equal(native.scripts[0].includes('base64'), false);
  assert.deepEqual(await fs.readFile(path.join(root, event.id, 'PrintJobs', job.id, 'Page.png')), PNG);
});

test('a print-window preparation failure revokes its image token without invoking the printer', async (t) => {
  const { event, jobs } = await fixture(t);
  let source;
  const native = await nativeRuntime(jobs, true, async (script) => {
    source = JSON.parse(script.slice('window.preparePage('.length, -1));
    throw new Error('Simulated print-window image preparation failure.');
  });
  const result = await native.handlers().printPage({ sender: { getPrintersAsync: async () => [] } },
    PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength), PAPER, '', { eventId: event.id });
  assert.equal(result.status, 'uncertain');
  assert.equal(native.calls.length, 0);
  assert.equal((await native.serve({ url: source, method: 'GET' })).status, 404);
});
