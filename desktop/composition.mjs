export const PAPER_SIZES = [
  { name: "4 × 6 in", width: 288, height: 432 },
  { name: "5 × 7 in", width: 360, height: 504 },
  { name: "6 × 8 in", width: 432, height: 576 },
  { name: "8 × 10 in", width: 576, height: 720 },
  { name: "A5", width: 148 * 72 / 25.4, height: 210 * 72 / 25.4 },
  { name: "A4", width: 210 * 72 / 25.4, height: 297 * 72 / 25.4 },
  { name: "US Letter", width: 612, height: 792 },
];

const pointsPerInch = 72;
const printDpi = 300;

export function defaultCrop() {
  return { zoom: 1, panX: 0, panY: 0, freePan: false };
}

export function paperDimensions(template) {
  const { width, height } = template.paper ?? PAPER_SIZES[0];
  if (![width, height].every(value => Number.isFinite(value) && value >= 72 && value <= 1728)) {
    throw new RangeError("Paper dimensions must each be between 1 and 24 inches.");
  }
  const shortSide = Math.min(width, height);
  const longSide = Math.max(width, height);
  return template.orientation === "Landscape"
    ? { width: longSide, height: shortSide }
    : { width: shortSide, height: longSide };
}

function bounded(value, lower, upper, fallback) {
  return Number.isFinite(value) ? Math.min(upper, Math.max(lower, value)) : fallback;
}

export function sourcePpi(opening, dimensions, zoom = 1) {
  const { width, height } = opening ?? {};
  const sourceWidth = dimensions?.naturalWidth ?? dimensions?.width;
  const sourceHeight = dimensions?.naturalHeight ?? dimensions?.height;
  if (![width, height, sourceWidth, sourceHeight].every(value => Number.isFinite(value) && value > 0)) return null;
  // The photo fills its opening before the crop zoom, so the lower axis controls resolution.
  const effectiveZoom = bounded(zoom, 0.01, 100, 1);
  return pointsPerInch * Math.min(sourceWidth / width, sourceHeight / height) / effectiveZoom;
}

function sizeOf(image) {
  const width = image.naturalWidth ?? image.width;
  const height = image.naturalHeight ?? image.height;
  if (!(width > 0 && height > 0)) throw new Error("The image is unavailable.");
  return { width, height };
}

function placement(source, opening, fill, zoom = 1) {
  const scaleX = opening.width / source.width;
  const scaleY = opening.height / source.height;
  const scale = (fill ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY)) * zoom;
  const width = source.width * scale;
  const height = source.height * scale;
  return {
    x: opening.x + (opening.width - width) / 2,
    y: opening.y + (opening.height - height) / 2,
    width,
    height,
  };
}

function artworkPlacement(artworkSize, paper, frameFit) {
  const page = { x: 0, y: 0, width: paper.width, height: paper.height };
  return artworkSize ? placement(sizeOf(artworkSize), page, frameFit === "Fill") : page;
}

function normalizedSlot(slot, artwork, paper) {
  if (slot.positionSpace === "paper") return slot;
  return {
    x: (artwork.x + slot.x * artwork.width) / paper.width,
    y: (artwork.y + slot.y * artwork.height) / paper.height,
    width: slot.width * artwork.width / paper.width,
    height: slot.height * artwork.height / paper.height,
  };
}

export function migrateSlotToPaper(slot, artworkSize, paper, frameFit) {
  if (slot.positionSpace === "paper") return { ...slot };
  const normalized = normalizedSlot(slot, artworkPlacement(artworkSize, paper, frameFit), paper);
  return {
    ...slot,
    x: bounded(normalized.x, -2, 2, 0),
    y: bounded(normalized.y, -2, 2, 0),
    width: bounded(normalized.width, 0.001, 3, 1),
    height: bounded(normalized.height, 0.001, 3, 1),
    positionSpace: "paper",
  };
}

export function localPhotoDelta({ x, y }, { rotation = 0, flipX, flipY } = {}) {
  const angle = bounded(rotation, -180, 180, 0) * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: (x * cos + y * sin) * (flipX ? -1 : 1),
    y: (-x * sin + y * cos) * (flipY ? -1 : 1),
  };
}

function travel(photo, opening, freePan) {
  return {
    width: Math.max(freePan ? opening.width / 2 : 0, (photo.width - opening.width) / 2),
    height: Math.max(freePan ? opening.height / 2 : 0, (photo.height - opening.height) / 2),
  };
}

function cropDestination(crop, source, opening) {
  const frame = placement(source, opening, true, bounded(crop.zoom, 0.01, 100, 1));
  const limit = travel(frame, opening, crop.freePan === true);
  // Swift stores positive panY as up, while canvas coordinates grow down.
  frame.x += limit.width * bounded(crop.panX, -1, 1, 0);
  frame.y -= limit.height * bounded(crop.panY, -1, 1, 0);
  return frame;
}

export function cropAfterDrag(crop, source, opening, dx, dy) {
  if (!(opening.width > 0 && opening.height > 0 && source.width > 0 && source.height > 0)) return crop;
  const current = cropDestination(crop, source, { ...opening, x: 0, y: 0 });
  const limit = travel(current, opening, true);
  return {
    zoom: bounded(crop.zoom, 0.01, 100, 1),
    panX: bounded((current.x + (current.width - opening.width) / 2 + dx) / limit.width, -1, 1, 0),
    panY: bounded(-(current.y + (current.height - opening.height) / 2 + dy) / limit.height, -1, 1, 0),
    freePan: true,
  };
}

function pageCanvas(canvas, paper, previewLimit = Infinity) {
  const fullWidth = Math.round(paper.width * printDpi / pointsPerInch);
  const fullHeight = Math.round(paper.height * printDpi / pointsPerInch);
  const ratio = Math.min(1, Math.max(1, previewLimit) / Math.max(fullWidth, fullHeight));
  const width = Math.max(1, Math.round(fullWidth * ratio));
  const height = Math.max(1, Math.round(fullHeight * ratio));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Could not allocate the print canvas.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  return { context, width, height, x: 0, y: 0 };
}

function drawImage(context, image, { x, y, width, height }) {
  context.drawImage(image, x, y, width, height);
}

function drawPhoto(context, image, opening, crop, transform) {
  if (!image || opening.width <= 0 || opening.height <= 0) return;
  const { width, height } = opening;
  const { rotation = 0 } = opening;
  context.save();
  if (rotation || transform.flipX || transform.flipY) {
    context.translate(opening.x + width / 2, opening.y + height / 2);
    context.rotate(rotation * Math.PI / 180);
    context.scale(transform.flipX ? -1 : 1, transform.flipY ? -1 : 1);
    opening = { x: -width / 2, y: -height / 2, width, height };
  }
  context.beginPath();
  context.rect(opening.x, opening.y, width, height);
  context.clip();
  drawImage(context, image, cropDestination(crop, sizeOf(image), opening));
  context.restore();
}

export function renderPage(canvas, { template, artwork, photos = [], crops = [], previewLimit } = {}) {
  const paper = paperDimensions(template);
  const { context, ...page } = pageCanvas(canvas, paper, previewLimit);
  const fittedArtwork = artworkPlacement(artwork, paper, template.frameFit);
  const artworkRect = {
    x: fittedArtwork.x * page.width / paper.width,
    y: fittedArtwork.y * page.height / paper.height,
    width: fittedArtwork.width * page.width / paper.width,
    height: fittedArtwork.height * page.height / paper.height,
  };
  const explicitSlots = template.slots?.length;
  const templateSlots = explicitSlots ? template.slots : [template];
  const slots = templateSlots.map(slot => {
    const normalized = explicitSlots
      ? normalizedSlot(slot, fittedArtwork, paper)
      : { x: 0, y: 0, width: 1, height: 1 };
    const rotation = bounded(slot.rotation, -180, 180, 0);
    return {
      x: normalized.x * page.width,
      y: normalized.y * page.height,
      width: normalized.width * page.width,
      height: normalized.height * page.height,
      ...(rotation ? { rotation } : {}),
    };
  });

  for (const above of [false, true]) {
    if (above && artwork) drawImage(context, artwork, artworkRect);
    slots.forEach((slot, index) => {
      const source = templateSlots[index];
      const front = source.aboveArtwork ?? (template.artworkBehindPhotos === true);
      if (front === above) drawPhoto(context, photos[index], slot, crops[index] ?? source, source);
    });
  }
  return { width: page.width, height: page.height, artwork: artworkRect, slots };
}

export async function loadImage(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function withJpegDensity(buffer, dpi) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("The canvas could not be encoded as JPEG.");
  }
  if (!Number.isInteger(dpi) || dpi < 1 || dpi > 0xffff) {
    throw new RangeError("JPEG density must be between 1 and 65,535 dpi.");
  }
  const view = new DataView(buffer);
  const jfif = [0x4a, 0x46, 0x49, 0x46, 0x00];

  // The browser normally writes an APP0 JFIF segment with its own default density.
  // Look only at the marker headers before the compressed scan.
  let offset = 2;
  while (offset < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) break;
    const payload = offset + 2;
    if (marker === 0xe0 && length >= 16 && jfif.every((value, index) => bytes[payload + index] === value)) {
      bytes[payload + 7] = 1; // pixels per inch
      view.setUint16(payload + 8, dpi);
      view.setUint16(payload + 10, dpi);
      return buffer;
    }
    offset += length;
  }

  const segment = Uint8Array.of(
    0xff, 0xe0, 0x00, 0x10, ...jfif, 0x01, 0x02, 0x01,
    dpi >> 8, dpi & 0xff, dpi >> 8, dpi & 0xff, 0x00, 0x00,
  );
  const result = new Uint8Array(bytes.length + segment.length);
  result.set(bytes.subarray(0, 2));
  result.set(segment, 2);
  result.set(bytes.subarray(2), 2 + segment.length);
  return result.buffer;
}

async function canvasBytes(canvas, type, quality) {
  const image = typeof canvas.convertToBlob === "function"
    ? await canvas.convertToBlob({ type, quality })
    : await new Promise(resolve => canvas.toBlob(resolve, type, quality));
  if (!image) throw new Error("The canvas could not be encoded as " + type.slice(6).toUpperCase() + ".");
  return image.arrayBuffer();
}

export async function jpegBytes(canvas, dpi = printDpi) {
  return withJpegDensity(await canvasBytes(canvas, "image/jpeg", 0.98), dpi);
}

export async function pngBytes(canvas) {
  const data = await canvasBytes(canvas, "image/png");
  const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const prefix = new Uint8Array(data, 0, Math.min(data.byteLength, header.length));
  if (!header.every((value, index) => prefix[index] === value)) {
    throw new Error("The canvas could not be encoded as PNG.");
  }
  return data;
}

export function makeTestPage(canvas, paper) {
  const { context, width, height } = pageCanvas(canvas, paper);
  const unit = Math.min(width, height);
  const margin = Math.round(Math.min(printDpi / 4, unit * 0.08));
  const titleSize = Math.round(unit * 0.055);
  const textSize = Math.round(unit * 0.034);
  const left = margin + textSize;
  let top = margin + titleSize + textSize;
  context.strokeStyle = "#252535";
  context.lineWidth = Math.max(2, unit * 0.003);
  context.strokeRect(margin, margin, width - 2 * margin, height - 2 * margin);
  context.fillStyle = "#161622";
  context.font = "bold " + titleSize + "px sans-serif";
  context.fillText("Event Photo Booth", left, top);
  top += textSize * 1.7;
  context.font = textSize + "px sans-serif";
  const label = [paper.width, paper.height].map(points => Number((points / pointsPerInch).toFixed(2)));
  context.fillText("Test print · " + label.join(" × ") + " in · " + printDpi + " dpi", left, top);
  top += textSize;
  const swatches = ["#10101a", "#777786", "#e2e2e9", "#8255d2", "#369878", "#e9913c"];
  const swatchWidth = (width - 2 * left) / swatches.length;
  swatches.forEach((color, index) => {
    context.fillStyle = color;
    context.fillRect(left + index * swatchWidth, top, swatchWidth, textSize * 2.1);
  });

  if (width - 2 * left >= printDpi) {
    top += textSize * 4.6;
    context.fillStyle = "#161622";
    context.fillText("1 inch", left, top);
    top += textSize * 1.2;
    context.beginPath();
    context.moveTo(left, top);
    context.lineTo(left + printDpi, top);
    for (let step = 0; step <= 8; step += 1) {
      const x = left + step * printDpi / 8;
      context.moveTo(x, top);
      context.lineTo(x, top + textSize * (step % 4 === 0 ? 0.85 : 0.45));
    }
    context.stroke();
  }
  return { width, height };
}
