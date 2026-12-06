'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { inflateSync } = require('node:zlib');

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const MAX_PRINT_BYTES = 160 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}

function validateCanvasPNG(data) {
  let offset = 8, header, palette = false, afterData = false, ended = false;
  const compressed = [];
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset), end = offset + length + 12;
    if (end > data.length) throw new Error('Truncated print PNG.');
    const type = data.toString('ascii', offset + 4, offset + 8), chunk = data.subarray(offset + 8, end - 4);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)) throw new Error('Corrupt print PNG.');
    if (!header && type !== 'IHDR') throw new Error('Invalid print PNG header.');
    if (type === 'IHDR') {
      if (header || length !== 13) throw new Error('Invalid print PNG header.');
      header = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8], color: chunk[9], interlace: chunk[12] };
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!header.width || !header.height || header.width > 32768 || header.height > 32768 || header.width * header.height > 64 * 1024 * 1024) throw new Error('Print PNG dimensions are too large or invalid.');
      if (!depths[header.color]?.includes(header.depth) || chunk[10] || chunk[11] || header.interlace > 1) throw new Error('Unsupported print PNG format.');
    } else if (type === 'PLTE') {
      if (palette || compressed.length || !length || length > 768 || length % 3) throw new Error('Invalid print PNG palette.');
      palette = true;
    } else if (type === 'IDAT') {
      if (afterData || header.color === 3 && !palette) throw new Error('Invalid print PNG data.');
      compressed.push(chunk);
    } else if (type === 'IEND') {
      if (length || !compressed.length || end !== data.length) throw new Error('Invalid print PNG ending.');
      ended = true; break;
    } else {
      if (compressed.length) afterData = true;
      if (type[0] === type[0].toUpperCase()) throw new Error('Unsupported print PNG chunk.');
    }
    offset = end;
  }
  if (!ended) throw new Error('Truncated print PNG.');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.color];
  const passes = header.interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const rows = passes.map(([x, y, dx, dy]) => {
    const width = Math.max(0, Math.ceil((header.width - x) / dx));
    return [Math.ceil(width * channels * header.depth / 8) + 1, width ? Math.max(0, Math.ceil((header.height - y) / dy)) : 0];
  });
  const expected = rows.reduce((sum, [length, height]) => sum + length * height, 0);
  if (expected > 256 * 1024 * 1024) throw new Error('Decoded print PNG is too large.');
  let raw;
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected + 1 }); }
  catch { throw new Error('Corrupt print PNG image data.'); }
  if (raw.length !== expected) throw new Error('Print PNG raster dimensions do not match its header.');
  offset = 0;
  for (const [length, height] of rows) for (let y = 0; y < height; y++, offset += length) {
    if (raw[offset] > 4) throw new Error('Invalid print PNG filter.');
  }
}

function inspectPrintImage(value) {
  if (!(value instanceof Uint8Array) || value.byteLength < 4 || value.byteLength > MAX_PRINT_BYTES) throw new Error('Print images must be between 4 bytes and 160 MiB.');
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (data[0] === 0xff && data[1] === 0xd8 && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9) {
    const result = { format: 'jpeg', mimeType: 'image/jpeg', filename: 'Page.jpg' };
    return result;
  }
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    validateCanvasPNG(data);
    const result = { format: 'png', mimeType: 'image/png', filename: 'Page.png' };
    return result;
  }
  throw new Error('Print images must be readable PNG or JPEG files.');
}

function id(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid print request or event ID.');
  return value.toUpperCase();
}

function paperSize(paper) {
  if (!paper || ![paper.width, paper.height].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 72 && n <= 1728)) {
    throw new Error('Paper dimensions must be between 1 and 24 inches.');
  }
  return { width: paper.width, height: paper.height };
}

function snapshot(value) {
  if (!(value instanceof Uint8Array) || value.byteLength < 4 || value.byteLength > MAX_PRINT_BYTES) throw new Error('Print images must be between 4 bytes and 160 MiB.');
  const data = Buffer.from(value);
  inspectPrintImage(data);
  return data;
}

function settings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid print settings.');
  const copies = value.copies ?? 1;
  if (!Number.isInteger(copies) || copies < 1 || copies > 99) throw new Error('Choose between 1 and 99 copies.');
  const kind = value.kind ?? 'layout';
  if (!['layout', 'test'].includes(kind)) throw new Error('Invalid print kind.');
  if (value.silent != null && typeof value.silent !== 'boolean') throw new Error('Invalid print mode.');
  const printerName = value.printerName ?? '';
  if (typeof printerName !== 'string' || printerName.length > 512 || /[\x00-\x1f]/.test(printerName)) throw new Error('Invalid printer name.');
  if (value.silent && (!printerName.trim() || !value.requestId)) {
    throw new Error('Automatic printing requires a named printer and a stable request ID.');
  }
  return { copies, kind, printerName, silent: value.silent === true, requestId: id(value.requestId ?? randomUUID()) };
}

function receipt(job) {
  return Object.fromEntries(['id', 'kind', 'title', 'printerName', 'copies', 'submittedAt'].map((key) => [key, job[key]]).concat([
    ['status', job.status === 'submitted' ? 'submitted' : 'uncertain'],
  ]));
}

class PrintJobs {
  constructor(library) {
    this.library = library;
    this.inFlight = new Map();
  }

  async _folder(eventId, create = false) {
    const { directory } = await this.library._load(id(eventId));
    return this.library._directory(directory, 'PrintJobs', create);
  }

  async _request(folder, requestId) {
    return this.library._directory(folder, id(requestId));
  }

  async _read(directory, requestId) {
    try {
      const job = await this.library._json(directory, 'Job.json');
      if (id(job.id) !== id(requestId) || !['pending', 'submitted', 'uncertain', 'cancelled'].includes(job.status)) throw new Error('Invalid print history.');
      if (job.imageFormat != null && !['png', 'jpeg'].includes(job.imageFormat)) throw new Error('Invalid print snapshot format.');
      settings({ ...job, requestId: job.id, silent: false });
      paperSize(job.paper);
      if (typeof job.title !== 'string' || job.title.length > 512 || !Number.isFinite(Date.parse(job.submittedAt))) throw new Error('Invalid print history.');
      return job;
    } catch (error) {
      // An exclusive request directory is itself the durable reservation. A crash
      // before Job.json was finalized must never lead to a duplicate submission.
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      const stat = await fs.lstat(directory);
      return {
        id: id(requestId), kind: 'layout', title: 'Print attempt — status unavailable',
        printerName: '', copies: 1, submittedAt: stat.birthtime.toISOString(), status: 'uncertain',
      };
    }
  }

  async list(eventId) {
    let folder;
    try { folder = await this._folder(eventId); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const jobs = [];
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
      const directory = await this._request(folder, entry.name), job = await this._read(directory, entry.name);
      if (job.status !== 'cancelled') jobs.push(receipt(job));
    }
    return jobs.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id));
  }

  async submit(eventId, image, paper, options, submitter) {
    eventId = id(eventId);
    const data = snapshot(image), page = paperSize(paper), config = settings(options);
    if (typeof submitter !== 'function') throw new Error('A print submission function is required.');
    const fingerprint = createHash('sha256').update(data).update(JSON.stringify({ paper: page, ...config, requestId: undefined })).digest('hex');
    const key = `${eventId}/${config.requestId}`, existing = this.inFlight.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('A print request ID cannot be reused for different content or settings.');
      return existing.promise;
    }
    const imageFormat = data[0] === 0x89 ? 'png' : 'jpeg';
    const promise = this._submit(eventId, data, page, config, fingerprint, submitter, imageFormat);
    this.inFlight.set(key, { fingerprint, promise });
    try { return await promise; }
    finally { if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key); }
  }

  async _submit(eventId, data, paper, config, fingerprint, submitter, imageFormat) {
    const folder = await this._folder(eventId, true);
    let directory;
    try { await fs.mkdir(path.join(folder, config.requestId)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      directory = await this._request(folder, config.requestId);
      const previous = await this._read(directory, config.requestId);
      if (previous.fingerprint && previous.fingerprint !== fingerprint) throw new Error('A print request ID cannot be reused for different content or settings.');
      return previous.status === 'cancelled' ? null : receipt(previous);
    }
    directory = await this._request(folder, config.requestId);
    const marker = await fs.open(path.join(directory, 'Reserved'), 'wx', 0o600);
    try { await marker.writeFile(config.requestId); await marker.sync(); }
    finally { await marker.close(); }
    const { event } = await this.library._load(eventId);
    const job = {
      id: config.requestId, kind: config.kind,
      title: `${config.kind === 'test' ? 'Test print' : 'Layout'} · ${event.name}`,
      printerName: config.printerName, copies: config.copies,
      submittedAt: new Date().toISOString(), status: 'pending', paper, fingerprint, imageFormat,
    };
    await this.library._atomic(directory, imageFormat === 'png' ? 'Page.png' : 'Page.jpg', data);
    await this.library._writeJSON(directory, 'Job.json', job);
    try {
      const result = await submitter({ data, paper, ...config });
      job.status = result === null || result === false || result?.status === 'cancelled' ? 'cancelled'
        : result === true || result?.status === 'submitted' ? 'submitted' : 'uncertain';
    } catch {
      job.status = 'uncertain';
    }
    try { await this.library._writeJSON(directory, 'Job.json', job); }
    catch { return receipt({ ...job, status: 'uncertain' }); }
    return job.status === 'cancelled' ? null : receipt(job);
  }

  async reprint(eventId, jobId, printerName, submitter) {
    const folder = await this._folder(eventId), directory = await this._request(folder, jobId);
    const original = await this._read(directory, jobId);
    if (original.status !== 'submitted') throw new Error('This attempt has an uncertain status. Check the system queue before submitting another print.');
    const format = original.imageFormat ?? 'jpeg';
    const file = await this.library._file(directory, format === 'png' ? 'Page.png' : 'Page.jpg', MAX_PRINT_BYTES);
    const data = await fs.readFile(file.path);
    if (inspectPrintImage(data).format !== format) throw new Error('Saved print snapshot does not match its recorded image format.');
    return this.submit(eventId, data, original.paper, {
      kind: original.kind, copies: original.copies,
      printerName: printerName ?? original.printerName, silent: false,
    }, submitter);
  }
}

module.exports = { PrintJobs, inspectPrintImage, MAX_PRINT_BYTES };
