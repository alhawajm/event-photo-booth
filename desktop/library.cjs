'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { inflateSync } = require('node:zlib');
const { hostname } = require('node:os');

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PIXELS = 64 * 1024 * 1024;
const EVENT_LOCKS = new Map();
const PHOTO_SOURCES = new Set(['captured', 'imported', 'legacy-assumed-capture']);
const DEFAULT_TEMPLATE = {
  paper: { width: 288, height: 432 }, orientation: 'Portrait', frameFit: 'Fit',
  zoom: 1, panX: 0, panY: 0,
};

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function uuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid event or slot ID.');
  return value.toUpperCase();
}

function text(value, label, maximum = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value.trim();
}

function filename(value, artwork = false) {
  const extension = artwork ? /\.(png|jpe?g)$/i : /\.jpe?g$/i;
  if (typeof value !== 'string' || value.length > 240 || !extension.test(value) ||
      /[<>:"/\\|?*\x00-\x1f\x7f]/.test(value) || /[. ]$/.test(value) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new Error(`Invalid ${artwork ? 'artwork' : 'photo'} filename.`);
  }
  return value;
}

function number(value, fallback, minimum, maximum, label) {
  value = value === undefined ? fallback : value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function crop(value) {
  record(value, 'photo crop');
  const result = {
    zoom: number(value.zoom, 1, 0.01, 100, 'zoom'),
    panX: number(value.panX, 0, -1, 1, 'horizontal pan'),
    panY: number(value.panY, 0, -1, 1, 'vertical pan'),
  };
  if (value.freePan != null) {
    if (typeof value.freePan !== 'boolean') throw new Error('Invalid free pan setting.');
    result.freePan = value.freePan;
  }
  return result;
}

function template(value) {
  record(value, 'event template');
  const paper = value.paper === undefined ? DEFAULT_TEMPLATE.paper : record(value.paper, 'paper size');
  const result = {
    paper: {
      width: number(paper.width, 288, 72, 1728, 'paper width'),
      height: number(paper.height, 432, 72, 1728, 'paper height'),
    },
    orientation: value.orientation ?? 'Portrait',
    frameFit: value.frameFit ?? 'Fit',
    ...crop(value),
  };
  if (!['Portrait', 'Landscape'].includes(result.orientation) || !['Fit', 'Fill'].includes(result.frameFit)) {
    throw new Error('Invalid template orientation or artwork fit.');
  }
  if (value.frame != null) result.frame = filename(value.frame, true);
  if (value.frameLabel != null) result.frameLabel = text(value.frameLabel, 'artwork label', 240);
  if (value.artworkBehindPhotos != null) {
    if (typeof value.artworkBehindPhotos !== 'boolean') throw new Error('Invalid artwork order.');
    result.artworkBehindPhotos = value.artworkBehindPhotos;
  }
  if (value.slots != null) {
    if (!Array.isArray(value.slots) || value.slots.length > 64) throw new Error('Invalid photo slots.');
    const ids = new Set();
    result.slots = value.slots.map((slot) => {
      record(slot, 'photo slot');
      const id = uuid(slot.id);
      if (ids.has(id)) throw new Error('Duplicate photo slot ID.');
      ids.add(id);
      if (slot.positionSpace != null && !['paper', 'artwork'].includes(slot.positionSpace)) throw new Error('Invalid slot position space.');
      const paperPosition = slot.positionSpace === 'paper';
      const saved = {
        id,
        x: number(slot.x, 0.15, paperPosition ? -2 : 0, paperPosition ? 2 : 1, 'slot left'),
        y: number(slot.y, 0.15, paperPosition ? -2 : 0, paperPosition ? 2 : 1, 'slot top'),
        width: number(slot.width, 0.7, 0.001, paperPosition ? 3 : 1, 'slot width'),
        height: number(slot.height, 0.7, 0.001, paperPosition ? 3 : 1, 'slot height'),
        ...crop(slot),
      };
      if (slot.positionSpace != null) saved.positionSpace = slot.positionSpace;
      if (slot.rotation != null) saved.rotation = number(slot.rotation, 0, -180, 180, 'slot rotation');
      for (const property of ['flipX', 'flipY', 'aboveArtwork']) {
        if (slot[property] != null) {
          if (typeof slot[property] !== 'boolean') throw new Error(`Invalid slot ${property}.`);
          saved[property] = slot[property];
        }
      }
      return saved;
    });
  }
  return result;
}

function uuidEntries(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value)) return Object.entries(record(value, label));
  if (value.length % 2 || value.length > 20000) throw new Error(`Invalid ${label}.`);
  return Array.from({ length: value.length / 2 }, (_, i) => [value[i * 2], value[i * 2 + 1]]);
}

function draft(value) {
  record(value, 'page draft');
  const result = { assignments: {}, crops: {} };
  for (const [key, photo] of uuidEntries(value.assignments, 'slot assignments')) {
    const id = uuid(key);
    if (Object.hasOwn(result.assignments, id)) throw new Error('Duplicate slot assignment.');
    result.assignments[id] = filename(photo);
  }
  for (const [key, photos] of uuidEntries(value.crops, 'placement crops')) {
    const id = uuid(key);
    if (Object.hasOwn(result.crops, id)) throw new Error('Duplicate placement crop.');
    result.crops[id] = {};
    for (const [photo, value] of Object.entries(record(photos, 'photo crops'))) {
      result.crops[id][filename(photo)] = crop(value);
    }
  }
  return result;
}

function photoMetadata(value) {
  const photos = record(record(value, 'photo metadata').photos, 'photo metadata entries');
  const result = { photos: {} };
  for (const [name, metadata] of Object.entries(photos)) {
    filename(name);
    record(metadata, 'photo metadata entry');
    if (!PHOTO_SOURCES.has(metadata.source) || typeof metadata.favorite !== 'boolean') throw new Error('Invalid photo metadata entry.');
    result.photos[name] = { source: metadata.source, favorite: metadata.favorite };
  }
  return result;
}

function shotRecord(name, info, metadata) {
  return {
    id: name, name: path.parse(name).name,
    taken: (info.birthtimeMs > 0 ? info.birthtime : info.mtime).toISOString(),
    source: metadata?.source ?? 'legacy-assumed-capture', favorite: metadata?.favorite ?? false,
  };
}

function bytes(value) {
  if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)) throw new Error('Image bytes are required.');
  if (!value.byteLength || value.byteLength > MAX_IMAGE_BYTES) throw new Error('Image must be between 1 byte and 64 MiB.');
  return Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
}

function dimensions(width, height) {
  if (!width || !height || width > 32768 || height > 32768 || width * height > MAX_PIXELS) {
    throw new Error('Image dimensions are too large or invalid.');
  }
}

// Check JPEG framing and dimensions before it reaches an image decoder. Electron
// also decodes incoming images at the IPC boundary; this is not an entropy decoder.
function validateJPEG(data) {
  if (data.length < 16 || data.readUInt16BE(0) !== 0xffd8) throw new Error('The camera must return a JPEG image.');
  let offset = 2, frame = false, scan = false, entropy = false;
  while (offset < data.length) {
    if (data[offset++] !== 0xff) throw new Error('Invalid JPEG image.');
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === 0xd9) {
      if (frame && scan && entropy && offset === data.length) return;
      throw new Error('Incomplete JPEG image.');
    }
    if (!marker || marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7 || offset + 2 > data.length) {
      throw new Error('Invalid JPEG marker.');
    }
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) throw new Error('Truncated JPEG image.');
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || length !== 8 + 3 * data[offset + 7]) throw new Error('Invalid JPEG frame.');
      dimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3));
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || length < 8 || length !== 6 + 2 * data[offset + 2]) throw new Error('Invalid JPEG scan.');
      scan = true;
      offset += length;
      while (offset < data.length) {
        if (data[offset] !== 0xff) { entropy = true; offset++; continue; }
        if (data[offset + 1] === 0 || data[offset + 1] >= 0xd0 && data[offset + 1] <= 0xd7) {
          entropy = true; offset += 2; continue;
        }
        break;
      }
    } else offset += length;
  }
  throw new Error('Truncated JPEG image.');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}

function validatePNG(data) {
  if (data.length < 57 || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error('Choose a PNG or JPEG design.');
  }
  let offset = 8, header, ended = false, palette = false, afterData = false;
  const compressed = [];
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset), end = offset + 12 + length;
    if (end > data.length) throw new Error('Truncated PNG image.');
    const type = data.toString('ascii', offset + 4, offset + 8);
    const chunk = data.subarray(offset + 8, end - 4);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)) {
      throw new Error('Corrupt PNG image.');
    }
    if (!header && type !== 'IHDR') throw new Error('Invalid PNG header.');
    if (type === 'IHDR') {
      if (header || length !== 13) throw new Error('Invalid PNG header.');
      header = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8], color: chunk[9], interlace: chunk[12] };
      dimensions(header.width, header.height);
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[header.color]?.includes(header.depth) || chunk[10] || chunk[11] || header.interlace > 1) {
        throw new Error('Unsupported PNG format.');
      }
    } else if (type === 'PLTE') {
      if (palette || compressed.length || !length || length > 768 || length % 3) throw new Error('Invalid PNG palette.');
      palette = true;
    } else if (type === 'IDAT') {
      if (afterData || header.color === 3 && !palette) throw new Error('Invalid PNG image data.');
      compressed.push(chunk);
    } else if (type === 'IEND') {
      if (length || !compressed.length || end !== data.length) throw new Error('Invalid PNG ending.');
      ended = true; break;
    } else {
      if (compressed.length) afterData = true;
      if (type[0] === type[0].toUpperCase()) throw new Error('Unsupported PNG chunk.');
    }
    offset = end;
  }
  if (!ended) throw new Error('Truncated PNG image.');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.color];
  const passes = header.interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const rows = passes.map(([x, y, dx, dy]) => {
    const width = Math.max(0, Math.ceil((header.width - x) / dx));
    const height = Math.max(0, Math.ceil((header.height - y) / dy));
    return [Math.ceil(width * channels * header.depth / 8) + 1, width ? height : 0];
  });
  const expected = rows.reduce((sum, [length, height]) => sum + length * height, 0);
  if (expected > 256 * 1024 * 1024) throw new Error('Decoded artwork is too large.');
  let raw;
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected + 1 }); }
  catch { throw new Error('Corrupt PNG image data.'); }
  if (raw.length !== expected) throw new Error('Invalid PNG image dimensions.');
  offset = 0;
  for (const [length, height] of rows) for (let y = 0; y < height; y++, offset += length) {
    if (raw[offset] > 4) throw new Error('Invalid PNG image filter.');
  }
}

class PhotoLibrary {
  constructor(root) {
    if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('Choose a library folder.');
    this.root = path.resolve(root);
    this._locks = EVENT_LOCKS;
  }

  async _root() {
    await fs.mkdir(this.root, { recursive: true });
    return fs.realpath(this.root);
  }

  async _directory(parent, name, create = false) {
    const target = path.join(parent, name);
    if (create) {
      try { await fs.mkdir(target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = await fs.lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Library directories cannot be links.');
    const actual = await fs.realpath(target), relative = path.relative(parent, actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
      throw new Error('Library path is outside its expected folder.');
    }
    return actual;
  }

  async _eventDirectory(id) {
    id = uuid(id);
    const root = await this._root();
    // Swift writes uppercase UUIDs; also accept existing lowercase folder names.
    const matches = (await fs.readdir(root)).filter((name) => name.toUpperCase() === id);
    if (matches.length > 1) throw new Error('Duplicate event folders.');
    if (!matches.length) throw new Error('Event not found.');
    return this._directory(root, matches[0]);
  }

  async _file(directory, name, maximum = MAX_IMAGE_BYTES) {
    const target = path.join(directory, name), info = await fs.lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Library files must be regular files.');
    if (info.size > maximum) throw new Error('Library file is too large.');
    const actual = await fs.realpath(target);
    if (path.relative(directory, path.dirname(actual)) !== '') throw new Error('Library file is outside its event.');
    return { path: actual, info };
  }

  async _json(directory, name) {
    const file = await this._file(directory, name, MAX_JSON_BYTES);
    return JSON.parse(await fs.readFile(file.path, 'utf8'));
  }

  async _atomic(directory, name, data) {
    try { await this._file(directory, name); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temporary = path.join(directory, `.write-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close(); handle = null;
      const current = await fs.realpath(directory);
      if (path.relative(directory, current) !== '' || (await fs.lstat(directory)).isSymbolicLink()) {
        throw new Error('The library folder changed while saving.');
      }
      try { await this._file(directory, name); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await fs.rename(temporary, path.join(directory, name));
    } finally {
      if (handle) await handle.close();
      await fs.unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async _writeJSON(directory, name, value) {
    const data = JSON.stringify(value, null, 2) + '\n';
    if (Buffer.byteLength(data) > MAX_JSON_BYTES) throw new Error('Event data is too large.');
    await this._atomic(directory, name, data);
  }

  async _load(id) {
    const directory = await this._eventDirectory(id);
    const value = record(await this._json(directory, 'Event.json'), 'event manifest');
    if (uuid(value.id) !== uuid(id)) throw new Error('An event folder does not match its manifest.');
    return { directory, event: { id: uuid(value.id), name: text(value.name, 'event name'), template: template(value.template) } };
  }

  async _locked(id, action) {
    const root = await this._root();
    const key = `${process.platform === 'win32' ? root.toLowerCase() : root}/${uuid(id)}`;
    const previous = this._locks.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    this._locks.set(key, pending);
    try { return await pending; }
    finally { if (this._locks.get(key) === pending) this._locks.delete(key); }
  }

  async _photoMetadata(directory) {
    try { return photoMetadata(await this._json(directory, 'PhotoMetadata.json')); }
    catch (error) { if (error.code === 'ENOENT') return { photos: {} }; throw error; }
  }

  async _withPhotoMetadataLock(directory, action) {
    const name = '.PhotoMetadata.lock', target = path.join(directory, name);
    const token = randomUUID(), deadline = Date.now() + 4000;
    for (;;) {
      let handle;
      try { handle = await fs.open(target, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // Recover only our own lock from a process known to have exited on this
        // machine. An unknown or foreign lock is never silently stolen.
        try {
          const file = await this._file(directory, name, 1024);
          const owner = JSON.parse(await fs.readFile(file.path, 'utf8'));
          if (owner.format === 'event-photo-booth-photo-lock' && UUID.test(owner.token) && owner.host === hostname() && Number.isInteger(owner.pid) && owner.pid > 0) {
            let exited = false;
            try { process.kill(owner.pid, 0); } catch (probe) { if (probe.code === 'ESRCH') exited = true; }
            if (exited) {
              const current = await this._json(directory, name);
              if (current.token === owner.token) await fs.unlink(target);
              continue;
            }
          }
        } catch (inspection) {
          if (inspection.code === 'ENOENT') continue;
          if (!(inspection instanceof SyntaxError)) throw inspection;
        }
        if (Date.now() >= deadline) throw new Error('Photo metadata is busy in another app instance. Close it and try again.');
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      try {
        await handle.writeFile(JSON.stringify({ format: 'event-photo-booth-photo-lock', token, pid: process.pid, host: hostname() }));
        await handle.sync();
        await handle.close(); handle = null;
        return await action();
      } finally {
        if (handle) await handle.close();
        const owner = await this._json(directory, name).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        if (owner?.token === token) await fs.unlink(target).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      }
    }
  }

  async listEvents() {
    const root = await this._root(), events = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
      try { events.push((await this._load(entry.name)).event); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return events.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  }

  async createEvent(name) {
    name = text(name, 'event name');
    const root = await this._root(), id = randomUUID().toUpperCase();
    const directory = await this._directory(root, id, true);
    await this._directory(directory, 'Originals', true);
    const event = { id, name, template: structuredClone(DEFAULT_TEMPLATE) };
    await this._writeJSON(directory, 'Event.json', event);
    return event;
  }

  async renameEvent(id, name) {
    name = text(name, 'event name');
    return this._locked(id, async () => {
      const { directory, event } = await this._load(id);
      event.name = name;
      await this._writeJSON(directory, 'Event.json', event);
      return event;
    });
  }

  async saveTemplate(id, value) {
    const updated = template(value);
    return this._locked(id, async () => {
      const { directory, event } = await this._load(id);
      if (updated.frame) await this._file(directory, updated.frame);
      event.template = updated;
      await this._writeJSON(directory, 'Event.json', event);
      return event;
    });
  }

  async getEvent(id) {
    return this._locked(id, async () => {
      const { directory, event } = await this._load(id), files = [];
      let originals;
      try { originals = await this._directory(directory, 'Originals'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (originals) for (const entry of await fs.readdir(originals, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.jpe?g$/i.test(entry.name) || entry.name.startsWith('.')) continue;
        filename(entry.name);
        try { files.push({ name: entry.name, file: await this._file(originals, entry.name) }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      // Provenance is committed before a new original is made visible. Reading
      // metadata after enumeration also avoids misclassifying a concurrent import.
      const metadata = await this._photoMetadata(directory);
      const all = files.map(({ name, file }) => shotRecord(name, file.info, metadata.photos[name]));
      all.sort((a, b) => b.taken.localeCompare(a.taken) || b.name.localeCompare(a.name));
      let page = { assignments: {}, crops: {} };
      try { page = draft(await this._json(directory, 'PageDraft.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const referenced = new Set(Object.values(page.assignments));
      for (const photos of Object.values(page.crops)) for (const name of Object.keys(photos)) referenced.add(name);
      return {
        event, shots: all.filter((shot) => shot.source !== 'imported'), draft: page,
        retainedShots: all.filter((shot) => shot.source === 'imported' && referenced.has(shot.id)),
      };
    });
  }

  async saveDraft(id, value) {
    const updated = draft(value);
    return this._locked(id, async () => {
      const { directory } = await this._load(id);
      await this._writeJSON(directory, 'PageDraft.json', {
        assignments: Object.entries(updated.assignments).flat(),
        crops: Object.entries(updated.crops).flat(),
      });
      return updated;
    });
  }

  async savePhoto(id, value, options = {}) {
    const data = bytes(value);
    validateJPEG(data);
    record(options, 'photo options');
    const source = options.source ?? 'captured';
    if (!['captured', 'imported'].includes(source)) throw new Error('Invalid new photo source.');
    return this._locked(id, async () => {
      const { directory } = await this._load(id);
      return this._withPhotoMetadataLock(directory, async () => {
        const metadata = await this._photoMetadata(directory);
        const originals = await this._directory(directory, 'Originals', true), now = new Date();
        const name = `Photo-${now.toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8).toUpperCase()}.jpg`;
        metadata.photos[name] = { source, favorite: false };
        await this._writeJSON(directory, 'PhotoMetadata.json', metadata);
        await this._atomic(originals, name, data);
        return { id: name, name: path.parse(name).name, taken: now.toISOString(), source, favorite: false };
      });
    });
  }

  async setFavorite(id, photoId, favorite) {
    photoId = filename(photoId);
    if (typeof favorite !== 'boolean') throw new Error('Favorite must be true or false.');
    return this._locked(id, async () => {
      const { directory } = await this._load(id);
      return this._withPhotoMetadataLock(directory, async () => {
        const originals = await this._directory(directory, 'Originals');
        const file = await this._file(originals, photoId), actualName = path.basename(file.path);
        const metadata = await this._photoMetadata(directory);
        const source = metadata.photos[actualName]?.source ?? 'legacy-assumed-capture';
        if (source === 'imported') throw new Error('Only captured photos can be marked as gallery favorites.');
        metadata.photos[actualName] = { source, favorite };
        await this._writeJSON(directory, 'PhotoMetadata.json', metadata);
        await this._file(originals, actualName);
        return shotRecord(actualName, file.info, metadata.photos[actualName]);
      });
    });
  }

  async trashPhoto(id, photoId, moveToTrash) {
    photoId = filename(photoId);
    if (typeof moveToTrash !== 'function') throw new Error('Use the system Trash to remove a photo.');
    return this._locked(id, async () => {
      const { directory } = await this._load(id);
      return this._withPhotoMetadataLock(directory, async () => {
        const originals = await this._directory(directory, 'Originals');
        const file = await this._file(originals, photoId), actualName = path.basename(file.path);
        const metadata = await this._photoMetadata(directory);
        if (metadata.photos[actualName]?.source === 'imported') throw new Error('This imported original is retained for an existing layout.');
        await moveToTrash(file.path);
        try {
          await this._file(originals, actualName);
          throw new Error('The original is still present; the system did not move it to Trash.');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        delete metadata.photos[actualName];
        await this._writeJSON(directory, 'PhotoMetadata.json', metadata);
      });
    });
  }

  async importArtwork(id, value) {
    const data = bytes(value);
    let extension;
    if (data[0] === 0xff && data[1] === 0xd8) { validateJPEG(data); extension = 'jpg'; }
    else { validatePNG(data); extension = 'png'; }
    const { directory } = await this._load(id);
    const name = `Frame-${randomUUID().toUpperCase()}.${extension}`;
    await this._atomic(directory, name, data);
    return name;
  }

  async photoPath(id, photoId, options = {}) {
    photoId = filename(photoId);
    const { directory } = await this._load(id);
    const originals = await this._directory(directory, 'Originals');
    const file = await this._file(originals, photoId);
    if (options.galleryOnly && (await this._photoMetadata(directory)).photos[path.basename(file.path)]?.source === 'imported') {
      throw new Error('This imported original is retained for an existing layout, outside the capture gallery.');
    }
    return file.path;
  }

  async artworkPath(id, name) {
    name = filename(name, true);
    const { directory } = await this._load(id);
    return (await this._file(directory, name)).path;
  }
}

module.exports = { PhotoLibrary };
