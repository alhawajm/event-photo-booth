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
