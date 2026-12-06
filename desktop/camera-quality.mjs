const maxPhotoPixels = 100_000_000;
const nativeRequests = new WeakSet();

function hasPhotoSize({ width, height }) {
  return Number.isInteger(width) && Number.isInteger(height)
    && width > 0 && height > 0 && width * height <= maxPhotoPixels;
}

async function bounded(operation, milliseconds) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The still camera did not respond.")), milliseconds);
    });
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function probeStillCapture(track, previewDimensions, {
  ImageCaptureType = globalThis.ImageCapture,
  timeoutMs = 1200,
} = {}) {
  if (!ImageCaptureType || track?.readyState !== "live" || !hasPhotoSize(previewDimensions ?? {})) return null;
  try {
    const capture = new ImageCaptureType(track);
    const capabilities = await bounded(capture.getPhotoCapabilities(), timeoutMs);
    const size = { width: capabilities?.imageWidth?.max, height: capabilities?.imageHeight?.max };
    const modes = Array.isArray(capabilities?.fillLightMode) ? capabilities.fillLightMode : [];
    const fillLightModes = ["off", "auto", "flash"].filter((mode) => modes.includes(mode));
    const validSize = hasPhotoSize(size);
    const largerStill = validSize && size.width * size.height > previewDimensions.width * previewDimensions.height;
    const canFlash = fillLightModes.some((mode) => mode !== "off");
    if (track.readyState === "live" && (largerStill || canFlash)) {
      return { capture, ...(validSize ? size : {}), fillLightModes };
    }
  } catch {
    // A webcam or driver without a distinct still mode can still take a video snapshot.
  }
  return null;
}

function readJpegSize(data) {
  let offset = 2;
  while (offset + 3 < data.length && data[offset++] === 0xff) {
    while (data[offset] === 0xff) offset += 1;
    const marker = data[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > data.length) break;
    const length = (data[offset] << 8) | data[offset + 1];
    if (length < 2 || offset + length > data.length) break;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (length >= 8 && isFrame) {
      const height = (data[offset + 3] << 8) | data[offset + 4];
      const width = (data[offset + 5] << 8) | data[offset + 6];
      const size = { width, height };
      if (hasPhotoSize(size)) return size;
      break;
    }
    offset += length;
  }
  return null;
}

async function encodeJpeg(image, size, mirror, createCanvas) {
  if (!hasPhotoSize(size)) throw new Error("The camera image dimensions are invalid.");
  const canvas = createCanvas();
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare the camera image.");
  if (mirror) {
    context.translate(size.width, 0);
    context.scale(-1, 1);
  }
  context.drawImage(image, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 1));
  if (!blob?.size) throw new Error("Could not encode the camera image.");
  return { bytes: await blob.arrayBuffer(), ...size };
}

async function readStill(blob, mirror, createCanvas, decodeImage) {
  const bytes = await blob.arrayBuffer();
  const data = new Uint8Array(bytes);
  const jpeg = data[0] === 0xff && data[1] === 0xd8;
  const headerSize = jpeg ? readJpegSize(data) : null;
  if (headerSize && !mirror) return { bytes, ...headerSize };

  const image = await decodeImage(blob);
  try {
    const size = { width: image.width, height: image.height };
    if (!hasPhotoSize(size)) throw new Error("The still camera image dimensions are invalid.");
    if (jpeg && !mirror) return { bytes, ...size };
    return await encodeJpeg(image, size, mirror, createCanvas);
  } finally {
    image.close?.();
  }
}

export async function captureCameraPhoto({
  video,
  still,
  fillLightMode = "",
  mirror = false,
  createCanvas = () => document.createElement("canvas"),
  decodeImage = (blob) => createImageBitmap(blob),
  isCameraAvailable = () => true,
  timeoutMs = 4000,
}) {
  const checkCamera = () => {
    if (!isCameraAvailable()) throw new Error("Capture canceled because the camera disconnected.");
  };
  checkCamera();
  const videoSize = { width: video.videoWidth, height: video.videoHeight };
  if (!hasPhotoSize(videoSize)) throw new Error("Wait for the live preview before capturing.");
  const { capture } = still ?? {};
  const flashRequested = fillLightMode === "auto" || fillLightMode === "flash";
  if (flashRequested && (!capture || !still.fillLightModes?.includes(fillLightMode))) {
    throw new Error("This camera does not expose that flash mode.");
  }
  if (flashRequested && nativeRequests.has(capture)) {
    throw new Error("The camera is still processing a previous exposure. Try again when it is ready.");
  }
  if (capture && !nativeRequests.has(capture)) {
    const options = {};
    if (hasPhotoSize(still)) {
      options.imageWidth = still.width;
      options.imageHeight = still.height;
    }
    if (still.fillLightModes?.includes(fillLightMode)) options.fillLightMode = fillLightMode;
    const operation = Promise.resolve().then(() => capture.takePhoto(options));
    nativeRequests.add(capture);
    const clearRequest = () => nativeRequests.delete(capture);
    operation.then(clearRequest, clearRequest);

    let result;
    try {
      const blob = await bounded(operation, timeoutMs);
      result = await readStill(blob, mirror, createCanvas, decodeImage);
    } catch (error) {
      checkCamera();
      if (flashRequested) throw new Error("The camera could not take a flash photo. Check that the flash is ready.", { cause: error });
    }
    checkCamera();
    if (result && (flashRequested || result.width * result.height >= videoSize.width * videoSize.height)) {
      return { ...result, source: "still" };
    }
  }
  const result = await encodeJpeg(video, videoSize, mirror, createCanvas);
  checkCamera();
  return { ...result, source: "video" };
}
