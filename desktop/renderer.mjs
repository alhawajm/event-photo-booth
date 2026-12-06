import {
  PAPER_SIZES, defaultCrop, paperDimensions, renderPage, jpegBytes, pngBytes, sourcePpi,
  cropAfterDrag, makeTestPage, loadImage, migrateSlotToPaper, localPhotoDelta,
} from "./composition.mjs";
import { createTemplateStage, positionPrintMarginGuide } from "./template-stage.mjs";
import { TABS, nextTab, layoutProgress, galleryItems, layoutSignature, framedGroups, favoritePlacement } from "./workflow.mjs";
import { chooseVideoDevice, listVideoDevices, videoConstraints } from "./camera-devices.mjs";
import { probeStillCapture, captureCameraPhoto } from "./camera-quality.mjs";

const api = window.booth;
const ui = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
const state = {
  events: [], event: null, template: null, shots: [], retainedShots: [], artworkMeasurement: null,
  artworkUrl: null, savedArtworkUrl: null, draft: { assignments: {}, crops: {} },
  slotId: null, photoId: null, previewMode: "layout", customPaper: false,
  busy: false, cameraBusy: false, camera: null, cameraId: "", drag: null,
  cameraDiscovering: false, liveWanted: false, cameraSource: "auto",
  stillCapture: null, tetherFolder: null, tetherPending: false,
  tab: "camera",
  printers: [], printersReady: false, printerDetails: null, printJobs: [], copies: 1, autoJob: null, page: null,
  selected: new Set(), galleryFilter: "all",
};
const cache = new Map();
const listedCameras = new Map();
let previousDeviceIds = null;
let pendingCameraId = null;
let cameraListRevision = 0;
let draftWrites = Promise.resolve();
let previewRevision = 0;
let previewRequested = false;
let pendingNameAction = null;
let pendingTrashIds = [];
let pendingPhotoSlot = null;
let printerRevision = 0;
let printerRefreshRevision = 0;
let printHistoryRevision = 0;
let galleryDetailRevision = 0;
let artworkRevision = 0;

const on = (id, event, listener, options) => ui[id].addEventListener(event, listener, options);
const button = (label, handler, className = "") => {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.className = className;
  element.addEventListener("click", handler);
  return element;
};
const option = (value, label) => new Option(label, value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const numberFrom = (input, fallback) => Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : fallback;
const percent = (value) => Number((value * 100).toFixed(1));

function preference(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Preferences are optional if storage is unavailable.
  }
  return null;
}
function report(message, tone = "") {
  ui["workspace-status"].textContent = message;
  ui["workspace-status"].dataset.tone = tone;
}
function reportError(error) {
  const raw = error instanceof Error ? error.message : String(error);
  report(raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""), "error");
}
async function run(task) {
  if (state.busy) return;
  state.busy = true;
  updateControls();
  try { await task(); }
  catch (error) { reportError(error); }
  finally {
    state.busy = false;
    updateControls();
    startPendingCamera();
  }
}

function visibleSlots() {
  if (!state.event || !state.template) return [];
  return state.template.slots?.length ? state.template.slots : [{ id: state.event.id }];
}
function photoFor(slotId) {
  const id = state.draft.assignments[slotId];
  return state.shots.find((shot) => shot.id === id) ?? state.retainedShots.find((shot) => shot.id === id);
}
function cropFor(slot) {
  const shot = photoFor(slot.id);
  const initial = state.template.slots?.length ? slot : state.template;
  return {
    zoom: initial.zoom ?? 1, panX: initial.panX ?? 0, panY: initial.panY ?? 0,
    freePan: initial.freePan ?? false,
    ...state.draft.crops[slot.id]?.[shot?.id],
  };
}
function selectedSlot() {
  return visibleSlots().find((slot) => slot.id === state.slotId);
}
function selectedPhoto() {
  return state.shots.find((shot) => shot.id === state.photoId);
}
function progress() {
  return layoutProgress(visibleSlots(), state.draft.assignments, [...state.retainedShots, ...state.shots]);
}
function completeLayout() {
  return progress().ready;
}
function selectedShots() {
  return [...state.selected].map((id) => state.shots.find((shot) => shot.id === id)).filter(Boolean);
}
function currentPrinter() {
  return state.printers.find(({ name }) => name === ui["printer-select"].value);
}
function printerAvailable() {
  return state.printersReady && state.printers.length > 0;
}
function statusChip(id, message, tone = "") {
  ui[id].textContent = message;
  ui[id].title = message;
  ui[id].dataset.tone = tone;
}
function templateDirty() {
  return state.template !== null && JSON.stringify(state.template) !== JSON.stringify(state.event.template);
}
function tetherSelected() {
  return state.cameraSource === "tether";
}
function updateControls() {
  const disabled = state.busy || !state.event;
  const shot = selectedPhoto();
  const slot = selectedSlot();
  const cropAvailable = slot && photoFor(slot.id);
  const captureReady = tetherSelected() ? Boolean(state.tetherFolder) :
    state.camera?.active && ui["camera-video"].readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  const selectionCount = selectedShots().length;
  const slots = visibleSlots().length;
  const paper = state.printerDetails?.paperStatus;
  for (const id of ["event-select", "new-event", "choose-library", "refresh-library", "reveal-library"]) {
    ui[id].disabled = state.busy;
  }
  for (const id of ["rename-event", "template-fields", "paper-fields", "slot-fields"]) ui[id].disabled = disabled;
  ui.capture.disabled = disabled || state.cameraBusy || state.cameraDiscovering || !captureReady;
  for (const id of ["start-camera", "refresh-cameras", "capture-source", "choose-tether-folder", "camera-flash"]) {
    ui[id].disabled = state.cameraBusy || state.cameraDiscovering || state.busy;
  }
  ui["cancel-tether-capture"].hidden = !state.tetherPending;
  ui["stop-camera"].disabled = state.cameraBusy;
  ui["show-original"].disabled = !shot && !cropAvailable;
  ui["gallery-favorite"].disabled = disabled || !shot;
  for (const star of ui.gallery.querySelectorAll(".favorite-star")) star.disabled = disabled;
  for (const add of ui["template-favorites"].querySelectorAll("button")) add.disabled = disabled;
  ui["export-original"].disabled = disabled || !shot;
  ui["trash-photo"].disabled = disabled || !selectionCount;
  ui["gallery-assign"].disabled = disabled || !shot || !slots;
  ui["gallery-assign-slot"].disabled = ui["gallery-assign"].disabled;
  for (const id of ["gallery-share", "gallery-reveal"]) ui[id].disabled = disabled || !shot;
  ui["gallery-select-all"].disabled = disabled || !galleryItems(state.shots, progress(), state.galleryFilter).length;
  ui["gallery-export-originals"].disabled = disabled || !selectionCount;
  ui["gallery-airdrop"].disabled = disabled || !selectionCount;
  ui["gallery-export-framed"].disabled = disabled || !selectionCount || !slots || selectionCount % slots !== 0;
  ui["gallery-export-framed"].title = slots > 1 ? "Select photos in groups of " + slots + " for complete layouts." : "";
  ui["remove-artwork"].disabled = !state.artworkUrl;
  ui["remove-slot"].disabled = !state.template?.slots?.length;
  ui["save-template"].disabled = disabled || !templateDirty();
  ui["revert-template"].disabled = ui["save-template"].disabled;
  ui["template-dirty"].hidden = !templateDirty();
  ui["crop-fields"].disabled = disabled || !cropAvailable;
  ui["zoom-out"].disabled = disabled || !cropAvailable || state.previewMode !== "layout";
  ui["zoom-in"].disabled = ui["zoom-out"].disabled;
  ui["next-layout"].disabled = disabled || !progress().entries.some(({ shot }) => shot);
  ui["review-layout"].disabled = disabled;
  ui["export-layout"].disabled = disabled || !completeLayout();
  ui["share-layout"].disabled = ui["export-layout"].disabled;
  ui["airdrop-layout"].disabled = ui["export-layout"].disabled;
  ui["printer-select"].disabled = state.busy || !printerAvailable();
  for (const id of ["preview-copies", "print-copies", "auto-print"]) ui[id].disabled = disabled;
  ui["test-print"].disabled = disabled || !printerAvailable();
  ui["preview-test-print"].disabled = ui["test-print"].disabled;
  ui["print-layout"].disabled = ui["test-print"].disabled || !completeLayout();
  ui["preview-print"].disabled = ui["print-layout"].disabled;
  ui["cancel-auto-print"].hidden = !state.autoJob;
  if (state.autoJob && (paper === "mismatch" || !currentPrinter())) cancelAutoPrint("Auto-print canceled. Check the printer and paper.");
}

function storeDraft() {
  if (!state.event) return draftWrites;
  const id = state.event.id;
  const data = structuredClone(state.draft);
  draftWrites = draftWrites
    .then(() => api.saveDraft(id, data))
    .catch((error) => report("Could not save the page. " + error.message, "error"));
  return draftWrites;
}
function replaceEvent(event) {
  state.events = state.events.filter((item) => item.id !== event.id).concat(event)
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
}
function fillEvent(data) {
  cancelAutoPrint();
  state.selected.clear();
  state.printJobs = [];
  state.event = data?.event ?? null;
  state.template = state.event ? structuredClone(state.event.template) : null;
  state.artworkUrl = data?.artworkUrl ?? null;
  state.savedArtworkUrl = state.artworkUrl;
  state.shots = data?.shots ?? [];
  state.retainedShots = data?.retainedShots ?? [];
  state.artworkMeasurement = null;
  state.draft = structuredClone(data?.draft ?? { assignments: {}, crops: {} });
  state.draft.assignments ??= {};
  state.draft.crops ??= {};
  state.previewMode = "layout";
  state.customPaper = state.template ? !matchingPaper(state.template.paper) : false;
  state.page = null;
  state.drag = null;
  cache.clear();
  state.slotId = visibleSlots()[0]?.id ?? null;
  const assigned = photoFor(state.slotId);
  state.photoId = state.shots.some(({ id }) => id === assigned?.id) ? assigned.id : state.shots[0]?.id ?? null;
  if (state.photoId) state.selected.add(state.photoId);
  preference("event", state.event?.id ?? null);
  ui["preview-page"].hidden = true;
  ui["preview-slots"].replaceChildren();
  ui["original-preview"].removeAttribute("src");
  refreshWorkspace();
  void refreshPrintHistory();
}
async function loadLibrary(result) {
  const preferredId = state.event?.id ?? preference("event");
  const chosen = result.events.find((item) => item.id === preferredId) ?? result.events[0];
  const data = chosen ? await api.getEvent(chosen.id) : null;
  state.events = result.events;
  ui["library-path"].textContent = result.libraryPath;
  ui["library-path"].title = result.libraryPath;
  fillEvent(data);
  if (!chosen) report("Create an event to get started.");
}
async function saveTemplate(announce = true) {
  if (!state.event || !templateDirty()) return;
  await draftWrites;
  const updated = await api.saveTemplate(state.event.id, state.template);
  state.event = updated;
  state.template = structuredClone(updated.template);
  state.savedArtworkUrl = state.artworkUrl;
  replaceEvent(updated);
  if (announce) report("Template saved for " + updated.name + ".", "good");
  refreshWorkspace();
}
async function beforeSwitch() {
  if (templateDirty()) {
    const decision = await unsavedTemplateDecision();
    if (decision === "cancel") return false;
    if (decision === "save") await saveTemplate(false);
    else revertTemplate();
  }
  cancelAutoPrint();
  await draftWrites;
  return true;
}
function unsavedTemplateDecision() {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", "Unsaved template changes");
  const form = document.createElement("form");
  form.method = "dialog";
  const title = document.createElement("h2");
  title.textContent = "Save template changes?";
  const actions = document.createElement("div");
  actions.className = "dialog-actions";
  for (const [value, label] of [["cancel", "Keep editing"], ["discard", "Discard changes"], ["save", "Save template"]]) {
    const control = document.createElement("button");
    control.value = value;
    control.textContent = label;
    control.className = value === "save" ? "primary" : "";
    if (value === "cancel") control.autofocus = true;
    actions.append(control);
  }
  form.append(title, actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue || "cancel");
      dialog.remove();
    }, { once: true });
    dialog.showModal();
  });
}
function revertTemplate(announce = false) {
  state.template = structuredClone(state.event.template);
  state.artworkUrl = state.savedArtworkUrl;
  state.customPaper = !matchingPaper(state.template.paper);
  refreshWorkspace();
  if (announce) report("Saved template restored.");
}
function renderEvents() {
  ui["event-select"].replaceChildren(...state.events.map(({ id, name }) => option(id, name)));
  if (!state.events.length) ui["event-select"].append(option("", "No events"));
  ui["event-select"].value = state.event?.id ?? "";
}
function matchingPaper(paper) {
  return PAPER_SIZES.find((candidate) =>
    Math.abs(Math.min(candidate.width, candidate.height) - Math.min(paper.width, paper.height)) <= 1.5 &&
    Math.abs(Math.max(candidate.width, candidate.height) - Math.max(paper.width, paper.height)) <= 1.5);
}
function renderTemplate() {
  const template = state.template;
  ui["artwork-name"].textContent = template?.frameLabel ?? (state.artworkUrl ? "Custom artwork" : "No artwork");
  ui["artwork-behind"].checked = template?.artworkBehindPhotos ?? false;
  const size = template ? matchingPaper(template.paper) : null;
  ui["paper-size"].value = template ? (state.customPaper ? "custom" : (size?.name ?? "custom")) : "";
  ui["orientation"].value = template?.orientation ?? "Portrait";
  ui["frame-fit"].value = template?.frameFit ?? "Fit";
  ui["custom-paper"].hidden = !template || !state.customPaper;
  if (template) {
    ui["paper-width"].value = Number((template.paper.width / 72).toFixed(2));
    ui["paper-height"].value = Number((template.paper.height / 72).toFixed(2));
  }
  ui["print-paper"].textContent = template
    ? (size?.name ?? (template.paper.width / 72).toFixed(2) + " × " + (template.paper.height / 72).toFixed(2) + " in") + " · " + template.orientation
    : "Select an event.";
  renderSlots();
  renderTemplateFavorites();
  if (state.tab === "template") updateTemplateStage();
}
function renderSlots() {
  const slots = visibleSlots();
  if (!slots.some(({ id }) => id === state.slotId)) state.slotId = slots[0]?.id ?? null;
  ui["slot-list"].replaceChildren(...(state.template?.slots ?? []).map((slot, index) => {
    const row = document.createElement("div");
    row.className = "slot-row";
    const select = button("Slot " + (index + 1), () => setActiveSlot(slot.id));
    select.dataset.slotId = slot.id;
    select.setAttribute("aria-pressed", String(slot.id === state.slotId));
    const dimensions = document.createElement("span");
    dimensions.className = "technical";
    dimensions.textContent = percent(slot.width) + "% × " + percent(slot.height) + "%";
    row.append(select, dimensions);
    return row;
  }));
  syncSlotInputs();
}
function photoImage(shot, className = "") {
  const image = document.createElement("img");
  image.src = shot.url;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.className = className;
  return image;
}
function shotTime(shot) {
  return new Date(shot.taken).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
}
function renderTemplateFavorites() {
  const favorites = state.shots.filter(({ favorite }) => favorite);
  ui["template-favorites-empty"].hidden = Boolean(favorites.length);
  ui["template-favorites"].replaceChildren(...favorites.map((shot) => {
    const tile = document.createElement("div");
    tile.className = "template-favorite";
    tile.draggable = true;
    tile.dataset.photoId = shot.id;
    tile.title = "Drag photo taken at " + shotTime(shot) + " onto the page";
    const thumb = photoImage(shot);
    thumb.draggable = false;
    const add = button("Add to Canvas", () => placeFavorite(shot.id, { x: 0.5, y: 0.5 }));
    add.setAttribute("aria-label", "Add favorite taken at " + shotTime(shot) + " to canvas");
    const caption = document.createElement("span");
    caption.textContent = shotTime(shot);
    tile.append(thumb, caption, add);
    tile.addEventListener("dragstart", (event) => {
      if (state.busy || !event.dataTransfer) { event.preventDefault(); return; }
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData("application/x-event-booth-photo", shot.id);
      tile.classList.add("is-dragging");
    });
    tile.addEventListener("dragend", () => tile.classList.remove("is-dragging"));
    return tile;
  }));
}
function renderGallery() {
  const current = progress();
  const view = galleryItems(state.shots, current, state.galleryFilter);
  ui["gallery-count"].textContent = String(state.shots.length);
  ui["gallery-selection"].textContent = state.selected.size + " selected";
  ui["gallery-empty"].hidden = view.length > 0;
  ui["gallery-empty"].textContent = state.shots.length
    ? state.galleryFilter === "favorites" ? "Star a photo to add it to Favorites." : "No photos match this filter."
    : "Photos taken with the booth appear here.";
  ui.gallery.replaceChildren(...view.map((shot) => {
    const tile = document.createElement("div");
    tile.className = "gallery-tile";
    tile.dataset.photoId = shot.id;
    const item = button("", (event) => selectShot(shot.id, event.ctrlKey || event.metaKey), "gallery-photo");
    item.dataset.photoId = shot.id;
    item.title = shot.name;
    item.setAttribute("aria-label", "Select " + shot.name);
    item.setAttribute("aria-pressed", String(state.selected.has(shot.id)));
    const caption = document.createElement("span");
    caption.textContent = shotTime(shot);
    item.append(photoImage(shot), caption);
    const placements = current.entries.filter(({ shot: assigned }) => assigned?.id === shot.id);
    if (placements.length) {
      const badge = document.createElement("small");
      badge.className = "gallery-used";
      badge.textContent = "In layout · " + placements.map(({ index }) => "Photo " + (index + 1)).join(", ");
      item.append(badge);
    }
    const star = button("", () => toggleFavorite(shot.id, true), "favorite-star");
    star.classList.toggle("is-favorite", shot.favorite);
    star.setAttribute("aria-label", "Favorite photo taken at " + shotTime(shot));
    star.setAttribute("aria-pressed", String(Boolean(shot.favorite)));
    star.title = shot.favorite ? "Remove favorite" : "Add favorite";
    tile.append(item, star);
    return tile;
  }));
  renderGalleryDetail();
}
function renderGalleryDetail() {
  const shot = selectedPhoto();
  const favorite = ui["gallery-favorite"];
  favorite.textContent = shot?.favorite ? "Favorited" : "Favorite";
  favorite.setAttribute("aria-pressed", String(Boolean(shot?.favorite)));
  favorite.classList.toggle("is-favorite", Boolean(shot?.favorite));
  const detail = ui["gallery-detail-photo"];
  const info = ui["gallery-detail-info"];
  const revision = ++galleryDetailRevision;
  detail.hidden = !shot;
  if (shot) {
    if (detail.getAttribute("src") !== shot.url) detail.src = shot.url;
    detail.alt = "Photo taken at " + shotTime(shot);
    info.textContent = shotTime(shot) + " · JPEG";
    void imageFor(shot.url).then((image) => {
      if (revision === galleryDetailRevision) info.textContent += " · " + image.naturalWidth + " × " + image.naturalHeight;
    }).catch(() => {});
  } else {
    detail.removeAttribute("src");
    info.textContent = "Select a photo to see its details.";
  }
  const target = ui["gallery-assign-slot"];
  const previous = target.value;
  const entries = progress().entries;
  target.replaceChildren(...entries.map(({ slot, index, shot: assigned }) =>
    option(slot.id, (assigned ? "Replace Photo " : "Use as Photo ") + (index + 1))));
  target.value = entries.some(({ slot }) => slot.id === previous) ? previous :
    (progress().next?.slot.id ?? state.slotId ?? entries[0]?.slot.id ?? "");
}

function renderLayoutProgress() {
  const current = progress();
  const name = state.template?.frameLabel || "Untitled layout";
  ui["footer-template"].textContent = state.event ? "Template: " + name : "No event selected";
  ui["footer-photo-count"].textContent = state.shots.length + (state.shots.length === 1 ? " photo" : " photos");
  ui["layout-ready"].hidden = !current.ready;
  ui["layout-ready"].textContent = "Layout ready to print";
  ui["layout-progress"].replaceChildren(...current.entries.map(({ slot, index, shot }) => {
    const card = button("", () => {
      setActiveSlot(slot.id);
      setPanel("preview");
    }, "progress-slot");
    const text = document.createElement("span");
    text.textContent = "Photo " + (index + 1) + (shot ? " · done" : " · next");
    if (shot) card.append(photoImage(shot));
    else {
      const empty = document.createElement("span");
      empty.className = "slot-empty-thumb";
      empty.textContent = current.next?.slot.id === slot.id ? "Next capture" : "Empty";
      card.append(empty);
    }
    if (!shot && current.next?.slot.id !== slot.id) text.textContent = "Photo " + (index + 1) + " · empty";
    card.append(text);
    return card;
  }));
  if (!current.entries.length) ui["layout-progress"].textContent = "Create or select an event.";
  ui["camera-recent"].replaceChildren(...state.shots.slice(0, 4).map((shot) => {
    const recent = button("", () => {
      selectShot(shot.id);
      setPanel("gallery");
    }, "recent-photo");
    recent.setAttribute("aria-label", "Show photo taken at " + shotTime(shot));
    recent.append(photoImage(shot));
    return recent;
  }));
  ui["preview-slot-list"].replaceChildren(...current.entries.map(({ slot, index, shot }) => {
    const row = document.createElement("div");
    row.className = "review-slot";
    const select = button("", () => setActiveSlot(slot.id), "review-slot-photo");
    select.dataset.slotId = slot.id;
    select.setAttribute("aria-pressed", String(slot.id === state.slotId));
    if (shot) select.append(photoImage(shot));
    const label = document.createElement("span");
    label.textContent = "Photo " + (index + 1) + (shot ? " · " + shotTime(shot) : " · empty");
    select.append(label);
    const change = button(shot ? "Change" : "Choose", () => openPhotoPicker(slot.id));
    change.setAttribute("aria-label", (shot ? "Change photo " : "Choose photo ") + (index + 1));
    change.disabled = !state.shots.length;
    row.append(select, change);
    return row;
  }));
}
function showCaptureToast(message) {
  const toast = ui["capture-toast"];
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(showCaptureToast.timer);
  showCaptureToast.timer = setTimeout(() => { toast.hidden = true; }, 4200);
}
function openPhotoPicker(slotId) {
  pendingPhotoSlot = slotId;
  const index = visibleSlots().findIndex((slot) => slot.id === slotId);
  const title = ui["change-photo-title"];
  if (title) title.textContent = "Choose Photo " + (index + 1);
  ui["change-photo-options"].replaceChildren(...state.shots.map((shot) => {
    const entry = button("", () => {
      if (ui["change-photo-dialog"].open && pendingPhotoSlot === slotId) assign(slotId, shot.id);
      ui["change-photo-dialog"].close();
      setActiveSlot(slotId);
      state.previewMode = "layout";
      refreshWorkspace();
    }, "gallery-photo");
    entry.setAttribute("aria-label", "Use photo taken at " + shotTime(shot));
    const text = document.createElement("span");
    text.textContent = shotTime(shot);
    entry.append(photoImage(shot), text);
    return entry;
  }));
  ui["change-photo-dialog"].showModal();
}

function selectedTemplateSlot() {
  return state.template?.slots?.find(({ id }) => id === state.slotId);
}
function paperSlot(slot, measurement = state.artworkMeasurement) {
  const size = measurement?.url === state.artworkUrl ? measurement : null;
  return migrateSlotToPaper(slot, size, paperDimensions(state.template), state.template.frameFit);
}
function syncSlotInputs() {
  const slot = selectedTemplateSlot();
  ui["slot-geometry"].hidden = !slot;
  if (slot) {
    const placement = paperSlot(slot);
    for (const property of ["x", "y", "width", "height"]) {
      ui["slot-" + property].value = String(percent(placement[property]));
    }
    ui["slot-rotation"].value = String(slot.rotation ?? 0);
    ui["flip-horizontal"].setAttribute("aria-pressed", String(Boolean(slot.flipX)));
    ui["flip-vertical"].setAttribute("aria-pressed", String(Boolean(slot.flipY)));
    ui["slot-above-artwork"].checked = slot.aboveArtwork ?? Boolean(state.template.artworkBehindPhotos);
  }
  syncCropInputs();
}
function syncCropInputs() {
  const slot = selectedSlot();
  const crop = slot && photoFor(slot.id) ? cropFor(slot) : null;
  for (const [key, id] of [["zoom", "crop-zoom"], ["panX", "crop-pan-x"], ["panY", "crop-pan-y"]]) {
    ui[id].value = crop ? String(percent(crop[key])) : "";
  }
}
function setActiveSlot(id) {
  state.slotId = id;
  const shot = photoFor(id);
  if (shot && state.shots.some(({ id }) => id === shot.id)) {
    state.photoId = shot.id;
    syncGallerySelection();
  }
  for (const element of document.querySelectorAll("button[data-slot-id]")) {
    element.setAttribute("aria-pressed", String(element.dataset.slotId === id));
  }
  syncSlotInputs();
  if (state.tab === "template") updateTemplateStage();
  updateControls();
}
function syncGallerySelection() {
  for (const tile of ui.gallery.children) {
    tile.querySelector(".gallery-photo")?.setAttribute("aria-pressed", String(state.selected.has(tile.dataset.photoId)));
  }
  ui["gallery-selection"].textContent = state.selected.size + " selected";
  renderGalleryDetail();
}
function assign(slotId, photoId) {
  if (photoId) {
    state.draft.assignments[slotId] = photoId;
    state.photoId = photoId;
  } else {
    delete state.draft.assignments[slotId];
  }
  ensureAutoLayoutUnchanged();
  storeDraft();
}
function selectShot(id, extend = false) {
  if (state.busy) return;
  if (!extend) state.selected.clear();
  if (extend && state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  state.photoId = state.selected.has(id) ? id : ([...state.selected].at(-1) ?? null);
  syncGallerySelection();
  syncCropInputs();
  updateControls();
  schedulePreview();
}
function addShot(shot) {
  state.shots = [shot, ...state.shots.filter((item) => item.id !== shot.id)];
  state.photoId = shot.id;
  state.selected = new Set([shot.id]);
  const open = progress().next;
  if (open) {
    state.slotId = open.slot.id;
    assign(open.slot.id, shot.id);
  }
  refreshWorkspace();
  return open;
}
function startNextLayout() {
  if (!state.event || state.busy) return;
  cancelAutoPrint();
  for (const slot of visibleSlots()) delete state.draft.assignments[slot.id];
  state.previewMode = "layout";
  state.slotId = visibleSlots()[0]?.id ?? null;
  storeDraft();
  setPanel("camera");
  refreshWorkspace();
  report("Ready for the next layout.", "good");
}


function currentSpec() {
  const slots = visibleSlots();
  return {
    template: structuredClone(state.template), artworkUrl: state.artworkUrl,
    shots: slots.map(({ id }) => photoFor(id)), crops: slots.map(cropFor), slotIds: slots.map(({ id }) => id),
  };
}
function imageFor(url) {
  if (!url) return Promise.resolve(null);
  if (!cache.has(url)) {
    cache.set(url, loadImage(url).catch((error) => {
      cache.delete(url);
      throw error;
    }));
    if (cache.size > 24) cache.delete(cache.keys().next().value);
  }
  return cache.get(url);
}
async function preparePage(spec, previewLimit) {
  const [artwork, ...photos] = await Promise.all([imageFor(spec.artworkUrl), ...spec.shots.map((shot) => imageFor(shot?.url))]);
  return { template: spec.template, artwork, photos, crops: spec.crops, previewLimit };
}
function fitPaper() {
  if (!state.page) return;
  const { width, height } = state.page;
  const well = ui["print-stage"];
  const scale = Math.max(0, Math.min((well.clientWidth - 20) / width, (well.clientHeight - 20) / height));
  ui["preview-page"].style.width = Math.round(width * scale) + "px";
}
function updateTargets(page, spec) {
  const container = ui["preview-slots"];
  const old = Array.from(container.children);
  const same = old.length === spec.slotIds.length && old.every((el, i) => el.dataset.slotId === spec.slotIds[i]);
  if (!same) {
    container.replaceChildren(...spec.slotIds.map((id) => {
      const target = button("", () => setActiveSlot(id));
      target.dataset.slotId = id;
      const label = document.createElement("span");
      const knob = document.createElement("span");
      knob.className = "preview-zoom-handle";
      knob.setAttribute("aria-hidden", "true");
      target.append(label, knob);
      return target;
    }));
  }
  for (const [index, target] of Array.from(container.children).entries()) {
    const area = page.slots[index];
    const shot = spec.shots[index];
    const label = state.template.slots?.length ? "Slot " + (index + 1) : "Page";
    target.style.left = (area.x / page.width) * 100 + "%";
    target.style.top = (area.y / page.height) * 100 + "%";
    target.style.width = (area.width / page.width) * 100 + "%";
    target.style.height = (area.height / page.height) * 100 + "%";
    target.style.transform = "rotate(" + (area.rotation ?? 0) + "deg)";
    target.style.zIndex = (spec.template.slots?.[index]?.aboveArtwork ?? spec.template.artworkBehindPhotos) ? String(100 + index) : String(index + 1);
    target.dataset.filled = String(Boolean(shot));
    target.setAttribute("aria-pressed", String(target.dataset.slotId === state.slotId));
    target.setAttribute("aria-label", shot ? label + ": " + shot.name : label + ": no photo assigned");
    target.firstElementChild.textContent = shot ? "" : (state.template.slots?.length ? label : "Capture or add a favorite");
  }
}
async function drawPreview(revision) {
  if (state.tab === "print") return drawPrintPreview(revision);
  if (state.tab !== "preview") return;
  const original = state.previewMode === "original" ? (photoFor(state.slotId) ?? selectedPhoto()) : null;
  const showingPage = Boolean(state.template && !original);
  ui["preview-empty"].hidden = showingPage || Boolean(original);
  ui["preview-page"].hidden = !showingPage || !state.page;
  ui["original-preview"].hidden = !original;
  if (original && ui["original-preview"].getAttribute("src") !== original.url) ui["original-preview"].src = original.url;
  ui["show-layout"].setAttribute("aria-pressed", String(!original));
  ui["show-original"].setAttribute("aria-pressed", String(Boolean(original)));
  ui["preview-heading"].textContent = original ? "Original Photo" : "Print Preview";
  if (!showingPage) {
    ui["layout-status"].textContent = original ? original.name : "";
    return;
  }

  const spec = currentSpec();
  ui["layout-status"].textContent = spec.shots.filter(Boolean).length + " / " + spec.shots.length + " photos";
  try {
    const prepared = await preparePage(spec, 1100);
    if (revision !== previewRevision) return;
    const dimensions = renderPage(ui["preview-canvas"], prepared);
    state.page = { ...dimensions, photos: prepared.photos, slotIds: spec.slotIds };
    ui["preview-page"].hidden = false;
    fitPaper();
    updateTargets(state.page, spec);
  } catch (error) {
    if (revision === previewRevision) {
      state.page = null;
      ui["preview-slots"].replaceChildren();
      ui["preview-page"].hidden = true;
      reportError(error);
    }
  }
}
function schedulePreview() {
  previewRevision += 1;
  if (previewRequested) return;
  previewRequested = true;
  requestAnimationFrame(() => {
    previewRequested = false;
    void drawPreview(previewRevision);
  });
}
function setPreviewMode(mode) {
  state.previewMode = mode;
  updateControls();
  schedulePreview();
}
function refreshWorkspace() {
  renderEvents();
  renderGallery();
  renderTemplate();
  renderLayoutProgress();
  renderPrinterSummary();
  if (state.tab === "print" || state.tab === "preview") void refreshPrinterDetails();
  ensureAutoLayoutUnchanged();
  updateControls();
  schedulePreview();
}
function updateCrop(slot, shotId, crop, persist = true) {
  if (photoFor(slot.id)?.id !== shotId) return;
  state.draft.crops[slot.id] ??= {};
  state.draft.crops[slot.id][shotId] = crop;
  syncCropInputs();
  ensureAutoLayoutUnchanged();
  schedulePreview();
  if (persist) storeDraft();
}
function changeCrop(update) {
  const slot = selectedSlot();
  const shot = slot && photoFor(slot.id);
  if (shot) updateCrop(slot, shot.id, update(cropFor(slot)));
}
function scaleCrop(factor) {
  changeCrop((crop) => ({ ...crop, zoom: clamp(crop.zoom * factor, 0.01, 100) }));
}
function startDrag(event) {
  if (state.busy || event.button !== 0 || !state.page) return;
  const target = event.target.closest("button[data-slot-id]");
  if (!target) return;
  const id = target.dataset.slotId;
  setActiveSlot(id);
  const slot = selectedSlot();
  const shot = slot && photoFor(id);
  const index = state.page.slotIds.indexOf(id);
  const source = state.page.photos[index];
  const opening = state.page.slots[index];
  if (!slot || !shot || !source || !opening) return;
  const bounds = ui["preview-page"].getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  state.drag = {
    pointerId: event.pointerId, slot, shot, start: cropFor(slot), source, opening,
    zoom: Boolean(event.target.closest(".preview-zoom-handle")),
    x: event.clientX, y: event.clientY, width: state.page.width, height: state.page.height,
    displayWidth: bounds.width, displayHeight: bounds.height, moved: false,
  };
  target.focus({ preventScroll: true });
  ui["preview-slots"].setPointerCapture(event.pointerId);
  event.preventDefault();
}
function moveDrag(event) {
  const drag = state.drag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  const dx = (event.clientX - drag.x) * drag.width / drag.displayWidth;
  const dy = (event.clientY - drag.y) * drag.height / drag.displayHeight;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 2) return;
  drag.moved = true;
  const delta = localPhotoDelta({ x: dx, y: dy }, drag.zoom ? { rotation: drag.slot.rotation } : drag.slot);
  const crop = drag.zoom
    ? { ...drag.start, zoom: clamp(drag.start.zoom * Math.exp(delta.x / drag.opening.width + delta.y / drag.opening.height), 0.01, 100) }
    : cropAfterDrag(drag.start,
      { width: drag.source.naturalWidth, height: drag.source.naturalHeight }, drag.opening, delta.x, delta.y);
  updateCrop(drag.slot, drag.shot.id, crop, false);
}
function finishDrag(event) {
  if (state.drag?.pointerId !== event.pointerId) return;
  if (state.drag.moved) storeDraft();
  state.drag = null;
}

function resetCamera() {
  cameraNotice("Camera off");
  ui["camera-controls"].replaceChildren();
  ui["camera-flash"].replaceChildren();
  ui["camera-flash-field"].hidden = true;
  ui["live-camera-settings"].hidden = true;
  state.camera?.getTracks().forEach((track) => track.stop());
  state.camera = null;
  state.stillCapture = null;
  ui["camera-video"].srcObject = null;
  ui["camera-video"].hidden = true;
  ui["live-status"].hidden = true;
  ui["stop-camera"].hidden = true;
  ui["camera-empty"].hidden = false;
  ui["camera-mode"].textContent = "";
  ui["capture-quality"].textContent = "Start the camera to check the available photo resolution.";
}
function renderCaptureSource() {
  const tether = tetherSelected();
  const label = ui.capture.querySelector(".capture-label");
  label.textContent = tether ? "Wait for Camera Photo" : "Capture";
  ui["start-camera"].hidden = tether;
  ui["countdown-seconds"].closest("label").hidden = tether;
  ui["grid-enabled"].closest("label").hidden = tether;
  document.querySelector("[data-tether-settings]").hidden = !tether;
  ui["tether-folder"].textContent = state.tetherFolder ?? "Choose a dedicated JPEG save folder.";
  if (tether) {
    const ready = Boolean(state.tetherFolder);
    cameraNotice(ready ? "Sony Remote configured" : "Sony Remote setup", ready ? "good" : "warning");
    ui["camera-status"].textContent = ready
      ? "Click Wait for Camera Photo, then release the shutter in Sony Imaging Edge Remote."
      : "Set the JPEG save folder in Sony Imaging Edge Remote, then choose that folder here.";
    ui["capture-quality"].textContent = "Use Sony Remote live view. The camera controls the flash during the still exposure.";
  } else {
    ui["camera-status"].textContent = "Start the camera to see its live preview.";
    ui["capture-quality"].textContent = "Start the camera to check the available photo resolution.";
  }
  updateControls();
}
function explicitCameraId() {
  return state.cameraSource.startsWith("camera:") ? state.cameraSource.slice("camera:".length) : "";
}
function selectCameraSource(value) {
  state.cameraSource = value;
  preference("captureSource", value);
}
function renderCameraDevices({ devices, limited }) {
  if (!limited) listedCameras.clear();
  for (const { deviceId, label } of devices) {
    listedCameras.set(deviceId, label || listedCameras.get(deviceId) || "");
  }
  const selectedId = explicitCameraId();
  if (selectedId && !limited && !listedCameras.has(selectedId)) selectCameraSource("auto");
  const activeLabel = state.camera?.active ? listedCameras.get(state.cameraId) || state.camera.getVideoTracks()[0]?.label : "";
  const choices = [option("auto", activeLabel ? "Automatic · " + activeLabel : "Automatic")];
  for (const [index, [id, label]] of [...listedCameras].entries()) {
    choices.push(option("camera:" + id, label || "Camera " + (index + 1)));
  }
  if (selectedId && limited && !listedCameras.has(selectedId)) {
    choices.push(option(state.cameraSource, activeLabel || "Previously selected camera"));
  }
  choices.push(option("tether", "Sony Remote (full-resolution / flash)"));
  ui["capture-source"].replaceChildren(...choices);
  ui["capture-source"].value = state.cameraSource;
}
function cameraAccessError(error) {
  const privacySettings = /Mac/i.test(navigator.platform)
    ? "System Settings → Privacy & Security → Camera"
    : "Windows Settings → Privacy & security → Camera";
  return ({
    NotAllowedError: "Allow camera access in " + privacySettings + ", then refresh.",
    NotFoundError: "No camera found. Enable USB Streaming or phone webcam mode, then refresh.",
    NotReadableError: "The camera is busy or unavailable. Close other apps using it, then try again.",
    OverconstrainedError: "The selected camera is unavailable. Refresh the camera list.",
  })[error.name] ?? ("Camera access failed. " + error.message);
}
async function refreshCameras({ requestAccess = false } = {}) {
  const status = ui["camera-device-status"];
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices?.enumerateDevices) {
    status.textContent = "Camera access is unavailable. Open the desktop app.";
    return;
  }
  if (state.cameraDiscovering) return;
  const revision = ++cameraListRevision;
  if (requestAccess) {
    state.cameraDiscovering = true;
    status.textContent = "Checking cameras…";
    updateControls();
  }
  try {
    const result = await listVideoDevices(mediaDevices, {
      requestAccess: requestAccess && !state.camera?.active && !tetherSelected(),
    });
    if (revision !== cameraListRevision) return;
    renderCameraDevices(result);
    const count = listedCameras.size;
    if (result.limited && ![...listedCameras.values()].some(Boolean)) {
      status.textContent = "Select Refresh Cameras to allow access and show device names.";
    } else if (count === 0) {
      status.textContent = "No live camera found. Enable USB Streaming or webcam mode.";
    } else {
      status.textContent = count === 1 ? "1 camera detected" : count + " cameras detected";
    }
    const { deviceId } = chooseVideoDevice(result.devices, {
      explicitDeviceId: explicitCameraId(),
      activeDeviceId: state.cameraId,
      previousDeviceIds,
      savedDeviceId: preference("camera"),
      limited: result.limited,
    });
    if (!result.limited) {
      previousDeviceIds = result.devices.map((device) => device.deviceId);
      if (pendingCameraId && !previousDeviceIds.includes(pendingCameraId)) pendingCameraId = null;
    }
    if (state.liveWanted && !tetherSelected() && (deviceId || requestAccess && result.limited)
      && (!state.camera?.active || deviceId !== state.cameraId)) pendingCameraId = deviceId;
  } catch (error) {
    if (revision !== cameraListRevision) return;
    if (error.name === "NotFoundError") renderCameraDevices({ devices: [], limited: false });
    status.textContent = cameraAccessError(error);
    if (state.liveWanted && !state.camera?.active && !tetherSelected()) {
      ui["camera-status"].textContent = status.textContent;
    }
  } finally {
    if (requestAccess) {
      state.cameraDiscovering = false;
      updateControls();
    }
    startPendingCamera();
  }
}
function startPendingCamera() {
  if (pendingCameraId === null || !state.liveWanted || tetherSelected()
    || state.busy || state.cameraBusy || state.cameraDiscovering) return;
  const id = pendingCameraId;
  pendingCameraId = null;
  if (!state.camera?.active || state.cameraId !== id) void startCamera(id);
}
function beginLiveCamera() {
  state.liveWanted = true;
  const id = explicitCameraId();
  if (id) {
    pendingCameraId = id;
    startPendingCamera();
  } else {
    void refreshCameras({ requestAccess: true });
  }
}
function cameraMode() {
  const track = state.camera?.getVideoTracks()[0];
  if (!track) return;
  const settings = track.getSettings();
  const video = ui["camera-video"];
  const width = video.videoWidth || settings.width;
  const height = video.videoHeight || settings.height;
  ui["camera-mode"].textContent = width && height
    ? width + " × " + height + (settings.frameRate ? " · " + Math.round(settings.frameRate) + " fps" : "")
    : track.label;
  if (width && height && !state.stillCapture) {
    ui["capture-quality"].textContent = "Video frame capture · " + width + " × " + height + " px";
  }
  updateControls();
}
async function startCamera(id) {
  if (!navigator.mediaDevices?.getUserMedia) {
    ui["camera-status"].textContent = "Camera access is unavailable. Open the Event Photo Booth desktop app.";
    return;
  }
  if (state.cameraBusy || state.cameraDiscovering || tetherSelected()) return;
  state.cameraBusy = true;
  resetCamera();
  cameraNotice("Starting camera…", "warning");
  ui["camera-status"].textContent = "Starting camera…";
  updateControls();
  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(videoConstraints(id));
    } catch (error) {
      if (error.name !== "OverconstrainedError" || error.constraint && error.constraint !== "frameRate") throw error;
      stream = await navigator.mediaDevices.getUserMedia(videoConstraints(id, { requireSmooth: false }));
    }
    state.camera = stream;
    const track = stream.getVideoTracks()[0];
    state.cameraId = track.getSettings().deviceId ?? id;
    preference("camera", state.cameraId);
    track.addEventListener("mute", () => {
      if (state.camera === stream) cameraNotice("Camera signal interrupted", "warning");
    });
    track.addEventListener("unmute", () => {
      if (state.camera === stream) cameraNotice("Camera live", "good");
    });
    track.addEventListener("ended", () => {
      if (state.camera !== stream) return;
      resetCamera();
      cameraNotice("Camera disconnected", "warning");
      ui["camera-status"].textContent = "Camera disconnected. Connect a camera to resume the preview.";
      updateControls();
      void refreshCameras();
    }, { once: true });
    ui["camera-video"].srcObject = stream;
    await ui["camera-video"].play();
    ui["camera-video"].hidden = false;
    ui["camera-empty"].hidden = true;
    ui["live-status"].hidden = false;
    ui["stop-camera"].hidden = false;
    ui["live-camera-settings"].hidden = false;
    cameraNotice("Camera live", "good");
    renderCameraControls(track);
    cameraMode();
    const preview = ui["camera-video"];
    void probeStillCapture(track, { width: preview.videoWidth, height: preview.videoHeight }).then((still) => {
      if (state.camera !== stream || !still) return;
      state.stillCapture = still;
      const size = still.width && still.height ? " · up to " + still.width + " × " + still.height + " px" : "";
      ui["capture-quality"].textContent = "Camera still capture available" + size;
      if (still.fillLightModes.some((mode) => mode !== "off")) {
        const labels = { off: "Off", auto: "Auto", flash: "On" };
        ui["camera-flash"].replaceChildren(option("", "Camera default"),
          ...still.fillLightModes.map((mode) => option(mode, labels[mode])));
        if (still.fillLightModes.includes("off")) ui["camera-flash"].value = "off";
        ui["camera-flash-field"].hidden = false;
      }
    });
    void refreshCameras();
  } catch (error) {
    resetCamera();
    cameraNotice("Camera unavailable", "error");
    ui["camera-status"].textContent = cameraAccessError(error);
  } finally {
    state.cameraBusy = false;
    updateControls();
    startPendingCamera();
  }
}
function cameraNotice(text, tone = "") {
  statusChip("camera-chip", text, tone);
}
function renderCameraControls(track) {
  const settings = track.getSettings();
  const capabilities = track.getCapabilities?.() ?? {};
  const controls = ui["camera-controls"];
  controls.replaceChildren();
  for (const [property, name] of [["focusMode", "Focus"], ["exposureMode", "Exposure"],
    ["exposureCompensation", "Exposure compensation"], ["whiteBalanceMode", "White balance"], ["torch", "Torch"]]) {
    const capability = capabilities[property];
    if (!capability) continue;
    const label = document.createElement("label");
    label.textContent = name + " ";
    let input;
    let read;
    if (property === "torch" && (capability === true || capability.includes?.(true))) {
      input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(settings[property]);
      read = () => input.checked;
    } else if (Array.isArray(capability) && capability.length > 1) {
      input = document.createElement("select");
      input.replaceChildren(...capability.map((value) => option(value, value)));
      input.value = settings[property] ?? capability[0];
      read = () => input.value;
    } else if (typeof capability === "object" && capability.max > capability.min) {
      input = document.createElement("input");
      input.type = "range";
      input.min = capability.min;
      input.max = capability.max;
      input.step = capability.step > 0 ? capability.step : "any";
      input.value = settings[property] ?? capability.min;
      read = () => input.valueAsNumber;
    } else continue;
    input.addEventListener("change", () => track.applyConstraints({ advanced: [{ [property]: read() }] }).catch(reportError));
    label.append(input);
    controls.append(label);
  }
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function capture() {
  if (ui.capture.disabled || !state.event) return;
  setPanel("camera");
  await run(async () => {
    const video = ui["camera-video"];
    const stream = state.camera;
    const eventId = state.event.id;
    const seconds = Number(ui["countdown-seconds"].value);
    const wasReady = completeLayout();
    const cameraAvailable = () => state.event?.id === eventId && state.camera === stream && stream?.active;
    try {
      let shot, photo;
      if (tetherSelected()) {
        state.tetherPending = true;
        updateControls();
        await draftWrites;
        if (!state.tetherPending || !(await api.armTetherCapture(eventId))) return;
        ui["camera-status"].textContent = "Waiting for a JPEG. Release the Sony shutter in Imaging Edge Remote.";
        report("Ready to receive the Sony JPEG.", "good");
        shot = await api.receiveTetherCapture();
        if (!shot) return;
        photo = shot;
      } else {
        await nextFrame();
        await nextFrame();
        for (let count = seconds; count > 0; count -= 1) {
          if (!cameraAvailable()) throw new Error("Capture canceled because the camera disconnected.");
          ui["countdown-display"].textContent = String(count);
          ui["countdown-display"].hidden = false;
          await sleep(1000);
        }
        if (!cameraAvailable() || stream.getVideoTracks()[0]?.muted) throw new Error("Capture canceled because the camera signal is unavailable.");
        photo = await captureCameraPhoto({
          video, still: state.stillCapture, fillLightMode: ui["camera-flash"].value, isCameraAvailable: cameraAvailable,
        });
        await draftWrites;
        shot = await api.capture(eventId, photo.bytes);
        const label = photo.source === "still" ? "Camera still" : "Video frame";
        ui["capture-quality"].textContent = "Last capture · " + label + " · " + photo.width + " × " + photo.height + " px";
      }
      const added = addShot(shot);
      const next = progress().next;
      const resolution = photo.width + " × " + photo.height + " px";
      const message = "Photo saved at " + resolution + (added ? " · filled Photo " + (added.index + 1) + "." : ".");
      showCaptureToast(message + (next ? " Next capture fills Photo " + (next.index + 1) + "." : " Layout ready to print."));
      report(message, "good");
      if (!wasReady && completeLayout()) onLayoutCompleted();
    } finally {
      ui["countdown-display"].hidden = true;
      if (tetherSelected()) {
        state.tetherPending = false;
        renderCaptureSource();
      }
    }
  });
}
async function importArtwork(sample) {
  await run(async () => {
    if (!state.event) return;
    const imported = await api.importArtwork(state.event.id, sample);
    if (!imported) return;
    state.template.frame = imported.filename;
    state.template.frameLabel = imported.label;
    state.artworkUrl = imported.url;
    if (sample === "padel") {
      const a4 = PAPER_SIZES.find(({ name }) => name === "A4");
      state.template.paper = { width: a4.width, height: a4.height };
      state.template.orientation = "Landscape";
      state.template.frameFit = "Fit";
      state.template.artworkBehindPhotos = true;
      state.template.slots = [
        { id: crypto.randomUUID().toUpperCase(), x: 1111 / 2048, y: 75 / 1448, width: 818 / 2048, height: 475 / 1448, ...defaultCrop() },
        { id: crypto.randomUUID().toUpperCase(), x: 1111 / 2048, y: 784 / 1448, width: 818 / 2048, height: 474 / 1448, ...defaultCrop() },
      ];
      state.shots.slice(0, 2).reverse().forEach((shot, i) => {
        state.draft.assignments[state.template.slots[i].id] = shot.id;
      });
      state.slotId = state.template.slots[0].id;
      state.customPaper = false;
      storeDraft();
    }
    state.previewMode = "layout";
    report("Artwork loaded. Save Template to keep it for this event.");
    refreshWorkspace();
  });
}

function setPanel(panel, focus = false) {
  if (!TABS.includes(panel)) return;
  state.tab = panel;
  for (const name of TABS) {
    const current = name === panel;
    ui[name + "-tab"].setAttribute("aria-selected", String(current));
    ui[name + "-tab"].tabIndex = current ? 0 : -1;
    ui[name + "-panel"].hidden = !current;
  }
  if (focus) ui[panel + "-tab"].focus({ preventScroll: true });
  if (panel === "template") updateTemplateStage();
  if (panel === "gallery") renderGallery();
  if (panel === "print" || panel === "preview") {
    schedulePreview();
    void refreshPrinterDetails();
  }
  if (panel === "print") void refreshPrintHistory();
}

function displayPrinter() {
  return currentPrinter() ?? state.printers.find(({ isDefault }) => isDefault);
}
function printerUnavailable(details) {
  return /offline|unavailable|paused|paper out|error|not responding/i.test(details?.status ?? "");
}
function printerDetailsKey() {
  const printer = displayPrinter();
  if (!state.template || !printer) return "";
  const paper = paperDimensions(state.template);
  return JSON.stringify([printer.name, paper.width, paper.height]);
}
function renderPrinterSummary() {
  const device = displayPrinter();
  const details = state.printerDetails;
  const name = device?.displayName || device?.name || "System default";
  let message = !state.printersReady ? "Checking printers…" : !printerAvailable() ? "No printer found" : name;
  if (details?.status && printerAvailable()) message += " · " + details.status;
  ui["printer-status"].textContent = message;
  ui["preview-printer-summary"].textContent = message + (state.template ? " · " + ui["print-paper"].textContent : "");
  const unavailable = printerUnavailable(details);
  const mismatch = details?.paperStatus === "mismatch";
  const label = !printerAvailable() ? (state.printersReady ? "No printer found" : "Printer check pending") :
    unavailable ? "Printer unavailable" : mismatch ? "Check printer paper" :
    device ? "Printer selected" : "Printers available";
  statusChip("printer-chip", label, !printerAvailable() || unavailable || mismatch ? "warning" : "");
  ui["printer-chip"].title = message;
  const paperMatches = details?.paperStatus === "verified";
  const entries = [
    [state.template ? "Layout: " + ui["print-paper"].textContent : "Select an event to check paper.", Boolean(state.template)],
    [paperMatches ? "Printer driver lists this paper size." : mismatch ? "Printer paper size differs from this layout." :
      "Confirm the paper size in the system print dialog.", paperMatches],
    [details?.marginPoints ? "Printable margins are shown in the preview." :
      "The dashed margin guide is approximate.", Boolean(details?.marginPoints)],
  ];
  ui["print-checklist"].replaceChildren(...entries.map(([copy, ready]) => {
    const line = document.createElement("li");
    line.dataset.tone = ready ? "good" : mismatch ? "warning" : "";
    line.textContent = copy;
    return line;
  }));
}
let lastPrinterDetailsKey = "";
async function refreshPrinterDetails(force = false) {
  const key = printerDetailsKey();
  if (!force && key === lastPrinterDetailsKey) return;
  lastPrinterDetailsKey = key;
  const revision = ++printerRevision;
  state.printerDetails = null;
  renderPrinterSummary();
  if (!key) return;
  const [name] = JSON.parse(key);
  try {
    const details = await api.getPrinterDetails(name, paperDimensions(state.template));
    if (revision !== printerRevision || key !== printerDetailsKey()) return;
    state.printerDetails = details;
    if (state.autoJob && printerUnavailable(details)) cancelAutoPrint("Auto-print canceled. The printer is unavailable.");
  } catch {
    if (revision !== printerRevision) return;
    state.printerDetails = null;
  }
  renderPrinterSummary();
  updateControls();
  if (state.tab === "print") schedulePreview();
}
async function refreshPrinters() {
  const revision = ++printerRefreshRevision;
  ui["refresh-printers"].disabled = true;
  statusChip("printer-chip", "Checking printers…", "warning");
  try {
    const printers = await api.listPrinters();
    if (revision !== printerRefreshRevision) return;
    state.printers = printers;
    const fallback = printers.find((printer) => printer.isDefault);
    const name = fallback?.displayName || fallback?.name;
    ui["printer-select"].replaceChildren(option("", name ? "System default (" + name + ")" : "System default"),
      ...printers.map((printer) => option(printer.name, printer.displayName || printer.name)));
    const preferred = preference("printer");
    ui["printer-select"].value = printers.some(({ name }) => name === preferred) ? preferred : "";
    state.printersReady = true;
  } catch (error) {
    if (revision !== printerRefreshRevision) return;
    state.printersReady = false;
    state.printers = [];
    reportError(error);
  } finally {
    if (revision === printerRefreshRevision) {
      ui["refresh-printers"].disabled = false;
      renderPrinterSummary();
      updateControls();
      void refreshPrinterDetails(true);
    }
  }
}
async function drawPrintPreview(revision) {
  const wrapper = ui["print-preview-page"];
  const detail = ui["print-photo-detail"];
  detail.hidden = true;
  if (!state.template) {
    wrapper.hidden = true;
    return;
  }
  const spec = currentSpec();
  try {
    const prepared = await preparePage(spec, 980);
    if (state.tab !== "print" || revision !== previewRevision) return;
    const page = renderPage(ui["print-preview-canvas"], prepared);
    wrapper.style.aspectRatio = page.width + " / " + page.height;
    wrapper.style.setProperty("--page-aspect", String(page.width / page.height));
    wrapper.hidden = false;
    const points = state.printerDetails?.marginPoints;
    const paper = paperDimensions(spec.template);
    const guide = positionPrintMarginGuide(ui["print-margin-guide"], paper, points && { ...points, verified: true });
    ui["print-margin-note"].textContent = guide?.verified ? "Dashed line: printer’s printable area." :
      "Dashed line: approximate guide. Confirm margins in the print dialog.";
    const densities = page.slots.map((slot, index) => sourcePpi({
      width: slot.width * paper.width / page.width, height: slot.height * paper.height / page.height,
    }, prepared.photos[index], spec.crops[index]?.zoom)).filter((value) => value !== null);
    if (densities.length) {
      const lowest = Math.round(Math.min(...densities));
      detail.textContent = "Source detail at this size · " + lowest + " ppi" +
        (lowest < 200 ? " · A higher-resolution capture or less zoom can improve clarity." : "");
      detail.hidden = false;
    }
  } catch (error) {
    if (revision === previewRevision) reportError(error);
  }
}
function renderPrintHistory() {
  ui["print-history"].replaceChildren(...state.printJobs.map((job) => {
    const item = document.createElement("li");
    item.className = "print-job";
    const label = document.createElement("span");
    const time = new Date(job.submittedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    label.textContent = (time === "Invalid Date" ? "" : time + " · ") + (job.title || (job.kind === "test" ? "Test print" : "Layout"));
    const detail = document.createElement("span");
    detail.className = "technical";
    detail.textContent = (job.printerName || "System printer") + " · " + job.copies + (job.copies === 1 ? " copy" : " copies") +
      " · " + (job.status === "submitted" ? "Submitted" : "Unconfirmed");
    const reprint = button("Reprint", () => run(async () => {
      cancelAutoPrint();
      try {
        reportPrintResult(await api.reprintJob(state.event.id, job.id, currentPrinter()?.name));
      } finally {
        await refreshPrintHistory();
      }
    }));
    reprint.disabled = job.status !== "submitted" || !printerAvailable();
    item.append(label, detail, reprint);
    return item;
  }));
  if (!state.printJobs.length) {
    const item = document.createElement("li");
    item.className = "field-hint";
    item.textContent = "No print jobs for this event.";
    ui["print-history"].append(item);
  }
}
async function refreshPrintHistory() {
  const id = state.event?.id;
  const revision = ++printHistoryRevision;
  try {
    const items = id ? await api.listPrintJobs(id) : [];
    if (revision !== printHistoryRevision || id !== state.event?.id) return;
    state.printJobs = items;
    renderPrintHistory();
  } catch (error) {
    if (revision === printHistoryRevision) reportError(error);
  }
}
function reportPrintResult(result) {
  if (!result) report("Print canceled.");
  else if (result.status !== "submitted") report("Print submission is unconfirmed. Check the print queue before trying again.", "warning");
  else report("Submitted to the system print queue.", "good");
}
async function outputPage(kind, automatic = null) {
  if (!state.template || (kind !== "test" && !completeLayout())) return;
  const prints = kind === "test" || kind === "print";
  if (prints && !printerAvailable()) return;
  if (prints && !automatic) cancelAutoPrint();
  if (automatic && (automatic.signature !== layoutSignature(state.event.id, currentSpec())
    || automatic.printer !== currentPrinter()?.name || state.busy || templateDirty()
    || printerUnavailable(state.printerDetails) || state.printerDetails?.paperStatus === "mismatch")) {
    report("Auto-print skipped. Review the layout and printer before submitting it manually.", "warning");
    return;
  }
  await run(async () => {
    const canvas = document.createElement("canvas");
    const spec = currentSpec();
    const paper = paperDimensions(spec.template);
    if (kind === "test") makeTestPage(canvas, paper);
    else renderPage(canvas, await preparePage(spec));
    const bytes = prints ? await pngBytes(canvas) : await jpegBytes(canvas);
    if (kind === "export") {
      if (await api.exportLayout(bytes)) report("Layout exported as JPEG.", "good");
    } else if (kind === "share") {
      report(await api.shareLayout(bytes), "good");
    } else if (kind === "airdrop") {
      report(await api.airDropLayout(bytes), "good");
    } else {
      try {
        const result = await api.printPage(bytes, paper, automatic?.printer || currentPrinter()?.name, {
          eventId: state.event.id, kind: kind === "test" ? "test" : "layout",
          copies: automatic?.copies ?? state.copies, silent: Boolean(automatic), requestId: automatic?.id,
        });
        reportPrintResult(result);
      } finally {
        await refreshPrintHistory();
      }
    }
  });
}
function setCopies(value) {
  state.copies = Number.isFinite(value) ? clamp(Math.round(value), 1, 99) : 1;
  ui["print-copies"].value = ui["preview-copies"].value = state.copies;
  preference("copies", String(state.copies));
}
function cancelAutoPrint(message = "") {
  if (!state.autoJob) return;
  clearTimeout(state.autoJob.timer);
  state.autoJob = null;
  ui["cancel-auto-print"].hidden = true;
  if (message) report(message, "warning");
}
function ensureAutoLayoutUnchanged() {
  if (state.autoJob && (!state.event || !completeLayout() || templateDirty()
    || layoutSignature(state.event.id, currentSpec()) !== state.autoJob.signature)) {
    cancelAutoPrint("Auto-print canceled because the layout changed.");
  }
}
function onLayoutCompleted() {
  if (ui["auto-preview"].checked || ui["auto-print"].checked) {
    state.previewMode = "layout";
    setPanel("preview");
  }
  if (!ui["auto-print"].checked || state.autoJob) return;
  const printer = currentPrinter();
  if (!printer || !printerAvailable() || printerUnavailable(state.printerDetails)) {
    report("Auto-print needs an available, selected printer. Review and print manually.", "warning");
    return;
  }
  if (templateDirty() || state.printerDetails?.paperStatus === "mismatch") {
    report("Auto-print is paused until the template and printer paper are checked.", "warning");
    return;
  }
  const job = {
    id: crypto.randomUUID(), printer: printer.name, copies: state.copies,
    signature: layoutSignature(state.event.id, currentSpec()),
  };
  job.timer = setTimeout(() => {
    if (state.autoJob !== job) return;
    cancelAutoPrint();
    void outputPage("print", job);
  }, 5000);
  state.autoJob = job;
  ui["cancel-auto-print"].hidden = false;
  report("Layout ready. Auto-print starts in 5 seconds. Cancel to review longer.", "good");
}


function openName(action) {
  pendingNameAction = action;
  ui["name-heading"].textContent = action === "rename" ? "Rename Event" : "New Event";
  ui["confirm-name"].textContent = action === "rename" ? "Rename" : "Create";
  ui["event-name"].value = action === "rename" ? (state.event?.name ?? "") : "";
  ui["event-name"].setCustomValidity("");
  ui["name-dialog"].returnValue = "";
  ui["name-dialog"].showModal();
  ui["event-name"].focus();
  ui["event-name"].select();
}

function bindEventsAndCamera() {
  on("event-select", "change", () => {
    const id = ui["event-select"].value;
    void run(async () => {
      try {
        if (!await beforeSwitch()) return;
        fillEvent(await api.getEvent(id));
        report("");
      } finally {
        renderEvents();
      }
    });
  });
  on("new-event", "click", () => openName("new"));
  on("rename-event", "click", () => openName("rename"));
  on("cancel-name", "click", () => ui["name-dialog"].close("cancel"));
  on("name-form", "submit", (event) => {
    if (!ui["event-name"].value.trim()) {
      event.preventDefault();
      ui["event-name"].setCustomValidity("Enter an event name.");
      ui["event-name"].reportValidity();
    }
  });
  on("event-name", "input", () => ui["event-name"].setCustomValidity(""));
  on("name-dialog", "close", () => {
    if (ui["name-dialog"].returnValue !== "confirm") return;
    const name = ui["event-name"].value.trim();
    const action = pendingNameAction;
    void run(async () => {
      if (!await beforeSwitch()) return;
      if (action === "rename" && state.event) {
        state.event = await api.renameEvent(state.event.id, name);
        state.template = structuredClone(state.event.template);
        replaceEvent(state.event);
        refreshWorkspace();
        report("Event renamed.", "good");
      } else {
        const item = await api.createEvent(name);
        replaceEvent(item);
        fillEvent(await api.getEvent(item.id));
        report("Event created.", "good");
      }
    });
  });
  on("library-menu", "click", (event) => {
    if (event.target.closest("button")) ui["library-menu"].open = false;
  });
  document.addEventListener("click", (event) => {
    if (!ui["library-menu"].contains(event.target)) ui["library-menu"].open = false;
  });
  on("choose-library", "click", () => run(async () => {
    if (!await beforeSwitch()) return;
    const chosen = await api.chooseLibrary();
    if (chosen) {
      await loadLibrary(chosen);
      report("Library opened.", "good");
    }
  }));
  on("refresh-library", "click", () => run(async () => {
    if (!await beforeSwitch()) return;
    await loadLibrary(await api.listEvents());
    report("Library refreshed.", "good");
  }));
  on("reveal-library", "click", () => run(() => api.revealLibrary()));

  const source = preference("captureSource");
  if (source === "tether" || source?.startsWith("camera:")) state.cameraSource = source;
  renderCameraDevices({ devices: [], limited: true });
  renderCaptureSource();
  on("capture-source", "change", () => {
    selectCameraSource(ui["capture-source"].value);
    if (tetherSelected()) {
      state.liveWanted = false;
      pendingCameraId = null;
      resetCamera();
      renderCaptureSource();
    } else {
      if (!state.camera?.active) renderCaptureSource();
      beginLiveCamera();
    }
  });
  on("choose-tether-folder", "click", () => run(async () => {
    const folder = await api.chooseTetherFolder();
    if (folder) {
      state.tetherFolder = folder;
      renderCaptureSource();
    }
  }));
  on("cancel-tether-capture", "click", () => {
    state.tetherPending = false;
    updateControls();
    void api.cancelTetherCapture().then(() => report("Camera capture canceled."), reportError);
  });
  on("refresh-cameras", "click", () => refreshCameras({ requestAccess: true }));
  on("start-camera", "click", beginLiveCamera);
  on("stop-camera", "click", () => {
    state.liveWanted = false;
    pendingCameraId = null;
    resetCamera();
    renderCameraDevices({ devices: [], limited: true });
    ui["camera-status"].textContent = "Camera stopped.";
    updateControls();
  });
  on("camera-video", "loadeddata", cameraMode);
  on("camera-video", "resize", cameraMode);
  on("capture", "click", capture);
  navigator.mediaDevices?.addEventListener("devicechange", () => void refreshCameras());
  window.addEventListener("focus", () => {
    if (state.tab === "camera") void refreshCameras();
  });
  window.addEventListener("pagehide", resetCamera);
}

async function toggleFavorite(id, fromGrid = false) {
  if (!id || !state.event) return;
  await run(async () => {
    const shot = state.shots.find((item) => item.id === id);
    if (!shot) return;
    const updated = await api.setFavorite(state.event.id, id, !shot.favorite);
    state.shots = state.shots.map((item) => item.id === id ? { ...item, ...updated } : item);
    if (state.galleryFilter === "favorites" && !updated.favorite) {
      state.selected.delete(id);
      if (state.photoId === id) state.photoId = [...state.selected].at(-1) ?? null;
    }
    renderGallery();
    renderTemplateFavorites();
    if (fromGrid) {
      const tile = [...ui.gallery.children].find((item) => item.dataset.photoId === id);
      (tile?.querySelector(".favorite-star") ?? ui["gallery-filter"]).focus({ preventScroll: true });
    }
    report(updated.favorite ? "Added to Template favorites." : "Removed from favorites.", "good");
  });
}

function bindGalleryAndPreview() {
  on("gallery-favorite", "click", () => toggleFavorite(state.photoId));
  on("export-original", "click", () => run(async () => {
    const shot = selectedPhoto();
    if (shot && await api.exportOriginal(state.event.id, shot.id)) report("Original photo exported.", "good");
  }));
  on("gallery-filter", "change", () => {
    state.galleryFilter = ui["gallery-filter"].value;
    const visible = new Set(galleryItems(state.shots, progress(), state.galleryFilter).map(({ id }) => id));
    state.selected = new Set([...state.selected].filter((id) => visible.has(id)));
    if (!visible.has(state.photoId)) state.photoId = [...state.selected].at(-1) ?? null;
    renderGallery();
    updateControls();
  });
  on("gallery-select-all", "click", () => {
    const visible = galleryItems(state.shots, progress(), state.galleryFilter);
    state.selected = new Set(visible.map(({ id }) => id));
    if (!state.selected.has(state.photoId)) state.photoId = visible[0]?.id ?? null;
    syncGallerySelection();
    updateControls();
  });
  on("gallery-assign", "click", () => {
    const slotId = ui["gallery-assign-slot"].value;
    if (!selectedPhoto() || !visibleSlots().some(({ id }) => id === slotId)) return;
    assign(slotId, state.photoId);
    setActiveSlot(slotId);
    refreshWorkspace();
    report("Photo placed in the layout.", "good");
  });
  on("gallery-share", "click", () => run(async () => {
    const shot = selectedPhoto();
    if (shot) report(await api.sharePhoto(state.event.id, shot.id), "good");
  }));
  on("gallery-reveal", "click", () => run(async () => {
    const shot = selectedPhoto();
    if (shot) await api.revealPhoto(state.event.id, shot.id);
  }));
  on("gallery-export-originals", "click", () => run(async () => {
    const exported = await api.exportPhotos(state.event.id, selectedShots().map(({ id }) => id));
    if (exported?.length) report(exported.length + " original photos exported.", "good");
  }));
  on("gallery-airdrop", "click", () => run(async () => {
    report(await api.airDropPhotos(state.event.id, selectedShots().map(({ id }) => id)), "good");
  }));
  on("gallery-export-framed", "click", () => run(async () => {
    const spec = currentSpec();
    const groups = framedGroups(selectedShots(), spec.slotIds.length);
    const images = [];
    const names = [];
    for (const [index, group] of groups.entries()) {
      const canvas = document.createElement("canvas");
      const crops = group.map((shot, i) => state.draft.crops[spec.slotIds[i]]?.[shot.id] ??
        state.template.slots?.[i] ?? state.template);
      renderPage(canvas, await preparePage({ ...spec, shots: group, crops }));
      images.push(await jpegBytes(canvas));
      names.push(group.length === 1 ? group[0].name + "-Framed.jpg" : "Layout-" + (index + 1) + ".jpg");
    }
    const exported = await api.exportFramed(images, names);
    if (exported?.length) report(exported.length + " framed layouts exported.", "good");
  }));
  on("trash-photo", "click", () => {
    const shots = selectedShots();
    if (!shots.length) return;
    pendingTrashIds = shots.map(({ id }) => id);
    const assigned = progress().entries.filter(({ shot }) => shot && pendingTrashIds.includes(shot.id)).length;
    ui["trash-detail"].textContent = (shots.length === 1 ? shots[0].name : shots.length + " selected photos") +
      " will be moved to the system Trash." + (assigned ? " This clears " + assigned + " assigned slot(s)." : "");
    ui["trash-dialog"].returnValue = "";
    ui["trash-dialog"].showModal();
  });
  on("trash-dialog", "close", () => {
    const ids = pendingTrashIds;
    pendingTrashIds = [];
    if (ui["trash-dialog"].returnValue !== "trash") return;
    void run(async () => {
      cancelAutoPrint();
      await draftWrites;
      let deleted = 0;
      try {
        for (const id of ids) {
          await api.trashPhoto(state.event.id, id);
          deleted += 1;
          state.shots = state.shots.filter((shot) => shot.id !== id);
          state.selected.delete(id);
          for (const key of Object.keys(state.draft.assignments)) if (state.draft.assignments[key] === id) delete state.draft.assignments[key];
          for (const crops of Object.values(state.draft.crops)) delete crops[id];
        }
      } finally {
        if (!state.shots.some(({ id }) => id === state.photoId)) state.photoId = [...state.selected].at(-1) ?? null;
        if (!state.photoId) state.previewMode = "layout";
        if (deleted) await storeDraft();
        refreshWorkspace();
      }
      report(deleted + (deleted === 1 ? " photo moved to Trash." : " photos moved to Trash."), "good");
    });
  });
  on("show-layout", "click", () => setPreviewMode("layout"));
  on("show-original", "click", () => setPreviewMode("original"));
  on("export-layout", "click", () => outputPage("export"));
  on("share-layout", "click", () => outputPage("share"));
  on("airdrop-layout", "click", () => outputPage("airdrop"));
  on("zoom-out", "click", () => scaleCrop(1 / 1.15));
  on("zoom-in", "click", () => scaleCrop(1.15));
  on("preview-slots", "pointerdown", startDrag);
  on("preview-slots", "pointermove", moveDrag);
  on("preview-slots", "pointerup", finishDrag);
  on("preview-slots", "pointercancel", finishDrag);
  on("preview-slots", "lostpointercapture", finishDrag);
  on("print-stage", "wheel", (event) => {
    if (state.busy || state.previewMode !== "layout" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    scaleCrop(Math.exp(-event.deltaY * 0.008));
  }, { passive: false });
  on("cancel-change-photo", "click", () => ui["change-photo-dialog"].close());
  on("change-photo-dialog", "close", () => { pendingPhotoSlot = null; });
  new ResizeObserver(fitPaper).observe(ui["print-stage"]);
}


function createTemplateSlot(bounds) {
  const slots = state.template.slots ?? (state.template.slots = []);
  if (slots.length >= 40) throw new Error("This template can hold up to 40 photo placements.");
  const id = crypto.randomUUID().toUpperCase();
  slots.push({ id, positionSpace: "paper", ...bounds, ...defaultCrop() });
  state.slotId = id;
  state.previewMode = "layout";
  return id;
}
function addTemplateSlot(bounds) {
  if (state.busy || !state.template) return null;
  try {
    const id = createTemplateSlot(bounds);
    refreshWorkspace();
    return id;
  } catch (error) {
    reportError(error);
    return null;
  }
}
async function placeFavorite(shotId, point, targetSlot) {
  if (!state.event || !state.template) return;
  await run(async () => {
    const shot = state.shots.find(({ id, favorite }) => id === shotId && favorite);
    if (!shot) return;
    const target = state.template.slots?.find(({ id }) => id === targetSlot);
    if (targetSlot === state.event.id || target) {
      assign(target?.id ?? state.event.id, shot.id);
      setActiveSlot(target?.id ?? state.event.id);
      refreshWorkspace();
      report("Favorite photo placed in the selected slot.", "good");
      return;
    }
    const image = await imageFor(shot.url);
    const paper = paperDimensions(state.template);
    const bounds = favoritePlacement(point, { width: image.naturalWidth, height: image.naturalHeight }, paper);
    const id = createTemplateSlot(bounds);
    assign(id, shot.id);
    refreshWorkspace();
    report("Photo added. Save Template to keep the placement.", "good");
  });
}
function updateTemplateStage() {
  const slots = visibleSlots();
  templateStage.render({
    template: state.template, artworkUrl: state.artworkUrl, selectedId: state.slotId,
    photos: slots.map(({ id }) => photoFor(id)?.url ?? null), crops: slots.map(cropFor),
  });
  const revision = ++artworkRevision;
  const url = state.artworkUrl;
  if (state.artworkMeasurement?.url !== url) {
    state.artworkMeasurement = null;
    ui["artwork-details"].textContent = "";
  }
  if (url && !state.artworkMeasurement) void imageFor(url).then((image) => {
    if (revision !== artworkRevision) return;
    state.artworkMeasurement = { url, width: image.naturalWidth, height: image.naturalHeight };
    ui["artwork-details"].textContent = image.naturalWidth + " ? " + image.naturalHeight + " px";
    syncSlotInputs();
  }).catch(() => {});
}
async function placeInPaperSpace(slot) {
  if (slot.positionSpace === "paper") return;
  const url = state.artworkUrl;
  const image = url ? await imageFor(url) : null;
  const measurement = image ? { url, width: image.naturalWidth, height: image.naturalHeight } : null;
  Object.assign(slot, paperSlot(slot, measurement));
}
function editPlacement(update, migrate = false) {
  const slot = selectedTemplateSlot();
  if (!slot) return;
  void run(async () => {
    if (migrate) await placeInPaperSpace(slot);
    update(slot);
    refreshWorkspace();
  });
}
function setRotation(slot, degrees) {
  slot.rotation = ((degrees + 180) % 360 + 360) % 360 - 180;
}
const templateStage = createTemplateStage({
  container: ui["template-stage"], canvas: ui["template-canvas"], overlay: ui["template-slots"],
  onSelect(id) {
    state.slotId = id;
    syncSlotInputs();
    for (const row of ui["slot-list"].querySelectorAll("[data-slot-id]")) {
      row.setAttribute("aria-pressed", String(row.dataset.slotId === id));
    }
  },
  onAdd: addTemplateSlot,
  onDropPhoto: placeFavorite,
  onChange(id, bounds) {
    const slot = state.template?.slots?.find((item) => item.id === id);
    if (!slot || state.busy) return;
    Object.assign(slot, bounds);
    ensureAutoLayoutUnchanged();
    syncSlotInputs();
    updateControls();
  },
  onCommit: refreshWorkspace,
  onError: reportError,
});

function bindTemplate() {
  ui["paper-size"].replaceChildren(...PAPER_SIZES.map(({ name }) => option(name, name)), option("custom", "Custom size"));
  on("import-artwork", "click", () => importArtwork());
  on("use-padel", "click", () => importArtwork("padel"));
  on("remove-artwork", "click", () => {
    delete state.template.frame;
    delete state.template.frameLabel;
    state.artworkUrl = null;
    refreshWorkspace();
  });
  on("artwork-behind", "change", () => {
    state.template.artworkBehindPhotos = ui["artwork-behind"].checked;
    refreshWorkspace();
  });
  on("orientation", "change", () => {
    state.template.orientation = ui.orientation.value;
    refreshWorkspace();
  });
  on("frame-fit", "change", () => {
    state.template.frameFit = ui["frame-fit"].value;
    refreshWorkspace();
  });
  on("paper-size", "change", () => {
    const paper = PAPER_SIZES.find(({ name }) => name === ui["paper-size"].value);
    state.customPaper = !paper;
    if (paper) state.template.paper = { width: paper.width, height: paper.height };
    refreshWorkspace();
  });
  for (const dim of ["width", "height"]) on("paper-" + dim, "change", () => {
    const current = state.template.paper[dim] / 72;
    state.template.paper[dim] = 72 * clamp(numberFrom(ui["paper-" + dim], current), 1, 24);
    refreshWorkspace();
  });
  on("add-slot", "click", () => {
    const offset = Math.min((state.template?.slots?.length ?? 0) * 0.05, 0.45);
    addTemplateSlot({ x: 0.1 + offset, y: 0.1 + offset, width: 0.4, height: 0.35 });
  });
  on("remove-slot", "click", () => {
    state.template.slots = state.template.slots.filter((slot) => slot.id !== state.slotId);
    if (!state.template.slots.length && state.photoId && !photoFor(state.event.id)) {
      assign(state.event.id, state.photoId);
    }
    refreshWorkspace();
  });
  for (const property of ["x", "y", "width", "height"]) on("slot-" + property, "change", () => {
    const value = ui["slot-" + property].valueAsNumber / 100;
    if (!Number.isFinite(value)) { syncSlotInputs(); return; }
    const position = property === "x" || property === "y";
    editPlacement((slot) => { slot[property] = clamp(value, position ? -2 : 0.001, position ? 2 : 3); }, true);
  });
  on("slot-rotation", "change", () => {
    const degrees = ui["slot-rotation"].valueAsNumber;
    if (!Number.isFinite(degrees)) { syncSlotInputs(); return; }
    editPlacement((slot) => { slot.rotation = clamp(degrees, -180, 180); });
  });
  on("rotate-left", "click", () => editPlacement((slot) => setRotation(slot, (slot.rotation ?? 0) - 90)));
  on("rotate-right", "click", () => editPlacement((slot) => setRotation(slot, (slot.rotation ?? 0) + 90)));
  on("flip-horizontal", "click", () => editPlacement((slot) => { slot.flipX = !slot.flipX; }));
  on("flip-vertical", "click", () => editPlacement((slot) => { slot.flipY = !slot.flipY; }));
  on("slot-above-artwork", "change", () => {
    const above = ui["slot-above-artwork"].checked;
    editPlacement((slot) => { slot.aboveArtwork = above; });
  });
  on("reset-placement", "click", () => editPlacement((slot) => {
    slot.x = (1 - slot.width) / 2;
    slot.y = (1 - slot.height) / 2;
    slot.rotation = 0;
    slot.flipX = false;
    slot.flipY = false;
  }, true));
  on("crop-zoom", "change", () => changeCrop((crop) => ({
    ...crop, zoom: clamp(numberFrom(ui["crop-zoom"], crop.zoom * 100) / 100, 0.01, 100),
  })));
  on("crop-pan-x", "change", () => changeCrop((crop) => ({
    ...crop, panX: clamp(numberFrom(ui["crop-pan-x"], crop.panX * 100) / 100, -1, 1), freePan: true,
  })));
  on("crop-pan-y", "change", () => changeCrop((crop) => ({
    ...crop, panY: clamp(numberFrom(ui["crop-pan-y"], crop.panY * 100) / 100, -1, 1), freePan: true,
  })));
  on("reset-crop", "click", () => changeCrop(defaultCrop));
  on("save-template", "click", () => run(saveTemplate));
  on("revert-template", "click", () => revertTemplate(true));
}

function bindPrintAndShortcuts() {
  for (const panel of TABS) {
    on(panel + "-tab", "click", () => setPanel(panel));
    on(panel + "-tab", "keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      setPanel(nextTab(panel, event.key), true);
    });
  }
  api?.onTab?.((panel) => {
    if (!document.querySelector("dialog[open]")) setPanel(panel, true);
  });
  on("refresh-printers", "click", refreshPrinters);
  on("printer-select", "change", () => {
    preference("printer", ui["printer-select"].value);
    cancelAutoPrint("Auto-print canceled because the printer changed.");
    void refreshPrinterDetails(true);
    updateControls();
  });
  on("print-layout", "click", () => outputPage("print"));
  on("preview-print", "click", () => outputPage("print"));
  on("test-print", "click", () => outputPage("test"));
  on("preview-test-print", "click", () => outputPage("test"));
  on("next-layout", "click", startNextLayout);
  on("review-layout", "click", () => setPanel("preview"));
  if (ui["open-gallery"]) on("open-gallery", "click", () => setPanel("gallery"));
  if (ui["open-print-settings"]) on("open-print-settings", "click", () => setPanel("print"));
  on("cancel-auto-print", "click", () => cancelAutoPrint("Auto-print canceled."));
  on("auto-print", "change", () => {
    if (!ui["auto-print"].checked) cancelAutoPrint("Auto-print is off.");
    else if (!currentPrinter()) {
      ui["auto-print"].checked = false;
      report("Choose a specific printer before enabling auto-print.", "warning");
    } else {
      report("Auto-print is on for this session. You can cancel during the 5-second preview.", "good");
    }
  });
  for (const id of ["print-copies", "preview-copies"]) on(id, "change", () => {
    setCopies(ui[id].valueAsNumber);
    cancelAutoPrint("Auto-print canceled because the number of copies changed.");
  });
  setCopies(Number(preference("copies")) || 1);
  ui["countdown-seconds"].value = ["0", "3", "5"].includes(preference("countdown")) ? preference("countdown") : "0";
  ui["auto-preview"].checked = preference("autoPreview") === "true";
  ui["grid-enabled"].checked = preference("cameraGrid") !== "false";
  ui["camera-grid"].hidden = !ui["grid-enabled"].checked;
  on("countdown-seconds", "change", () => preference("countdown", ui["countdown-seconds"].value));
  on("auto-preview", "change", () => preference("autoPreview", String(ui["auto-preview"].checked)));
  on("grid-enabled", "change", () => {
    ui["camera-grid"].hidden = !ui["grid-enabled"].checked;
    preference("cameraGrid", String(ui["grid-enabled"].checked));
  });
  const isMac = /Mac/i.test(navigator.platform);
  for (const [index, tab] of TABS.entries()) {
    ui[tab + "-tab"].setAttribute("aria-keyshortcuts", (isMac ? "Meta+" : "Control+") + (index + 1));
  }
  if (isMac) {
    ui["capture-shortcut"].textContent = "⌘ + Return";
    for (const element of document.querySelectorAll("[data-win-shortcut]")) {
      element.textContent = element.dataset.macShortcut || element.textContent;
    }
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") ui["library-menu"].open = false;
    if (!(isMac ? event.metaKey : event.ctrlKey) || event.altKey || event.repeat || document.querySelector("dialog[open]")) return;
    if (/^[1-5]$/.test(event.key)) {
      event.preventDefault();
      setPanel(TABS[Number(event.key) - 1], true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!ui.capture.disabled) void capture();
      else {
        setPanel("camera", true);
        report(tetherSelected() ? "Choose the Sony Remote save folder and select an event before capturing." :
          "Start the camera and select an event before capturing.", "warning");
      }
    } else if (event.key.toLowerCase() === "p") {
      event.preventDefault();
      if (!ui["preview-print"].disabled) void outputPage("print");
      else {
        setPanel("preview", true);
        report("Fill the layout and choose a printer before printing.", "warning");
      }
    } else if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!ui["save-template"].disabled) void run(saveTemplate);
    }
  });
  window.addEventListener("focus", () => {
    if (state.tab === "print" || state.tab === "preview") void refreshPrinters();
  });
  setInterval(() => {
    if (document.visibilityState === "visible" && (state.tab === "print" || state.tab === "preview")) void refreshPrinterDetails(true);
  }, 20000);
  setPanel("camera");
}

bindEventsAndCamera();
bindGalleryAndPreview();
bindTemplate();
bindPrintAndShortcuts();
updateControls();
if (api) {
  void run(async () => {
    const [result, folder] = await Promise.all([api.listEvents(), api.getTetherFolder()]);
    state.tetherFolder = folder;
    renderCaptureSource();
    await loadLibrary(result);
  });
  void refreshPrinters();
  void refreshCameras();
  void api.getSharingCapabilities().then(({ airDrop }) => {
    ui["gallery-airdrop"].hidden = !airDrop;
    ui["airdrop-layout"].hidden = !airDrop;
  }).catch(reportError);
} else {
  report("Open this window from the Event Photo Booth desktop app.", "error");
}
