const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { armTetherFolder, waitForTetherPhoto } = require('./tether.cjs');

const original = Buffer.from([0xff, 0xd8, 0x75, 0x20, 0xff, 0xd9]);
const options = {
  maximum: 100,
  timeoutMs: 3000,
  pollMs: 12,
  verify: (data) => assert.deepEqual(data, original),
};

async function testFolder(context) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'booth-tether-'));
  context.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

test('Sony Remote waits for a complete new JPEG and returns its exact bytes', async (context) => {
  const folder = await testFolder(context);
  await fs.writeFile(path.join(folder, 'DSC00001.JPG'), original);
  const armed = await armTetherFolder(folder);
  assert.equal(armed.existing.size, 1);
  const candidate = path.join(folder, 'DSC00002.JPG');
  await fs.writeFile(path.join(folder, 'DSC00002.ARW'), original);
  await fs.writeFile(candidate, original.subarray(0, -2));
  const pending = waitForTetherPhoto(armed, options);
  await delay(50);
  await fs.appendFile(candidate, original.subarray(-2));
  assert.deepEqual(await pending, original);
});

test('Sony Remote can cancel the wait and ignores files already present when armed again', async (context) => {
  const folder = await testFolder(context);
  const controller = new AbortController();
  const armed = await armTetherFolder(folder);
  const pending = waitForTetherPhoto(armed, { ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await fs.writeFile(path.join(folder, 'old.jpeg'), original);
  const rearmed = await armTetherFolder(folder);
  await assert.rejects(waitForTetherPhoto(rearmed, { ...options, timeoutMs: 50 }), /No new JPEG arrived/);
});
