'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { PhotoLibrary } = require('./library.cjs');

// Generated two-pixel images; no camera or personal photos are used.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDx2iiiu04z/9k=', 'base64');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPkUbJgYGAAAAHgAGimn4WSAAAAAElFTkSuQmCC', 'base64');
const DEFAULT = { paper: { width: 288, height: 432 }, orientation: 'Portrait', frameFit: 'Fit', zoom: 1, panX: 0, panY: 0 };

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'event-booth-library-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'Library');
  return { temporary, root, library: new PhotoLibrary(root) };
}

test('creates Swift-compatible events and sorts, renames and reopens them', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('  Event 10  ');
  await library.createEvent('Event 2');
  assert.match(event.id, /^[A-F\d]{8}(?:-[A-F\d]{4}){3}-[A-F\d]{12}$/);
  assert.deepEqual(event.template, DEFAULT);
  assert.ok((await fs.stat(path.join(root, event.id, 'Originals'))).isDirectory());
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, event.id, 'Event.json'), 'utf8')), event);
  assert.deepEqual((await library.listEvents()).map((item) => item.name), ['Event 2', 'Event 10']);
  const renamed = await library.renameEvent(event.id.toLowerCase(), 'Evening');
  assert.equal(renamed.name, 'Evening');
  const reopened = await new PhotoLibrary(root).getEvent(event.id);
  assert.deepEqual(reopened, { event: renamed, shots: [], retainedShots: [], draft: { assignments: {}, crops: {} } });
  await assert.rejects(library.createEvent(' '), /event name/i);
});

test('reads Swift alternating UUID-key dictionaries and writes them back in Swift form', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Swift import');
  const slot = randomUUID().toUpperCase(), photo = 'Photo-2026-12-06-Test.jpg';
  const swift = {
    assignments: [slot, photo],
    crops: [slot, { [photo]: { zoom: 2.5, panX: -0.25, panY: 0.75, freePan: true } }],
  };
  await fs.writeFile(path.join(root, event.id, 'PageDraft.json'), JSON.stringify(swift));
  const expected = {
    assignments: { [slot]: photo },
    crops: { [slot]: { [photo]: { zoom: 2.5, panX: -0.25, panY: 0.75, freePan: true } } },
  };
  assert.deepEqual((await library.getEvent(event.id)).draft, expected);
  assert.deepEqual(await library.saveDraft(event.id, expected), expected);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8')), swift);
  await library.saveDraft(event.id, { assignments: {}, crops: {} });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8')), { assignments: [], crops: [] });
});

test('preserves Swift template fields, old crop semantics, and prior artwork', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Templates');
  const first = await library.importArtwork(event.id, PNG);
  const second = await library.importArtwork(event.id, JPEG);
  const slot = randomUUID().toUpperCase();
  const value = {
    ...DEFAULT, paper: { width: 210 * 72 / 25.4, height: 297 * 72 / 25.4 },
    orientation: 'Landscape', frameFit: 'Fill', frame: second, frameLabel: 'Poster.jpg',
    freePan: true, artworkBehindPhotos: true,
    slots: [{ id: slot, x: 0.15, y: 0.2, width: 0.4, height: 0.3, zoom: 0.01, panX: 1, panY: -1 }],
  };
  assert.deepEqual((await library.saveTemplate(event.id, value)).template, value);
  assert.deepEqual((await library.getEvent(event.id)).event.template, value);
  assert.deepEqual(await fs.readFile(await library.artworkPath(event.id, first)), PNG);
  assert.deepEqual(await fs.readFile(await library.artworkPath(event.id, second)), JPEG);
  assert.equal(Object.hasOwn(value.slots[0], 'freePan'), false);
  assert.equal(Object.hasOwn((await library.getEvent(event.id)).event.template.slots[0], 'freePan'), false);
  const before = await fs.readFile(path.join(root, event.id, 'Event.json'), 'utf8');
  await assert.rejects(library.saveTemplate(event.id, { ...value, paper: { width: 0, height: 100 } }), /paper width/i);
  await assert.rejects(library.saveTemplate(event.id, { ...value, frame: '../outside.png' }), /filename/i);
  assert.equal(await fs.readFile(path.join(root, event.id, 'Event.json'), 'utf8'), before);
});

test('stores JPEG originals without conversion and returns portable shot metadata', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Camera');
  const shot = await library.savePhoto(event.id, new Uint8Array(JPEG));
  assert.match(shot.id, /^Photo-.*\.jpg$/);
  assert.equal(shot.name, path.parse(shot.id).name);
  assert.ok(Number.isFinite(Date.parse(shot.taken)));
  const file = await library.photoPath(event.id, shot.id);
  assert.equal(path.dirname(file), await fs.realpath(path.join(root, event.id, 'Originals')));
  assert.deepEqual(await fs.readFile(file), JPEG);
  assert.equal((await library.getEvent(event.id)).shots[0].id, shot.id);
  await assert.rejects(library.savePhoto(event.id, PNG), /jpeg/i);
  await assert.rejects(library.savePhoto(event.id, JPEG.subarray(0, JPEG.length - 2)), /jpeg/i);
  await assert.rejects(library.savePhoto(event.id, Buffer.from([0xff, 0xd8, 0xff, 0xd9])), /jpeg/i);
  await assert.rejects(library.importArtwork(event.id, Buffer.from('not an image')), /png|jpeg/i);
  const corrupt = Buffer.from(PNG); corrupt[45] ^= 1;
  await assert.rejects(library.importArtwork(event.id, corrupt), /corrupt/i);
  await assert.rejects(library.savePhoto(event.id, Buffer.alloc(64 * 1024 * 1024 + 1)), /64 MiB/);
  assert.equal((await library.getEvent(event.id)).shots.length, 1);
});

test('rejects traversal, Windows alternate streams and mismatched manifests', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Paths');
  for (const id of ['../other', '/absolute', '', 'not-a-uuid']) {
    await assert.rejects(library.getEvent(id), /id/i);
  }
  for (const photo of ['../outside.jpg', 'sub/photo.jpg', 'sub\\photo.jpg', 'C:\\outside.jpg', 'photo.jpg:stream', 'CON.jpg']) {
    await assert.rejects(library.photoPath(event.id, photo), /filename/i);
    await assert.rejects(library.artworkPath(event.id, photo), /filename/i);
  }
  await fs.writeFile(path.join(root, event.id, 'Event.json'), JSON.stringify({ ...event, id: randomUUID() }));
  await assert.rejects(library.getEvent(event.id), /does not match/i);
  await assert.rejects(library.listEvents(), /does not match/i);
});

test('does not follow event or Originals junctions outside the library', async (t) => {
  const { root, temporary, library } = await fixture(t);
  const event = await library.createEvent('Links');
  const outside = path.join(temporary, 'Outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'outside.jpg'), JPEG);
  const linkId = randomUUID().toUpperCase();
  try { await fs.symlink(outside, path.join(root, linkId), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'ENOTSUP'].includes(error.code)) { t.skip('Filesystem does not permit directory links.'); return; } throw error; }
  await assert.rejects(library.getEvent(linkId), /links|outside/i);
  await fs.rmdir(path.join(root, event.id, 'Originals'));
  await fs.symlink(outside, path.join(root, event.id, 'Originals'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(library.photoPath(event.id, 'outside.jpg'), /links|outside/i);
  await assert.rejects(library.savePhoto(event.id, JPEG), /links|outside/i);
  assert.deepEqual(await fs.readdir(outside), ['outside.jpg']);
});

test('serializes simultaneous manifest changes without losing template or name', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Before');
  const updated = { ...DEFAULT, zoom: 3, panX: 0.5 };
  await Promise.all([library.renameEvent(event.id, 'After'), library.saveTemplate(event.id, updated)]);
  const current = (await library.getEvent(event.id)).event;
  assert.equal(current.name, 'After');
  assert.deepEqual(current.template, updated);
  assert.deepEqual((await fs.readdir(path.join(root, event.id))).sort(), ['Event.json', 'Originals']);
});

test('validates persisted drafts without replacing the previous valid draft', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Draft validation'), slot = randomUUID().toUpperCase();
  await library.saveDraft(event.id, { assignments: { [slot]: 'one.jpg' }, crops: {} });
  const before = await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8');
  await assert.rejects(library.saveDraft(event.id, { assignments: [slot], crops: [] }), /assignments/i);
  await assert.rejects(library.saveDraft(event.id, { assignments: [slot, 'one.jpg', slot.toLowerCase(), 'two.jpg'] }), /duplicate/i);
  await assert.rejects(library.saveDraft(event.id, { crops: { [slot]: { 'one.jpg': { zoom: 101 } } } }), /zoom/i);
  await assert.rejects(library.saveDraft(event.id, { assignments: { [slot]: '../private.jpg' } }), /filename/i);
  assert.equal(await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8'), before);
});

test('captures persist provenance and favorites across library reopen without changing originals', async (t) => {
  const { root, library } = await fixture(t);
  const event = await library.createEvent('Favorites'), shot = await library.savePhoto(event.id, JPEG, { source: 'captured' });
  assert.equal(shot.source, 'captured');
  assert.equal(shot.favorite, false);
  const favorite = await library.setFavorite(event.id, shot.id, true);
  assert.equal(favorite.favorite, true);
  assert.equal(favorite.source, 'captured');
  const reloaded = (await new PhotoLibrary(root).getEvent(event.id)).shots;
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].favorite, true);
  assert.deepEqual(await fs.readFile(await library.photoPath(event.id, shot.id)), JPEG);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, event.id, 'PhotoMetadata.json'), 'utf8')), {
    photos: { [shot.id]: { source: 'captured', favorite: true } },
  });
  await library.setFavorite(event.id, shot.id, false);
  assert.equal((await library.getEvent(event.id)).shots[0].favorite, false);
  await assert.rejects(fs.stat(path.join(root, event.id, '.PhotoMetadata.lock')), { code: 'ENOENT' });
});

test('known imports stay out of the gallery but retained draft assignments can still resolve originals', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Capture gallery');
  const captured = await library.savePhoto(event.id, JPEG, { source: 'captured' });
  const imported = await library.savePhoto(event.id, JPEG, { source: 'imported' });
  let state = await library.getEvent(event.id);
  assert.deepEqual(state.shots.map(({ id }) => id), [captured.id]);
  assert.deepEqual(state.retainedShots, []);
  const slot = randomUUID().toUpperCase();
  const page = { assignments: { [slot]: imported.id }, crops: { [slot]: { [imported.id]: { zoom: 2, panX: 0, panY: 0 } } } };
  await library.saveDraft(event.id, page);
  const before = await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8');
  state = await library.getEvent(event.id);
  assert.deepEqual(state.shots.map(({ id }) => id), [captured.id]);
  assert.equal(state.retainedShots[0].id, imported.id);
  assert.equal(state.retainedShots[0].source, 'imported');
  assert.deepEqual(state.draft, page);
  assert.deepEqual(await fs.readFile(await library.photoPath(event.id, imported.id)), JPEG);
  await assert.rejects(library.photoPath(event.id, imported.id, { galleryOnly: true }), /outside the capture gallery/i);
  await assert.rejects(library.setFavorite(event.id, imported.id, true), /only captured/i);
  let removed = false;
  await assert.rejects(library.trashPhoto(event.id, imported.id, async () => { removed = true; }), /retained/i);
  assert.equal(removed, false);
  assert.equal(await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8'), before);
});

test('legacy originals remain explicitly assumed captures without guessing or rewriting data', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Legacy');
  const file = path.join(root, event.id, 'Originals', 'Old-photo.jpg');
  await fs.writeFile(file, JPEG);
  const slot = randomUUID().toUpperCase();
  await library.saveDraft(event.id, { assignments: { [slot]: 'Old-photo.jpg' }, crops: {} });
  const page = await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8');
  const legacy = (await library.getEvent(event.id)).shots[0];
  assert.equal(legacy.source, 'legacy-assumed-capture');
  assert.equal(legacy.favorite, false);
  await assert.rejects(fs.stat(path.join(root, event.id, 'PhotoMetadata.json')), { code: 'ENOENT' });
  await library.setFavorite(event.id, legacy.id, true);
  const metadata = JSON.parse(await fs.readFile(path.join(root, event.id, 'PhotoMetadata.json'), 'utf8'));
  assert.equal(metadata.photos[legacy.id].source, 'legacy-assumed-capture');
  assert.equal((await library.getEvent(event.id)).shots[0].favorite, true);
  assert.deepEqual(await fs.readFile(file), JPEG);
  assert.equal(await fs.readFile(path.join(root, event.id, 'PageDraft.json'), 'utf8'), page);
});

test('metadata updates from separate processes preserve each other', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Concurrent favorites');
  const first = await library.savePhoto(event.id, JPEG), second = await library.savePhoto(event.id, JPEG);
  const child = `
    const [root, eventId, photoId, modulePath] = process.argv.slice(1);
    const { PhotoLibrary } = require(modulePath);
    const library = new PhotoLibrary(root), write = library._writeJSON.bind(library);
    library._writeJSON = async (...args) => {
      if (args[1] === 'PhotoMetadata.json') await new Promise(resolve => setTimeout(resolve, 80));
      return write(...args);
    };
    library.setFavorite(eventId, photoId, true).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const run = promisify(execFile), modulePath = path.join(__dirname, 'library.cjs');
  await Promise.all([first, second].map((shot) => run(process.execPath, ['-e', child, root, event.id, shot.id, modulePath], { timeout: 10000 })));
  assert.deepEqual((await library.getEvent(event.id)).shots.map(({ favorite }) => favorite), [true, true]);
});

test('favorite changes serialize with system-trash delegation and cannot resurrect a removed original', async (t) => {
  const { temporary, library } = await fixture(t), event = await library.createEvent('Delete race');
  const shot = await library.savePhoto(event.id, JPEG);
  let started, release;
  const ready = new Promise((resolve) => { started = resolve; }), gate = new Promise((resolve) => { release = resolve; });
  const trashed = path.join(temporary, 'Trashed.jpg');
  const removal = library.trashPhoto(event.id, shot.id, async (file) => { started(); await gate; await fs.rename(file, trashed); });
  await ready;
  const favorite = assert.rejects(library.setFavorite(event.id, shot.id, true), { code: 'ENOENT' });
  release();
  await Promise.all([removal, favorite]);
  assert.deepEqual((await library.getEvent(event.id)).shots, []);
  assert.deepEqual(await fs.readFile(trashed), JPEG);
  await assert.rejects(library.photoPath(event.id, shot.id), { code: 'ENOENT' });
});

test('favorites reject traversal and nonboolean state without creating photo metadata', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Favorite validation');
  for (const name of ['../outside.jpg', 'sub\\photo.jpg', 'C:\\private.jpg', 'photo.jpg:stream']) {
    await assert.rejects(library.setFavorite(event.id, name, true), /filename/i);
  }
  await assert.rejects(library.setFavorite(event.id, 'Missing.jpg', true), { code: 'ENOENT' });
  await assert.rejects(library.setFavorite(event.id, 'Missing.jpg', 'true'), /true or false/i);
  await assert.rejects(fs.stat(path.join(root, event.id, 'PhotoMetadata.json')), { code: 'ENOENT' });
});

test('failed metadata writes preserve prior favorites and cannot expose an import as an unknown capture', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Atomic metadata');
  const shot = await library.savePhoto(event.id, JPEG);
  await library.setFavorite(event.id, shot.id, true);
  const write = library._writeJSON.bind(library);
  library._writeJSON = async (directory, name, value) => {
    if (name === 'PhotoMetadata.json') throw new Error('Simulated metadata write interruption.');
    return write(directory, name, value);
  };
  await assert.rejects(library.setFavorite(event.id, shot.id, false), /interruption/i);
  await assert.rejects(library.savePhoto(event.id, JPEG, { source: 'imported' }), /interruption/i);
  assert.equal((await library.getEvent(event.id)).shots.length, 1);
  assert.equal((await library.getEvent(event.id)).shots[0].favorite, true);
  assert.equal((await fs.readdir(path.join(root, event.id, 'Originals'))).length, 1);
  await assert.rejects(fs.stat(path.join(root, event.id, '.PhotoMetadata.lock')), { code: 'ENOENT' });
});

test('system-trash failure preserves the original and its favorite metadata', async (t) => {
  const { library } = await fixture(t), event = await library.createEvent('Trash failure');
  const shot = await library.savePhoto(event.id, JPEG);
  await library.setFavorite(event.id, shot.id, true);
  await assert.rejects(library.trashPhoto(event.id, shot.id, async () => {}), /still present/i);
  assert.equal((await library.getEvent(event.id)).shots[0].favorite, true);
  assert.deepEqual(await fs.readFile(await library.photoPath(event.id, shot.id)), JPEG);
});

test('paper-space placement transforms roundtrip while legacy placement and omitted layering stay unchanged', async (t) => {
  const { root, library } = await fixture(t), event = await library.createEvent('Placement');
  const legacy = { id: randomUUID().toUpperCase(), x: 0.15, y: 0.15, width: 0.7, height: 0.7, zoom: 1, panX: 0, panY: 0 };
  const free = { ...legacy, id: randomUUID().toUpperCase(), positionSpace: 'paper', x: -0.4, y: 1.25, width: 1.7, height: 2.5,
    rotation: -125.5, flipX: true, flipY: false, aboveArtwork: false };
  const converted = { ...legacy, id: randomUUID().toUpperCase(), positionSpace: 'paper' };
  const updated = { ...DEFAULT, slots: [legacy, free, converted] };
  await library.saveTemplate(event.id, updated);
  const reopened = (await new PhotoLibrary(root).getEvent(event.id)).event.template;
  assert.deepEqual(reopened, updated);
  assert.equal(Object.hasOwn(reopened.slots[0], 'positionSpace'), false);
  assert.equal(Object.hasOwn(reopened.slots[0], 'aboveArtwork'), false);
  assert.equal(Object.hasOwn(reopened.slots[2], 'aboveArtwork'), false);
  assert.equal(reopened.slots[1].aboveArtwork, false);
  for (const invalid of [{ rotation: 181 }, { flipX: 'true' }, { aboveArtwork: 1 }, { positionSpace: 'canvas' }, { x: -2.01 }, { width: 3.01 }]) {
    await assert.rejects(library.saveTemplate(event.id, { ...DEFAULT, slots: [{ ...free, ...invalid }] }), /invalid/i);
  }
  await assert.rejects(library.saveTemplate(event.id, { ...DEFAULT, slots: [{ ...legacy, x: -0.1 }] }), /slot left/i);
  await assert.rejects(library.saveTemplate(event.id, { ...DEFAULT, slots: [{ ...legacy, width: 1.1 }] }), /slot width/i);
  assert.deepEqual((await library.getEvent(event.id)).event.template, updated);
});
