import assert from "node:assert/strict";
import test from "node:test";
import { captureCameraPhoto, probeStillCapture } from "./camera-quality.mjs";

const video = { videoWidth: 1920, videoHeight: 1080 };
const preview = { width: 1920, height: 1080 };
const track = { readyState: "live" };

function jpegHeader(width, height) {
  // SOI, baseline picture header, and EOI. These tests inspect the JPEG header;
  // actual browser image decoding is exercised by the native image path.
  return Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0, 11, 8,
    height >> 8, height & 0xff, width >> 8, width & 0xff,
    1, 1, 0x11, 0, 0xff, 0xd9);
}

function fakeCanvas() {
  const calls = [];
  const canvas = {
    getContext: (kind) => {
      assert.equal(kind, "2d");
      return {
        translate: (...args) => calls.push(["translate", ...args]),
        scale: (...args) => calls.push(["scale", ...args]),
        drawImage: (...args) => calls.push(["drawImage", ...args]),
      };
    },
    toBlob: (callback, mime, quality) => {
      assert.equal(mime, "image/jpeg");
      assert.equal(quality, 1);
      callback(new Blob([jpegHeader(canvas.width, canvas.height)], { type: mime }));
    },
  };
  return { calls, createCanvas: () => canvas };
}

test("probes the distinct still mode on the existing video track", async () => {
  class StillCapture {
    constructor(value) { assert.equal(value, track); }
    async getPhotoCapabilities() {
      return { imageWidth: { max: 6192 }, imageHeight: { max: 4128 } };
    }
  }
  const still = await probeStillCapture(track, preview, { ImageCaptureType: StillCapture });
  assert.ok(still.capture instanceof StillCapture);
  assert.equal(still.width, 6192);
  assert.equal(still.height, 4128);
});

test("ignores absent, equally sized, ended, and stalled still capabilities", async () => {
  class VideoOnly {
    async getPhotoCapabilities() {
      return { imageWidth: { max: 1920 }, imageHeight: { max: 1080 } };
    }
  }
  class Stalled {
    getPhotoCapabilities() { return new Promise(() => {}); }
  }
  assert.equal(await probeStillCapture(track, preview, { ImageCaptureType: null }), null);
  assert.equal(await probeStillCapture(track, preview, { ImageCaptureType: VideoOnly }), null);
  assert.equal(await probeStillCapture({ readyState: "ended" }, preview, { ImageCaptureType: VideoOnly }), null);
  assert.equal(await probeStillCapture(track, preview, { ImageCaptureType: Stalled, timeoutMs: 0 }), null);
});

test("requests advertised dimensions and preserves the native JPEG at its actual size", async () => {
  const jpeg = jpegHeader(6000, 4000);
  const still = {
    width: 6192, height: 4128,
    capture: {
      takePhoto: async (options) => {
        assert.deepEqual(options, { imageWidth: 6192, imageHeight: 4128 });
        return new Blob([jpeg], { type: "image/jpeg" });
      },
    },
  };
  const unexpected = () => assert.fail("Native JPEG bytes should not be decoded or re-encoded.");
  const photo = await captureCameraPhoto({ video, still, createCanvas: unexpected, decodeImage: unexpected });
  assert.deepEqual(new Uint8Array(photo.bytes), jpeg);
  assert.deepEqual({ width: photo.width, height: photo.height, source: photo.source }, {
    width: 6000, height: 4000, source: "still",
  });
});

test("captures a flash exposure even when the still mode is the same size as preview", async () => {
  const jpeg = jpegHeader(1920, 1080);
  class FlashCamera {
    async getPhotoCapabilities() {
      return { imageWidth: { max: 1920 }, imageHeight: { max: 1080 }, fillLightMode: ["off", "flash"] };
    }
    async takePhoto(options) {
      assert.deepEqual(options, { imageWidth: 1920, imageHeight: 1080, fillLightMode: "flash" });
      return new Blob([jpeg], { type: "image/jpeg" });
    }
  }
  const still = await probeStillCapture(track, preview, { ImageCaptureType: FlashCamera });
  assert.deepEqual(still.fillLightModes, ["off", "flash"]);
  const photo = await captureCameraPhoto({ video, still, fillLightMode: "flash" });
  assert.equal(photo.source, "still");
  assert.deepEqual(new Uint8Array(photo.bytes), jpeg);
});

test("reports an unsuccessful flash exposure without substituting a video frame", async () => {
  const neverCanvas = () => assert.fail("A video frame cannot replace a requested flash exposure.");
  const still = {
    fillLightModes: ["auto", "flash"],
    capture: { takePhoto: async () => { throw new Error("Flash is not ready"); } },
  };
  await assert.rejects(captureCameraPhoto({ video, still, fillLightMode: "auto", createCanvas: neverCanvas }), /could not take a flash photo/);
  await assert.rejects(captureCameraPhoto({ video, fillLightMode: "flash", createCanvas: neverCanvas }), /does not expose/);
});

test("falls back to a highest quality JPEG at the active video dimensions", async () => {
  const cases = [
    null,
    { width: 6192, height: 4128, capture: { takePhoto: async () => { throw new Error("Driver unavailable"); } } },
    { width: 6192, height: 4128, capture: { takePhoto: async () => new Blob([jpegHeader(640, 480)]) } },
  ];
  for (const still of cases) {
    const { createCanvas, calls } = fakeCanvas();
    const photo = await captureCameraPhoto({ video, still, createCanvas });
    assert.equal(photo.source, "video");
    assert.equal(photo.width, video.videoWidth);
    assert.equal(photo.height, video.videoHeight);
    assert.deepEqual(calls, [["drawImage", video, 0, 0]]);
  }
});

test("mirrors the native still after decoding it at its original resolution", async () => {
  const blob = new Blob([jpegHeader(4032, 3024)], { type: "image/jpeg" });
  const still = { width: 4032, height: 3024, capture: { takePhoto: async () => blob } };
  let closed = false;
  const decoded = { width: 4032, height: 3024, close: () => { closed = true; } };
  const { createCanvas, calls } = fakeCanvas();
  const photo = await captureCameraPhoto({
    video, still, mirror: true, createCanvas,
    decodeImage: async (source) => { assert.equal(source, blob); return decoded; },
  });
  assert.equal(photo.source, "still");
  assert.deepEqual([photo.width, photo.height], [4032, 3024]);
  assert.deepEqual(calls, [["translate", 4032, 0], ["scale", -1, 1], ["drawImage", decoded, 0, 0]]);
  assert.equal(closed, true);
});

test("encodes a non-JPEG still without shrinking it", async () => {
  const blob = new Blob([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)], { type: "image/png" });
  const still = { width: 4000, height: 3000, capture: { takePhoto: async () => blob } };
  const decoded = { width: 4000, height: 3000 };
  const { createCanvas, calls } = fakeCanvas();
  const photo = await captureCameraPhoto({ video, still, createCanvas, decodeImage: async () => decoded });
  assert.equal(photo.source, "still");
  assert.deepEqual([photo.width, photo.height], [4000, 3000]);
  assert.deepEqual(calls, [["drawImage", decoded, 0, 0]]);
});

test("does not overlap a timed-out hardware exposure or save after losing the camera", async () => {
  let attempts = 0;
  const capture = { takePhoto: () => { attempts++; return new Promise(() => {}); } };
  const still = { width: 4000, height: 3000, capture };
  const { createCanvas } = fakeCanvas();
  assert.equal((await captureCameraPhoto({ video, still, createCanvas, timeoutMs: 0 })).source, "video");
  assert.equal((await captureCameraPhoto({ video, still, createCanvas, timeoutMs: 0 })).source, "video");
  assert.equal(attempts, 1);
  await assert.rejects(captureCameraPhoto({ video, createCanvas, isCameraAvailable: () => false }), /disconnected/);
});
