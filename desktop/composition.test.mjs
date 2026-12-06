import assert from "node:assert/strict";
import test from "node:test";

import { cropAfterDrag, defaultCrop, jpegBytes, localPhotoDelta, makeTestPage, migrateSlotToPaper, paperDimensions, PAPER_SIZES, pngBytes, renderPage, sourcePpi } from "./composition.mjs";

function recordingCanvas() {
  const drawings = [];
  const clips = [];
  const transforms = [];
  const context = {
    fillRect() {},
    save() {},
    restore() {},
    beginPath() {},
    rect(...bounds) { clips.push(bounds); },
    clip() {},
    drawImage(image, ...bounds) { drawings.push({ image, bounds }); },
    translate(...arguments_) { transforms.push(["translate", ...arguments_]); },
    rotate(angle) { transforms.push(["rotate", angle]); },
    scale(...arguments_) { transforms.push(["scale", ...arguments_]); },
    strokeRect() {},
    fillText() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  };
  return { width: 0, height: 0, drawings, clips, transforms, getContext: () => context };
}

test("renders real A4 dimensions at 300 dpi and orients portrait and landscape", () => {
  const a4 = PAPER_SIZES.find(size => size.name === "A4");
  const canvas = recordingCanvas();
  const landscape = { paper: a4, orientation: "Landscape" };
  assert.deepEqual(paperDimensions(landscape), { width: a4.height, height: a4.width });
  let layout = renderPage(canvas, { template: landscape });
  assert.equal(layout.width, 3508);
  assert.equal(layout.height, 2480);
  const portrait = { ...landscape, orientation: "Portrait" };
  layout = renderPage(canvas, { template: portrait, previewLimit: 800 });
  assert.equal(layout.width, 566);
  assert.equal(layout.height, 800);
  assert.deepEqual(makeTestPage(canvas, paperDimensions(landscape)), { width: 3508, height: 2480 });
  assert.throws(() => paperDimensions({ paper: { width: 0, height: 144 } }), /between 1 and 24 inches/);
});

test("scales slots to fitted artwork and clips a photo before drawing front artwork", () => {
  const canvas = recordingCanvas();
  const template = {
    paper: PAPER_SIZES[0],
    orientation: "Portrait",
    frameFit: "Fit",
    slots: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
  };
  const artwork = { naturalWidth: 800, naturalHeight: 400 };
  const photo = { width: 800, height: 400 };
  const layout = renderPage(canvas, { template, artwork, photos: [photo], previewLimit: 360 });
  assert.deepEqual(layout.slots, [{ x: 60, y: 150, width: 120, height: 60 }]);
  assert.deepEqual(canvas.clips, [[60, 150, 120, 60]]);
  assert.deepEqual(canvas.drawings, [
    { image: photo, bounds: [60, 150, 120, 60] },
    { image: artwork, bounds: [0, 120, 240, 120] },
  ]);

  const behind = recordingCanvas();
  renderPage(behind, { template: { ...template, artworkBehindPhotos: true }, artwork, photos: [photo], previewLimit: 360 });
  assert.equal(behind.drawings[0].image, artwork);
  assert.equal(behind.drawings[1].image, photo);
});

test("dragging preserves a saved Swift crop and converts downward movement to negative panY", () => {
  const legacy = { zoom: 1, panX: 0.5, panY: 0.5 };
  const opening = { width: 100, height: 100 };
  const source = { width: 200, height: 100 };
  const result = cropAfterDrag(legacy, source, opening, 10, 20);
  assert.deepEqual(result, { zoom: 1, panX: 0.7, panY: -0.4, freePan: true });
  const clamped = cropAfterDrag(defaultCrop(), source, opening, 1000, -1000);
  assert.deepEqual(clamped, { zoom: 1, panX: 1, panY: 1, freePan: true });
});

test("migrating a legacy Fill slot preserves its projected position and negative bleed", () => {
  const template = { paper: PAPER_SIZES[0], orientation: "Portrait", frameFit: "Fill" };
  const art = { width: 400, height: 400 };
  const original = { id: "legacy", x: 0.125, y: 0.25, width: 0.25, height: 0.25, zoom: 2 };
  const migrated = migrateSlotToPaper(original, art, paperDimensions(template), template.frameFit);
  assert.deepEqual(migrated, {
    id: "legacy", x: -0.0625, y: 0.25, width: 0.375, height: 0.25, zoom: 2, positionSpace: "paper",
  });
  for (const previewLimit of [501, undefined]) {
    const legacyPage = renderPage(recordingCanvas(), { template: { ...template, slots: [original] }, artwork: art, previewLimit });
    const freePage = renderPage(recordingCanvas(), { template: { ...template, slots: [migrated] }, artwork: art, previewLimit });
    assert.deepEqual(freePage.slots, legacyPage.slots);
  }
});

test("paper slots rotate around their centers, flip only their own content, and respect layer overrides", () => {
  const art = { width: 100, height: 100 };
  const under = { width: 60, height: 40 };
  const inheritedFront = { width: 40, height: 50 };
  const rotatedFront = { width: 45, height: 60 };
  const original = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
  const free = {
    positionSpace: "paper", x: -0.25, y: 0.25, width: 0.75, height: 0.5,
    rotation: 90, flipX: true, flipY: true, aboveArtwork: true,
  };
  const template = {
    paper: PAPER_SIZES[0], artworkBehindPhotos: true,
    slots: [original, { ...original, aboveArtwork: false }, free],
  };
  const canvas = recordingCanvas();
  const result = renderPage(canvas, { template, artwork: art, photos: [inheritedFront, under, rotatedFront], previewLimit: 360 });
  assert.deepEqual(canvas.drawings.map(({ image }) => image), [under, art, inheritedFront, rotatedFront]);
  assert.deepEqual(result.slots[2], { x: -60, y: 90, width: 180, height: 180, rotation: 90 });
  assert.deepEqual(canvas.transforms, [["translate", 30, 180], ["rotate", Math.PI / 2], ["scale", -1, -1]]);
  assert.deepEqual(canvas.clips[2], [-90, -90, 180, 180]);
});

test("undoes clockwise rotation and flips before converting a visible drag to local crop", () => {
  const actual = localPhotoDelta({ x: 8, y: 30 }, { rotation: 90, flipX: true });
  assert.ok(Math.abs(actual.x + 30) < 1e-8);
  assert.ok(Math.abs(actual.y + 8) < 1e-8);
});

const soi = [0xff, 0xd8];
const jpegApp1 = [0xff, 0xe1, 0x00, 0x04, 0x11, 0x22];
const eoi = [0xff, 0xd9];
const jfifHeader = [
  0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x01, 0x00, 0x60, 0x00, 0x60, 0x00, 0x00,
];
const density300 = [...jfifHeader.slice(0, 12), 0x01, 0x2c, 0x01, 0x2c, 0x00, 0x00];

function jpegCanvas(bytes) {
  return {
    toBlob(callback, type) {
      assert.equal(type, "image/jpeg");
      callback(new Blob([Uint8Array.from(bytes)], { type }));
    },
  };
}

test("sets existing JPEG density to 300 dpi without altering other metadata", async () => {
  const data = await jpegBytes(jpegCanvas([...soi, ...jpegApp1, ...jfifHeader, ...eoi]));
  assert.deepEqual([...new Uint8Array(data)], [...soi, ...jpegApp1, ...density300, ...eoi]);
});

test("inserts a JFIF density marker into a JPEG that has none", async () => {
  const data = await jpegBytes(jpegCanvas([...soi, ...jpegApp1, ...eoi]));
  assert.deepEqual([...new Uint8Array(data)], [...soi, ...density300, ...jpegApp1, ...eoi]);
});

test("the effective source resolution follows the filled opening and crop zoom", () => {
  const a4 = PAPER_SIZES.find(size => size.name === "A4");
  const a4Landscape = paperDimensions({ paper: a4, orientation: "Landscape" });
  const capture = { width: 1920, height: 1080 };
  const landscapePpi = sourcePpi(a4Landscape, capture);
  assert.equal(Math.round(landscapePpi), 131);
  assert.equal(sourcePpi(a4Landscape, capture, 2), landscapePpi / 2);
  assert.equal(sourcePpi({ width: 432, height: 288 }, { naturalWidth: 1800, naturalHeight: 1200 }), 300);
  assert.equal(sourcePpi({ width: 0, height: 288 }, capture), null);
  assert.equal(sourcePpi(a4Landscape, null), null);
});

test("exports the original PNG blob bytes for both canvas APIs", async () => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDUkAAAAASUVORK5CYII=", "base64",
  );
  const blob = new Blob([bytes], { type: "image/png" });
  const domCanvas = {
    toBlob(callback, type) {
      assert.equal(type, "image/png");
      callback(blob);
    },
  };
  const offscreen = {
    async convertToBlob({ type }) {
      assert.equal(type, "image/png");
      return blob;
    },
  };
  assert.deepEqual(Buffer.from(await pngBytes(domCanvas)), bytes);
  assert.deepEqual(Buffer.from(await pngBytes(offscreen)), bytes);
  await assert.rejects(pngBytes({ toBlob(callback) { callback(null); } }), /encoded as PNG/);
  await assert.rejects(pngBytes({ toBlob(callback) { callback(new Blob([Uint8Array.of(...soi, ...eoi)])); } }), /encoded as PNG/);
});
