// Pure workflow rules shared by the camera, gallery, preview, and print tabs.
export const TABS = ["camera", "preview", "gallery", "template", "print"];

export function nextTab(current, key) {
  if (key === "Home") return TABS[0];
  if (key === "End") return TABS.at(-1);
  const offset = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
  return offset ? TABS[(TABS.indexOf(current) + offset + TABS.length) % TABS.length] : current;
}

export function layoutProgress(slots, assignments, shots) {
  const photos = new Map(shots.map((shot) => [shot.id, shot]));
  const entries = slots.map((slot, index) => ({ slot, index, shot: photos.get(assignments[slot.id]) ?? null }));
  return {
    entries,
    next: entries.find((entry) => !entry.shot) ?? null,
    ready: entries.length > 0 && entries.every((entry) => entry.shot),
  };
}

export function galleryItems(shots, progress, filter) {
  const used = new Set(progress.entries.flatMap(({ shot }) => shot ? [shot.id] : []));
  if (filter === "favorites") return shots.filter((shot) => shot.favorite === true);
  if (filter === "used") return shots.filter((shot) => used.has(shot.id));
  if (filter === "unused") return shots.filter((shot) => !used.has(shot.id));
  return shots;
}

export function layoutSignature(eventId, spec) {
  // Include visual edits, so a delayed print cannot silently send a changed layout.
  return JSON.stringify([eventId, spec.template, spec.shots.map((shot) => shot?.id ?? null), spec.crops]);
}

export function framedGroups(shots, slotCount) {
  if (slotCount < 1 || shots.length % slotCount !== 0) throw new Error("Select enough photos to fill each layout.");
  const result = [];
  for (let offset = 0; offset < shots.length; offset += slotCount) result.push(shots.slice(offset, offset + slotCount));
  return result;
}
export function favoritePlacement(point, photo, paper) {
  const relativeAspect = (photo.width * paper.height) / (photo.height * paper.width);
  if (!Number.isFinite(relativeAspect) || relativeAspect <= 0) throw new Error("This photo could not be sized.");
  const width = Math.min(0.44, 0.44 * relativeAspect);
  const height = width / relativeAspect;
  return {
    positionSpace: "paper",
    x: Math.max(-2, Math.min(2, point.x - width / 2)),
    y: Math.max(-2, Math.min(2, point.y - height / 2)),
    width: Math.max(0.001, width),
    height: Math.max(0.001, height),
    aboveArtwork: true,
  };
}
