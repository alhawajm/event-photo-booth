async function readVideoDevices(mediaDevices) {
  const devices = new Map();
  let limited = false;
  for (const entry of await mediaDevices.enumerateDevices()) {
    if (entry.kind !== "videoinput") continue;
    const deviceId = typeof entry.deviceId === "string" ? entry.deviceId : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!deviceId.trim() || !label) limited = true;
    if (!deviceId.trim()) continue;
    if (!devices.has(deviceId) || (!devices.get(deviceId).label && label)) {
      devices.set(deviceId, { deviceId, label });
    }
  }
  return { devices: [...devices.values()], limited };
}

export async function listVideoDevices(mediaDevices, { requestAccess = false } = {}) {
  const first = await readVideoDevices(mediaDevices);
  if (!requestAccess || (!first.limited && first.devices.length > 0)) return first;

  const stream = await mediaDevices.getUserMedia({
    audio: false,
    video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 5 } },
  });
  try {
    return await readVideoDevices(mediaDevices);
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

// These labels affect automatic preference only. Any browser video device can
// still be selected explicitly or used when it is the only option.
const fallbackLabel = /\b(?:ir|infrared|windows hello|virtual|obs camera|manycam|snap camera)\b/i;
const integratedLabel = /\b(?:built[- ]?in|internal|integrated|facetime)\b/i;
const preferredSonyLabel = /\bzv[\s-]?e10(?:[\s-]?(?:m2|ii))?\b/i;

export function chooseVideoDevice(devices, {
  explicitDeviceId = "",
  activeDeviceId = "",
  previousDeviceIds = null,
  savedDeviceId = "",
  limited = false,
} = {}) {
  const deviceById = new Map(devices.map((device) => [device.deviceId, device]));
  const decision = (deviceId, reason) => ({ deviceId, reason });
  if (deviceById.has(explicitDeviceId)) return decision(explicitDeviceId, "explicit");

  // Privacy redaction is not evidence of an unplug or a new camera.
  if (limited && activeDeviceId) return decision(activeDeviceId, "limited");
  if (!devices.length) return decision("", limited ? "limited" : "none");

  const active = deviceById.get(activeDeviceId);
  const normal = devices.filter(({ label }) => !fallbackLabel.test(label));
  if (!limited && activeDeviceId && previousDeviceIds) {
    const previous = new Set(previousDeviceIds);
    if (previous.has(activeDeviceId)) {
      const arrivals = normal.filter(({ deviceId }) => deviceId !== "default" && !previous.has(deviceId));
      const next = arrivals.find(({ label }) => preferredSonyLabel.test(label)) ?? arrivals[0];
      if (next) return decision(next.deviceId, "newly-connected");
    }
  }
  if (active && (normal.includes(active) || !normal.length)) return decision(activeDeviceId, "active");

  const pool = normal.length ? normal : devices;
  const preferred = pool.find(({ label }) => preferredSonyLabel.test(label));
  if (preferred) return decision(preferred.deviceId, "preferred");
  const external = normal.find(({ deviceId, label }) => deviceId !== "default" && label && !integratedLabel.test(label));
  const saved = pool.find(({ deviceId }) => deviceId === savedDeviceId);
  if (saved && (!external || !integratedLabel.test(saved.label))) return decision(saved.deviceId, "saved");
  if (external) return decision(external.deviceId, "preferred");
  return decision(pool[0].deviceId, "default");
}

export function videoConstraints(deviceId, { requireSmooth = true } = {}) {
  const video = {
    width: { ideal: 3840 },
    height: { ideal: 2160 },
    frameRate: requireSmooth ? { min: 24, ideal: 30 } : { ideal: 30 },
    resizeMode: { ideal: "none" },
  };
  if (deviceId) video.deviceId = { exact: deviceId };
  return { audio: false, video };
}
