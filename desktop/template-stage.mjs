import { loadImage, localPhotoDelta, migrateSlotToPaper, paperDimensions, renderPage } from "./composition.mjs";

const minimumSlot = 0.02;
const pageSlot = [{ x: 0, y: 0, width: 1, height: 1 }];
const corners = [
  ["nw", "top left"], ["ne", "top right"], ["sw", "bottom left"], ["se", "bottom right"],
];

function clamp(value, lower, upper) {
  return Math.max(lower, Math.min(upper, value));
}

function sameRect(a, b) {
  return ["x", "y", "width", "height"].every(key => Math.abs(a[key] - b[key]) < 1e-9);
}

export function moveSlotRect(rect, { x, y }) {
  if (rect.positionSpace === "paper") {
    return { ...rect, x: clamp(rect.x + x, -2, 2), y: clamp(rect.y + y, -2, 2) };
  }
  return {
    ...rect,
    x: clamp(rect.x + x, 0, 1 - rect.width),
    y: clamp(rect.y + y, 0, 1 - rect.height),
  };
}

export function resizeSlotRect(rect, corner, { x, y }, paper = { width: 1, height: 1 }) {
  if (rect.positionSpace === "paper") {
    const rotation = rect.rotation ?? 0;
    const local = localPhotoDelta({ x: x * paper.width, y: y * paper.height }, { rotation });
    const east = corner.endsWith("e") ? 1 : -1;
    const south = corner.startsWith("s") ? 1 : -1;
    const width = clamp(rect.width + east * local.x / paper.width, 0.001, 3);
    const height = clamp(rect.height + south * local.y / paper.height, 0.001, 3);
    const center = localPhotoDelta({
      x: (width - rect.width) * paper.width * east / 2,
      y: (height - rect.height) * paper.height * south / 2,
    }, { rotation: -rotation });
    return {
      ...rect,
      x: clamp(rect.x + (rect.width - width) / 2 + center.x / paper.width, -2, 2),
      y: clamp(rect.y + (rect.height - height) / 2 + center.y / paper.height, -2, 2),
      width,
      height,
    };
  }
  let left = rect.x;
  let top = rect.y;
  let right = left + rect.width;
  let bottom = top + rect.height;
  // An imported slot can be narrower than the current editor's minimum.
  const width = Math.min(rect.width, minimumSlot);
  const height = Math.min(rect.height, minimumSlot);
  if (corner.endsWith("w")) left = clamp(left + x, 0, right - width);
  else right = clamp(right + x, left + width, 1);
  if (corner.startsWith("n")) top = clamp(top + y, 0, bottom - height);
  else bottom = clamp(bottom + y, top + height, 1);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function artworkViewport(artwork, paper) {
  const left = clamp(-artwork.x / artwork.width, 0, 1);
  const top = clamp(-artwork.y / artwork.height, 0, 1);
  const right = clamp((paper.width - artwork.x) / artwork.width, 0, 1);
  const bottom = clamp((paper.height - artwork.y) / artwork.height, 0, 1);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function contains(rect, point) {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

export function drawSlotRect(anchor, point, viewport) {
  if (!contains(viewport, anchor)) return null;
  const x = clamp(point.x, viewport.x, viewport.x + viewport.width);
  const y = clamp(point.y, viewport.y, viewport.y + viewport.height);
  const width = Math.abs(x - anchor.x);
  const height = Math.abs(y - anchor.y);
  if (width < minimumSlot || height < minimumSlot) return null;
  return { x: Math.min(anchor.x, x), y: Math.min(anchor.y, y), width, height };
}

export function drawPaperSlotRect(anchor, point) {
  if (!contains(pageSlot[0], anchor)) return null;
  const rect = drawSlotRect(anchor, point, { x: -2, y: -2, width: 5, height: 5 });
  return rect ? {
    ...rect, width: Math.min(rect.width, 3), height: Math.min(rect.height, 3), positionSpace: "paper",
  } : null;
}

export function projectSlotRect(slot, artwork, paper) {
  if (slot.positionSpace === "paper") {
    return { x: slot.x, y: slot.y, width: slot.width, height: slot.height };
  }
  return {
    x: (artwork.x + slot.x * artwork.width) / paper.width,
    y: (artwork.y + slot.y * artwork.height) / paper.height,
    width: slot.width * artwork.width / paper.width,
    height: slot.height * artwork.height / paper.height,
  };
}

function position(element, rect) {
  Object.assign(element.style, {
    left: (rect.x * 100) + "%",
    top: (rect.y * 100) + "%",
    width: (rect.width * 100) + "%",
    height: (rect.height * 100) + "%",
  });
}

const photoDragType = "application/x-event-booth-photo";

function pointerOnPaper(event, bounds) {
  return { x: (event.clientX - bounds.x) / bounds.width, y: (event.clientY - bounds.y) / bounds.height };
}

function angleAt(point, center, paper) {
  return Math.atan2((point.y - center.y) * paper.height, (point.x - center.x) * paper.width) * 180 / Math.PI;
}

function rotateAngle(angle) {
  return ((angle + 180) % 360 + 360) % 360 - 180;
}

function samePlacement(a, b) {
  return sameRect(a, b) && a.positionSpace === b.positionSpace && (a.rotation ?? 0) === (b.rotation ?? 0);
}

function geometryFields(slot) {
  const { x, y, width, height, positionSpace, rotation } = slot;
  return { x, y, width, height, positionSpace, rotation };
}

export function createTemplateStage({ container, canvas, overlay, onSelect, onAdd, onChange, onCommit, onDropPhoto, onError }) {
  const paperLayer = canvas.parentElement;
  if (!container.contains(canvas) || overlay.parentElement !== paperLayer) {
    throw new Error("Template canvas and slots must share the same paper layer.");
  }
  const owner = overlay.ownerDocument;
  const controller = new AbortController();
  const entries = new Map();
  const photoImages = new Map();
  const draft = owner.createElement("div");
  draft.className = "template-slot-draft";
  draft.setAttribute("aria-hidden", "true");
  draft.hidden = true;
  overlay.append(draft);

  let view = null;
  let deferred = null;
  let artwork = { url: null, image: null };
  let geometry = null;
  let drag = null;
  let paintPending = false;
  let destroyed = false;

  function showEntry(entry, selected) {
    const rect = projectSlotRect(entry.slot, geometry.artwork, geometry);
    const rotation = entry.slot.rotation ?? 0;
    entry.element.style.transform = rotation ? "rotate(" + rotation + "deg)" : "";
    const angle = rotation * Math.PI / 180;
    const halfWidth = (Math.abs(rect.width * geometry.width * Math.cos(angle))
      + Math.abs(rect.height * geometry.height * Math.sin(angle))) / (2 * geometry.width);
    const halfHeight = (Math.abs(rect.width * geometry.width * Math.sin(angle))
      + Math.abs(rect.height * geometry.height * Math.cos(angle))) / (2 * geometry.height);
    const centerX = rect.x + rect.width / 2;
    const centerY = rect.y + rect.height / 2;
    const outside = centerX - halfWidth >= 1 || centerY - halfHeight >= 1
      || centerX + halfWidth <= 0 || centerY + halfHeight <= 0;
    entry.element.hidden = outside && !selected;
    position(entry.element, rect);
  }

  function selection() {
    for (const [id, entry] of entries) {
      const selected = id === view?.selectedId;
      entry.element.dataset.selected = String(selected);
      entry.select.setAttribute("aria-pressed", String(selected));
      for (const handle of [...entry.handles, entry.rotate]) handle.tabIndex = selected ? 0 : -1;
      showEntry(entry, selected);
    }
  }

  function createEntry(id) {
    const element = owner.createElement("div");
    element.className = "template-slot";
    element.dataset.templateSlotId = id;
    const select = owner.createElement("button");
    select.type = "button";
    select.className = "template-slot-select";
    const pill = owner.createElement("span");
    pill.className = "slot-pill";
    pill.setAttribute("aria-hidden", "true");
    select.append(pill);
    element.append(select);
    const handles = corners.map(([corner]) => {
      const handle = owner.createElement("button");
      handle.type = "button";
      handle.className = "template-slot-handle";
      handle.dataset.corner = corner;
      element.append(handle);
      return handle;
    });
    const rotate = owner.createElement("button");
    rotate.type = "button";
    rotate.className = "template-slot-rotate";
    rotate.dataset.rotate = "true";
    element.append(rotate);
    overlay.insertBefore(element, draft);
    return { element, select, pill, handles, rotate, slot: null };
  }

  function photosForView() {
    return (view?.photos ?? []).map(photo => typeof photo === "string" ? photoImages.get(photo)?.image : photo);
  }

  function syncPhotos() {
    const requested = new Set((view?.photos ?? []).filter(photo => typeof photo === "string" && photo));
    for (const url of photoImages.keys()) {
      if (!requested.has(url)) photoImages.delete(url);
    }
    for (const url of requested) {
      if (photoImages.has(url)) continue;
      const request = { image: null };
      photoImages.set(url, request);
      loadImage(url).then(image => {
        if (destroyed || photoImages.get(url) !== request) return;
        request.image = image;
        schedulePaint();
      }).catch(error => {
        if (!destroyed && photoImages.get(url) === request) onError(error);
      });
    }
  }

  function drawPage(template) {
    return renderPage(canvas, {
      template, artwork: artwork.image, photos: photosForView(), crops: view.crops, previewLimit: 1200,
    });
  }

  function schedulePaint() {
    if (paintPending) return;
    paintPending = true;
    owner.defaultView.requestAnimationFrame(() => {
      paintPending = false;
      if (destroyed || !view?.template) return;
      try {
        const template = view.template;
        const slots = template.slots?.map(slot => entries.get(slot.id)?.slot ?? slot);
        drawPage({ ...template, slots });
      } catch (error) {
        onError(error);
      }
    });
  }

  function redraw() {
    if (destroyed || drag) return;
    const template = view?.template;
    canvas.hidden = !template;
    overlay.hidden = !template;
    if (!template) {
      geometry = null;
      for (const entry of entries.values()) entry.element.remove();
      entries.clear();
      return;
    }
    try {
      const { width, height, artwork: art } = drawPage(template);
      paperLayer.style.aspectRatio = width + " / " + height;
      paperLayer.style.setProperty("--page-aspect", String(width / height));
      geometry = artwork.url && !artwork.image ? null : { width, height, artwork: art };
      overlay.setAttribute("aria-busy", String(Boolean(artwork.url && !artwork.image && !artwork.failed)));

      const slots = geometry ? template.slots ?? [] : [];
      const ids = new Set(slots.map(slot => slot.id));
      for (const [id, entry] of entries) {
        if (!ids.has(id)) {
          entry.element.remove();
          entries.delete(id);
        }
      }
      slots.forEach((slot, index) => {
        let entry = entries.get(slot.id);
        if (!entry) {
          entry = createEntry(slot.id);
          entries.set(slot.id, entry);
        }
        const label = "Slot " + (index + 1);
        entry.pill.textContent = label;
        entry.select.dataset.filled = String(Boolean(view.photos?.[index]));
        entry.select.setAttribute("aria-label", label + ". Use arrow keys to move.");
        entry.handles.forEach((handle, corner) => handle.setAttribute(
          "aria-label", "Resize " + label + " from " + corners[corner][1] + ". Use arrow keys.",
        ));
        entry.rotate.setAttribute("aria-label", "Rotate " + label + ". Use arrow keys.");
        entry.slot = { ...slot };
        const front = slot.aboveArtwork ?? (template.artworkBehindPhotos === true);
        entry.element.style.zIndex = String(index + 1 + (front ? slots.length : 0));
      });
      selection();
    } catch (error) {
      geometry = null;
      onError(error);
    }
  }

  function render(next) {
    if (destroyed) return;
    if (drag) {
      deferred = next;
      return;
    }
    view = { ...next };
    syncPhotos();
    const url = view.artworkUrl ?? null;
    if (url !== artwork.url) {
      const request = { url, image: null };
      artwork = request;
      if (url) loadImage(url).then(image => {
        if (destroyed || artwork !== request) return;
        request.image = image;
        redraw();
      }).catch(error => {
        if (destroyed || artwork !== request) return;
        request.failed = true;
        redraw();
        onError(error);
      });
    }
    redraw();
  }

  function selectSlot(id) {
    if (id === view?.selectedId) return;
    view.selectedId = id;
    selection();
    onSelect(id);
  }

  function applySlot(id, slot) {
    const entry = entries.get(id);
    if (!entry || samePlacement(entry.slot, slot)) return;
    entry.slot = slot;
    showEntry(entry, id === view.selectedId);
    onChange(id, geometryFields(slot));
    schedulePaint();
  }

  function hit(event) {
    const element = event.target.closest?.("[data-template-slot-id]");
    const id = element?.dataset.templateSlotId;
    return { id, entry: entries.get(id), corner: event.target.dataset?.corner, rotate: event.target.dataset?.rotate === "true" };
  }

  function paperSlot(slot) {
    return migrateSlotToPaper(slot, artwork.image, paperDimensions(view.template), view.template.frameFit);
  }

  function pointerDown(event) {
    if (!geometry || drag || event.button !== 0) return;
    const bounds = overlay.getBoundingClientRect();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    const anchor = pointerOnPaper(event, bounds);
    const { id, entry, corner, rotate } = hit(event);
    if (!entry && !contains(pageSlot[0], anchor)) return;
    const start = entry ? paperSlot(entry.slot) : null;

    drag = { pointerId: event.pointerId, id, corner, rotate, anchor, bounds, original: entry?.slot, start, pending: null };
    event.preventDefault();
    overlay.setPointerCapture(event.pointerId);
    if (entry) {
      (corner || rotate ? event.target : entry.select).focus({ preventScroll: true });
      selectSlot(id);
    }
  }

  function pointerMove(event) {
    if (drag?.pointerId !== event.pointerId) return;
    const { anchor, bounds, start } = drag;
    const point = pointerOnPaper(event, bounds);
    const delta = { x: point.x - anchor.x, y: point.y - anchor.y };
    if (drag.id) {
      if (Math.hypot(delta.x * bounds.width, delta.y * bounds.height) < 2) {
        applySlot(drag.id, drag.original);
        return;
      }
      let next;
      if (drag.rotate) {
        const center = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
        const offset = angleAt(point, center, bounds) - angleAt(anchor, center, bounds);
        next = { ...start, rotation: rotateAngle((start.rotation ?? 0) + offset) };
      } else {
        next = drag.corner ? resizeSlotRect(start, drag.corner, delta, bounds) : moveSlotRect(start, delta);
      }
      applySlot(drag.id, next);
    } else {
      drag.pending = drawPaperSlotRect(anchor, point);
      draft.hidden = !drag.pending;
      if (drag.pending) position(draft, drag.pending);
    }
  }

  function finish(event, cancel = false) {
    if (drag?.pointerId !== event.pointerId) return;
    if (!cancel) pointerMove(event);
    const { pointerId, id, original, pending } = drag;
    const pendingView = deferred;
    const previousView = view;
    drag = null;
    deferred = null;
    if (overlay.hasPointerCapture(pointerId)) overlay.releasePointerCapture(pointerId);
    draft.hidden = true;
    if (id) {
      const current = entries.get(id)?.slot;
      if (current && !samePlacement(original, current)) {
        if (cancel) applySlot(id, original);
        onCommit();
      }
    } else if (!cancel && pending) {
      const added = onAdd(pending);
      if (added) {
        onCommit();
        queueMicrotask(() => entries.get(added)?.select.focus({ preventScroll: true }));
      }
    }
    // A commit may already have supplied a newer view synchronously.
    if (view === previousView) {
      if (pendingView) render(pendingView);
      else redraw();
    }
  }

  function keyDown(event) {
    const { id, entry, corner, rotate } = hit(event);
    const axes = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (!entry || !Object.hasOwn(axes, event.key) || drag) return;
    event.preventDefault();
    selectSlot(id);
    const step = event.shiftKey ? 0.05 : 0.01;
    const [x, y] = axes[event.key];
    const delta = { x: x * step, y: y * step };
    const start = paperSlot(entry.slot);
    let next;
    if (rotate) {
      next = { ...start, rotation: rotateAngle((start.rotation ?? 0) + (x + y) * (event.shiftKey ? 15 : 1)) };
    } else {
      next = corner ? resizeSlotRect(start, corner, delta, geometry) : moveSlotRect(start, delta);
    }
    if (samePlacement(start, next)) return;
    applySlot(id, next);
    onCommit();
  }

  function isPhotoDrag(event) {
    return Boolean(onDropPhoto && geometry && Array.from(event.dataTransfer?.types ?? []).includes(photoDragType));
  }

  const listener = { signal: controller.signal };
  overlay.addEventListener("pointerdown", pointerDown, listener);
  overlay.addEventListener("pointermove", pointerMove, listener);
  overlay.addEventListener("pointerup", event => finish(event), listener);
  overlay.addEventListener("pointercancel", event => finish(event, true), listener);
  overlay.addEventListener("lostpointercapture", event => finish(event, true), listener);
  overlay.addEventListener("keydown", keyDown, listener);
  overlay.addEventListener("click", event => {
    const { id, entry } = hit(event);
    if (entry) selectSlot(id);
  }, listener);
  overlay.addEventListener("dragover", event => {
    if (!isPhotoDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    overlay.dataset.photoDrag = "true";
  }, listener);
  overlay.addEventListener("dragleave", event => {
    if (!overlay.contains(event.relatedTarget)) delete overlay.dataset.photoDrag;
  }, listener);
  overlay.addEventListener("drop", event => {
    delete overlay.dataset.photoDrag;
    if (!isPhotoDrag(event)) return;
    event.preventDefault();
    const photoId = event.dataTransfer.getData(photoDragType);
    if (!photoId) return;
    const point = pointerOnPaper(event, overlay.getBoundingClientRect());
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const slotId = event.shiftKey ? undefined : hit(event).id;
    const paperPoint = { x: clamp(point.x, 0, 1), y: clamp(point.y, 0, 1) };
    Promise.resolve().then(() => onDropPhoto(photoId, paperPoint, slotId)).catch(onError);
  }, listener);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    controller.abort();
    if (drag && overlay.hasPointerCapture(drag.pointerId)) overlay.releasePointerCapture(drag.pointerId);
    entries.clear();
    photoImages.clear();
    delete overlay.dataset.photoDrag;
    overlay.replaceChildren();
  }

  return { render, destroy };
}

export function positionPrintMarginGuide(guide, paper, marginPoints) {
  if (!paper || !Number.isFinite(paper.width) || !Number.isFinite(paper.height) || paper.width <= 0 || paper.height <= 0) {
    guide.hidden = true;
    return null;
  }
  const fallback = Math.min(18, paper.width / 4, paper.height / 4);
  const provided = typeof marginPoints === "number"
    ? { left: marginPoints, right: marginPoints, top: marginPoints, bottom: marginPoints }
    : marginPoints;
  const valid = provided && [provided.left, provided.right, provided.top, provided.bottom]
    .every(value => Number.isFinite(value) && value >= 0)
    && provided.left + provided.right < paper.width && provided.top + provided.bottom < paper.height;
  const edges = valid ? provided : { left: fallback, right: fallback, top: fallback, bottom: fallback };
  const verified = Boolean(valid && provided.verified === true);
  const rect = {
    x: edges.left / paper.width,
    y: edges.top / paper.height,
    width: 1 - (edges.left + edges.right) / paper.width,
    height: 1 - (edges.top + edges.bottom) / paper.height,
  };
  position(guide, rect);
  guide.hidden = false;
  guide.dataset.verified = String(verified);
  const label = verified ? "Printer's printable area" : "Approx. printable area";
  const caption = guide.querySelector?.("[data-margin-label]") ?? guide;
  caption.textContent = label;
  guide.setAttribute("aria-label", label);
  return { ...rect, verified };
}
