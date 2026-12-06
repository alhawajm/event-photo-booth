const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function jpegNames(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && /\.jpe?g$/i.test(entry.name)).map((entry) => entry.name);
}

function sameFile(first, second) {
  return first.ino === second.ino && first.dev === second.dev && first.size === second.size && first.mtimeMs === second.mtimeMs;
}

async function inspectPhoto(file, previous, rejected, maximum) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > maximum) return { stat };
  if (!previous || !sameFile(previous, stat)) return { stat };
  if (rejected && sameFile(rejected, stat)) return { stat };
  const handle = await fs.open(file, 'r');
  try {
    if (!sameFile(stat, await handle.stat())) return { stat };
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== data.length || !sameFile(stat, await handle.stat()) || !sameFile(stat, await fs.lstat(file))) return { stat };
    if (data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) return { stat };
    return { stat, data };
  } finally {
    await handle.close();
  }
}

async function armTetherFolder(folder) {
  const directory = await fs.realpath(folder);
  const existing = new Set(await jpegNames(directory));
  return { directory, existing };
}

async function waitForTetherPhoto({ directory, existing }, {
  signal, verify, maximum, timeoutMs = 60000, pollMs = 250,
}) {
  const started = Date.now();
  let previous = new Map();
  const rejected = new Map();
  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const observed = new Map();
    for (const name of await jpegNames(directory)) {
      if (existing.has(name)) continue;
      const file = path.join(directory, name);
      const candidate = await inspectPhoto(file, previous.get(name), rejected.get(name), maximum).catch((error) => {
        if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return null;
        throw error;
      });
      if (!candidate) continue;
      observed.set(name, candidate.stat);
      if (!candidate.data) continue;
      try {
        verify(candidate.data);
      } catch {
        rejected.set(name, candidate.stat);
        continue;
      }
      signal?.throwIfAborted();
      return candidate.data;
    }
    previous = observed;
    await delay(pollMs, undefined, { signal });
  }
  throw new Error('No new JPEG arrived. Check the save folder in Sony Imaging Edge Remote, then try again.');
}

module.exports = { armTetherFolder, waitForTetherPhoto };
