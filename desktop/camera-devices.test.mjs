import assert from "node:assert/strict";
import test from "node:test";
import { chooseVideoDevice, listVideoDevices, videoConstraints } from "./camera-devices.mjs";

const video = (deviceId, label) => ({ kind: "videoinput", deviceId, label, groupId: "ignored" });
const forbiddenStream = () => assert.fail("An unrequested camera stream was opened.");

test("lists selectable video ids and retains the best label for duplicates", async () => {
  const mediaDevices = {
    enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "microphone", label: "Microphone" },
      video("", ""),
      video("camera-a", ""),
      video("camera-b", "Integrated Camera"),
      video("camera-a", " Sony ZV-E10M2 "),
      video("camera-a", "same device"),
    ],
    getUserMedia: forbiddenStream,
  };

  assert.deepEqual(await listVideoDevices(mediaDevices), {
    devices: [
      { deviceId: "camera-a", label: "Sony ZV-E10M2" },
      { deviceId: "camera-b", label: "Integrated Camera" },
    ],
    limited: true,
  });
});

test("keeps passive empty lists and already labeled refreshes from opening the camera", async () => {
  const mediaDevices = {
    enumerateDevices: async () => [],
    getUserMedia: forbiddenStream,
  };
  assert.deepEqual(await listVideoDevices(mediaDevices), { devices: [], limited: false });

  mediaDevices.enumerateDevices = async () => [video("camera-a", "Integrated Camera")];
  assert.deepEqual(await listVideoDevices(mediaDevices, { requestAccess: true }), {
    devices: [{ deviceId: "camera-a", label: "Integrated Camera" }],
    limited: false,
  });
});

test("allows one explicit refresh after an empty enumeration and preserves a still-redacted result", async () => {
  let attempts = 0;
  let open = false;
  const mediaDevices = {
    enumerateDevices: async () => open ? [video("camera-a", "")] : [],
    async getUserMedia() {
      attempts++;
      open = true;
      return { getTracks: () => [{ stop: () => { open = false; } }] };
    },
  };
  assert.deepEqual(await listVideoDevices(mediaDevices, { requestAccess: true }), {
    devices: [{ deviceId: "camera-a", label: "" }],
    limited: true,
  });
  assert.equal(attempts, 1);
  assert.equal(open, false);
});

test("uses a video-only temporary stream to discover redacted labels on request", async () => {
  let opened = false;
  const mediaDevices = {
    enumerateDevices: async () => opened
      ? [video("camera-a", "Integrated Camera"), video("camera-b", "ZV-E10M2")]
      : [video("", "")],
    async getUserMedia(constraints) {
      assert.equal(constraints.audio, false);
      assert.deepEqual(constraints.video, {
        width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 5 },
      });
      opened = true;
      return { getTracks: () => [{ stop: () => { opened = false; } }] };
    },
  };

  assert.deepEqual(await listVideoDevices(mediaDevices), { devices: [], limited: true });
  assert.equal(opened, false);
  assert.deepEqual(await listVideoDevices(mediaDevices, { requestAccess: true }), {
    devices: [
      { deviceId: "camera-a", label: "Integrated Camera" },
      { deviceId: "camera-b", label: "ZV-E10M2" },
    ],
    limited: false,
  });
  assert.equal(opened, false);
});

test("stops the temporary tracks and retains the actual enumeration error", async () => {
  const error = new Error("Camera discovery failed");
  let requested = false;
  let stopped = 0;
  const mediaDevices = {
    async enumerateDevices() {
      if (requested) throw error;
      return [video("camera-a", "")];
    },
    async getUserMedia() {
      requested = true;
      return {
        getTracks: () => [{ stop: () => { stopped++; } }, { stop: () => { stopped++; } }],
      };
    },
  };
  await assert.rejects(listVideoDevices(mediaDevices, { requestAccess: true }), error);
  assert.equal(stopped, 2);
});

test("propagates permission and missing-camera errors without retrying access", async () => {
  for (const [before, error] of [
    [[video("", "")], new DOMException("Camera was denied", "NotAllowedError")],
    [[], new DOMException("No camera is connected", "NotFoundError")],
  ]) {
    let attempts = 0;
    const mediaDevices = {
      enumerateDevices: async () => before,
      getUserMedia: async () => { attempts++; throw error; },
    };
    await assert.rejects(listVideoDevices(mediaDevices, { requestAccess: true }), error);
    assert.equal(attempts, 1);
  }
});

const builtIn = { deviceId: "built-in", label: "Integrated Camera" };
const sony = { deviceId: "sony", label: "Sony ZV-E10M2" };
const replacement = { deviceId: "replacement", label: "USB Camera by Another Manufacturer" };
const virtual = { deviceId: "virtual", label: "OBS Virtual Camera" };
const infrared = { deviceId: "infrared", label: "Integrated IR Camera" };

test("honors explicit selection even when a different physical camera arrived", () => {
  assert.deepEqual(chooseVideoDevice([builtIn, virtual, replacement], {
    explicitDeviceId: virtual.deviceId,
    activeDeviceId: builtIn.deviceId,
    previousDeviceIds: [builtIn.deviceId, virtual.deviceId],
  }), { deviceId: virtual.deviceId, reason: "explicit" });
});

test("auto-switches to a newly attached camera without a manufacturer allowlist", () => {
  assert.deepEqual(chooseVideoDevice([builtIn, virtual, replacement], {
    activeDeviceId: builtIn.deviceId,
    previousDeviceIds: new Set([builtIn.deviceId]),
    savedDeviceId: builtIn.deviceId,
  }), { deviceId: replacement.deviceId, reason: "newly-connected" });
});

test("keeps an active camera when a list is redacted or reports only a new virtual input", () => {
  assert.deepEqual(chooseVideoDevice([], { activeDeviceId: sony.deviceId, limited: true }), {
    deviceId: sony.deviceId, reason: "limited",
  });
  assert.deepEqual(chooseVideoDevice([builtIn, virtual], {
    activeDeviceId: builtIn.deviceId, previousDeviceIds: [builtIn.deviceId],
  }), { deviceId: builtIn.deviceId, reason: "active" });
});

test("prefers a known Sony at startup and otherwise respects a usable saved camera", () => {
  assert.deepEqual(chooseVideoDevice([builtIn, sony], { savedDeviceId: builtIn.deviceId }), {
    deviceId: sony.deviceId, reason: "preferred",
  });
  assert.deepEqual(chooseVideoDevice([builtIn, replacement], { savedDeviceId: replacement.deviceId }), {
    deviceId: replacement.deviceId, reason: "saved",
  });
  assert.deepEqual(chooseVideoDevice([builtIn, replacement], { savedDeviceId: builtIn.deviceId }), {
    deviceId: replacement.deviceId, reason: "preferred",
  });
});

test("falls back to a real camera after disconnect and offers IR or virtual devices if alone", () => {
  assert.deepEqual(chooseVideoDevice([infrared, virtual, builtIn], {
    activeDeviceId: sony.deviceId,
    previousDeviceIds: [infrared.deviceId, virtual.deviceId, builtIn.deviceId, sony.deviceId],
    savedDeviceId: virtual.deviceId,
  }), { deviceId: builtIn.deviceId, reason: "default" });
  assert.deepEqual(chooseVideoDevice([virtual], { savedDeviceId: virtual.deviceId }), {
    deviceId: virtual.deviceId, reason: "saved",
  });
  assert.deepEqual(chooseVideoDevice([], { activeDeviceId: sony.deviceId }), {
    deviceId: "", reason: "none",
  });
});

test("asks for native high-resolution video and permits a more flexible frame-rate retry", () => {
  assert.deepEqual(videoConstraints(sony.deviceId), {
    audio: false,
    video: {
      deviceId: { exact: sony.deviceId },
      width: { ideal: 3840 }, height: { ideal: 2160 },
      frameRate: { min: 24, ideal: 30 }, resizeMode: { ideal: "none" },
    },
  });
  const retry = videoConstraints("", { requireSmooth: false });
  assert.equal(retry.audio, false);
  assert.deepEqual(retry.video.frameRate, { ideal: 30 });
  assert.equal(retry.video.deviceId, undefined);
  assert.deepEqual(retry.video.width, { ideal: 3840 });
});
